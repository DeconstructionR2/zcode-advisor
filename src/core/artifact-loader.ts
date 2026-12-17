import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { join, parse } from 'node:path'
import type { Block } from './types.ts'

const MAX_IMAGE = 5 * 1024 * 1024
export const MAX_ENCODED = 4 * Math.ceil(MAX_IMAGE / 3) + 128
const MAX_TOTAL = 16 * 1024 * 1024
export const MAX_IMAGES = 12

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp'
  return undefined
}

function decodeImage(value: Buffer | string): Buffer | undefined {
  if (Buffer.isBuffer(value) && imageType(value)) return value
  let url = typeof value === 'string' ? value : value.toString('latin1')
  if (url.length > MAX_ENCODED) return
  // The MCP store without binary writes wraps its data URL in JSON. Never
  // follow URLs, paths or further references found inside the artifact.
  if (Buffer.isBuffer(value) && url.startsWith('{')) {
    const payload = JSON.parse(url)
    if (payload.type !== 'mcp-image-artifact' || typeof payload.dataUrl !== 'string') return
    url = payload.dataUrl
  }
  const header = /^data:(image\/(?:png|jpeg|gif|webp));base64,/i.exec(url)
  if (!header) return
  const data = url.slice(header[0].length)
  if (!data || data.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return
  const bytes = Buffer.from(data, 'base64')
  return imageType(bytes) === header[1]!.toLowerCase() ? bytes : undefined
}

// Do not follow attachment paths, symlinks, or redirects outside this session's store.
function readBounded(path: string): Buffer | undefined {
  if (!lstatSync(path).isFile()) return
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || !stat.size || stat.size > MAX_ENCODED) return
    const bytes = Buffer.alloc(stat.size)
    for (let pos = 0; pos < bytes.length; ) {
      const n = readSync(fd, bytes, pos, bytes.length - pos, pos)
      if (!n) return
      pos += n
    }
    return bytes
  } finally {
    closeSync(fd)
  }
}

/** One lookup index and decoded-byte budget per transcript. Caller chooses stabilization order. */
export function artifactLoader(home: string, session: string) {
  const root = join(home, 'cli', 'artifacts')
  let files: Map<string, string> | undefined
  let remaining = MAX_TOTAL
  let slots = MAX_IMAGES
  // Repeated invalid references must not trigger unbounded file reads.
  let attempts = 256
  let inspected = 2 * MAX_TOTAL

  function artifact(uri: string): Buffer | undefined {
    if (uri.length > 1024) return
    const ref = /^zcode-artifact:\/\/([^/?#]+)\/([^/?#]+)$/.exec(uri)
    if (
      !ref ||
      decodeURIComponent(ref[1]!) !== session ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,119}$/.test(session) ||
      session.endsWith('.')
    )
      return
    const id = decodeURIComponent(ref[2]!)
    if (!/^tool-result-[a-zA-Z0-9_-]{1,128}$/.test(id)) return
    const dir = join(root, session)
    if (!files) {
      files = new Map()
      if (!lstatSync(root).isDirectory() || !lstatSync(dir).isDirectory()) return
      // ZCode writes <sanitized toolCallId>-tool-result-<uuid>.txt for data URLs.
      for (const name of readdirSync(dir)) {
        const stem = parse(name).name
        const start = stem.lastIndexOf('tool-result-')
        if (start === 0 || (start > 0 && stem[start - 1] === '-')) files.set(stem.slice(start), name)
      }
    }
    const name = files.get(id)
    return name ? readBounded(join(dir, name)) : undefined
  }

  return (mime: string, url: string): Block | undefined => {
    if (!slots || !remaining || inspected <= 0 || !attempts || url.length > MAX_ENCODED) return
    if (!/^image\/(?:png|jpeg|gif|webp|\*)$/i.test(mime)) return
    mime = mime.toLowerCase()
    try {
      attempts--
      const value = /^data:/i.test(url) ? url : artifact(url)
      if (!value) return
      inspected -= value.length
      const bytes = decodeImage(value)
      if (!bytes || bytes.length > MAX_IMAGE || bytes.length > remaining) return
      const type = imageType(bytes)
      if (!type || (mime !== 'image/*' && mime !== type)) return
      remaining -= bytes.length
      slots--
      return { type: 'image', mime: type, data: bytes.toString('base64') }
    } catch {
      // A purged, malformed or unreadable attachment must not discard the text history.
      return
    }
  }
}
