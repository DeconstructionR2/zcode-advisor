import { Resolver } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP, type Socket } from 'node:net'
import tls from 'node:tls'
import { debug } from './debug.ts'
import ipaddr from 'ipaddr.js'

const maxResponseBytes = 4 * 1024 * 1024
export const MAX_RETRY_AFTER_MS = 5_000
const localName =
  /(?:^|\.)(?:localhost|local|localdomain|lan|internal|home|arpa|invalid|test|example|onion)$/i
const gateway = /^(?:127\.0\.0\.1|localhost|::1)$/
const fakeRange = ipaddr.IPv4.parseCIDR('198.18.0.0/15')
// The only IPv6 fake-IP pools trusted beside an IPv4 fake-IP answer. Never
// widen this to fc00::/7: the AWS IMDSv2 endpoint fd00:ec2::254 is inside it.
const fakeRanges6 = [ipaddr.IPv6.parseCIDR('fc00::/18'), ipaddr.IPv6.parseCIDR('fdfe:dcba:9876::/48')]

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$|\.$/g, '')
}
function port(url: URL) {
  return url.port || (url.protocol === 'https:' ? '443' : '80')
}
function publicIP(address: string, dnsAnswer = false): boolean {
  if (!isIP(address) || address.includes('%')) return false
  const ip = ipaddr.parse(address)
  // Only a DNS answer for a validated provider name can be a TUN route. This
  // does not whitelist reserved IP literals or arbitrary private DNS answers.
  if (dnsAnswer && ip instanceof ipaddr.IPv4 && ip.match(fakeRange)) return true
  if (ip.range() !== 'unicast') return false
  if (ip instanceof ipaddr.IPv4) return address !== '168.63.129.16' // Azure platform virtual IP
  return (
    ip.match(ipaddr.IPv6.parseCIDR('2000::/3')) &&
    !ip.match(ipaddr.IPv6.parseCIDR('3ffe::/16')) &&
    !ip.match(ipaddr.IPv6.parseCIDR('3fff::/20'))
  )
}
// Only a plain address of the same family as a range can be in it. Anything
// else is not a fake-IP answer; the public-address guard decides the rest.
function fakeIP(address: string, ranges: [ipaddr.IPv4 | ipaddr.IPv6, number][]): boolean {
  if (!isIP(address) || address.includes('%')) return false
  const ip = ipaddr.parse(address)
  return ranges.some((range) => range[0].kind() === ip.kind() && ip.match(range))
}

function validate(url: URL, local: boolean) {
  if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.port === '0')
    throw Error('unavailable')
  const host = hostname(url)
  if (local && gateway.test(host)) return
  if (isIP(host)) {
    if (!publicIP(host)) throw Error('unavailable')
  } else if (
    localName.test(host) ||
    /^(?:metadata\.tencentyun\.com|metadata\.oraclecloud\.com)$/i.test(host) ||
    !host.includes('.') ||
    host.length > 253 ||
    host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
    throw Error('unavailable')
}

async function resolveAddress(host: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (host === 'localhost') return '127.0.0.1'
  if (isIP(host)) return host
  const resolver = new Resolver()
  const cancel = () => resolver.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  // A rejected lookup explains a failed resolution. An empty answer is normal
  // for one address family, so it is never the cause.
  let cause: unknown
  try {
    const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)])
    signal.throwIfAborted()
    const [v4, v6] = results.map((r) => (r.status === 'fulfilled' ? r.value : [])) as [string[], string[]]
    const rejected = results.find((r) => r.status === 'rejected' && r.reason?.code !== 'ENODATA')
    if (rejected?.status === 'rejected') cause = rejected.reason
    if (!v4.length && !v6.length && results.some((r) => r.status === 'rejected' && r.reason?.code === 'ETIMEOUT'))
      throw Error('timeout')
    // An IPv6 fake-IP answer is accepted only beside an all-fake IPv4 answer,
    // which proves this resolver itself sits behind a TUN fake-IP DNS.
    const tun = v4.length > 0 && v4.every((ip) => fakeIP(ip, [fakeRange]))
    const first = v4[0] ?? v6[0]
    if (
      !first ||
      !v4.every((ip) => publicIP(ip, true)) ||
      !v6.every((ip) => publicIP(ip, true) || (tun && fakeIP(ip, fakeRanges6)))
    )
      throw Error('unavailable')
    return first
  } catch (err) {
    // Never the name that was looked up: only the resolver's code.
    if (!signal.aborted) debug('network', 'dns_failed', cause ?? err)
    throw err
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function bypass(url: URL) {
  const host = hostname(url)
  // A local gateway is never forwarded to a remote proxy, even with an empty NO_PROXY.
  if (gateway.test(host)) return true
  const rules = process.env.no_proxy ?? process.env.NO_PROXY ?? ''
  return rules
    .toLowerCase()
    .split(/[,\s]+/)
    .some((rule) => {
      if (rule === '*') return true
      if (!rule || isIP(rule)) return rule === host
      const match = rule.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/)
      if (!match || (match[2] && match[2] !== port(url))) return false
      const name = match[1].replace(/^\[|\]$|\.$/g, '')
      if (isIP(host)) return name === host
      const suffix = name.replace(/^\*?\./, '')
      return host === suffix || host.endsWith(`.${suffix}`)
    })
}

function proxyFor(url: URL) {
  if (bypass(url)) return
  const value =
    url.protocol === 'https:'
      ? (process.env.https_proxy ?? process.env.HTTPS_PROXY)
      : (process.env.http_proxy ?? process.env.HTTP_PROXY)
  if (!value?.trim()) return
  const proxy = new URL(value)
  validate(proxy, true)
  if (proxy.pathname !== '/') throw Error('unavailable')
  return proxy
}

function proxyAuth(proxy: URL): http.OutgoingHttpHeaders {
  if (!proxy.username && !proxy.password) return {}
  const login = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return { 'proxy-authorization': `Basic ${Buffer.from(login).toString('base64')}` }
}

async function connection(url: URL, signal: AbortSignal): Promise<https.RequestOptions> {
  const host = hostname(url)
  const address = await resolveAddress(host, signal)
  return {
    hostname: address,
    port: port(url),
    agent: false,
    signal,
    ...(url.protocol === 'https:' && { servername: isIP(host) ? '' : host, rejectUnauthorized: true }),
  }
}

// Only a refused TCP handshake carries this code. It is raised before a byte
// of the request exists, so nothing of the request has reached anyone.
function refused(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ECONNREFUSED'
}

// Do not pass origin headers, body or credentials until the proxy accepts
// CONNECT and the inner TLS connection has authenticated the target hostname.
function tunnel(proxy: URL, options: https.RequestOptions, target: URL): Promise<Socket> {
  const authority = `${target.hostname}:${port(target)}`
  const transport = proxy.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = transport.request({
      ...options,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...proxyAuth(proxy) },
    })
    req.once('error', (err) => {
      debug('network', 'proxy_connect_failed', err)
      reject(err)
    })
    req.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || options.signal?.aborted) {
        socket.destroy()
        debug('network', 'proxy_connect_failed', { code: response.statusCode })
        reject(Error('unavailable'))
      } else resolve(socket)
    })
    req.end()
  })
}

/** One provider POST, no redirects, no pooled sockets or silent fallback from a failed proxy. */
export async function post(
  url: URL,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  configuredBase?: string,
) {
  signal.throwIfAborted()
  // Only an explicitly configured local authority qualifies, never a DNS alias,
  // integer/hex shorthand, redirect or URL from a provider response.
  const local =
    !!configuredBase &&
    /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(configuredBase) &&
    new URL(configuredBase).origin === url.origin
  validate(url, local)
  if (url.username || url.password) throw Error('unavailable')
  const proxy = proxyFor(url)
  const secure = url.protocol === 'https:'
  // As in standard forward proxies, the proxy resolves the origin hostname.
  // Direct routes (including NO_PROXY) pin the checked address, preserving Host and SNI.
  const route = await connection(proxy ?? url, signal)
  signal.throwIfAborted()
  const deliver = async (options: https.RequestOptions) => {
    let transport = (proxy ?? url).protocol === 'https:' ? https : http
    let socket: Socket | undefined
    if (proxy && secure) {
      socket = await tunnel(proxy, options, url)
      const host = hostname(url)
      const servername = isIP(host) ? undefined : host
      transport = https
      options = {
        hostname: host,
        port: port(url),
        signal,
        createConnection: () => tls.connect({ socket, host, servername, rejectUnauthorized: true }),
      }
    }
    try {
      signal.throwIfAborted()
      return await send(
        transport,
        {
          ...options,
          method: 'POST',
          path: proxy && !secure ? url.href : url.pathname,
          headers: {
            ...headers,
            ...(proxy && !secure && proxyAuth(proxy)),
            host: url.host,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        body,
      )
    } finally {
      socket?.destroy()
    }
  }
  try {
    return await deliver(route)
  } catch (err) {
    // `localhost` is pinned to 127.0.0.1, but a local gateway or proxy may
    // listen on [::1] only. A refused handshake retries once on ::1, for the
    // target or the proxy alike: nothing was sent, so nothing is replayed and
    // a proxy is never bypassed. No other host or error retries, nor an
    // aborted caller.
    if (hostname(proxy ?? url) !== 'localhost' || signal.aborted || !refused(err)) throw err
    return deliver({ ...route, hostname: '::1' })
  }
}

function parseRetryAfter(header: string | string[] | undefined): number | undefined {
  const value = (Array.isArray(header) ? header[0] : header)?.trim()
  if (!value) return
  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
    return
  }
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return
  const delta = at - Date.now()
  return delta > 0 ? Math.min(delta, MAX_RETRY_AFTER_MS) : 0
}

function send(transport: typeof http | typeof https, options: https.RequestOptions, body: string) {
  return new Promise<{ status: number; body: string; retryAfterMs?: number }>((resolve, reject) => {
    // A transport failure carries only its system code, never the peer or the URL.
    const failed = (err: Error) => {
      debug('network', 'transport_failed', err)
      reject(err)
    }
    const req = transport.request(options, (res) => {
      const status = res.statusCode ?? 0
      const retryAfterMs = parseRetryAfter(res.headers['retry-after'])
      const chunks: Buffer[] = []
      let size = 0
      res.on('error', failed)
      res.on('aborted', () => reject(new Error('failed')))
      if (status >= 300 && status < 400) {
        debug('network', 'redirect_refused', { code: status })
        reject(new Error('unavailable'))
        res.destroy()
        return
      }
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxResponseBytes) {
          reject(new Error('failed'))
          res.destroy()
        } else {
          chunks.push(chunk)
        }
      })
      res.on('end', () =>
        resolve({
          status,
          body: Buffer.concat(chunks).toString('utf8'),
          ...(retryAfterMs !== undefined && { retryAfterMs }),
        }),
      )
    })
    req.on('error', failed)
    req.end(body)
  })
}
