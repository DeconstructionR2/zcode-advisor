import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import {
  config,
  isPlaceholderKey,
  providerSchema,
  resetProviderFailures,
  resolveKey,
  secrets,
  usableKey,
  type ProviderChanges,
} from './config.ts'
import { debug } from './debug.ts'
import type { Store } from './state-ledger.ts'
import type { Effort, Model, Protocol, Provider } from './types.ts'

type Row = Record<string, unknown>
type Candidate = { provider: Provider; credential?: string; placeholderCredential?: boolean }
const row = (x: unknown): Row => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Row) : {})
const text = (x: unknown) => (typeof x === 'string' ? x.trim() : '')
const rows = (x: unknown): Row[] => (Array.isArray(x) ? x.map(row) : [])
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.map(text).filter(Boolean) : [])
const levels: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

function read(file: string): Row {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return {}
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error('invalid input')
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (err) {
    // The path and the JSON text can include private data: only the code is logged.
    debug('importer', 'config_read_failed', err)
    throw err
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid input')
  return row(value)
}

// ZCode keeps a bundled release and versioned, control-plane-scoped caches.
// Never follow a path from the JSON or combine different control planes.
function baseline(root: string): Row {
  function dirs(path: string) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return []
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(path, d.name))
  }
  try {
    if (!lstatSync(join(root, 'runtime'), { throwIfNoEntry: false })?.isDirectory()) return {}
    const platforms = dirs(join(root, 'runtime', 'provider'))
    const cached = platforms
      .flatMap(dirs)
      .flatMap(dirs)
      .filter((p) => basename(p).startsWith('endpoint-'))
    const sources = platforms.filter((p) => basename(p) === 'bundled')
    if (new Set(cached.map((p) => basename(p))).size === 1) sources.push(...cached)
    let best: Row = {}
    for (const path of sources) {
      try {
        const release = read(join(path, 'zcode-builtin.json'))
        if (
          release.schemaVersion === 1 &&
          typeof release.revision === 'number' &&
          release.revision > Number(best.revision ?? -1)
        )
          best = release
      } catch {
        /* A partial cache must not prevent reading explicit personal providers. */
      }
    }
    return row(best.config)
  } catch {
    return {}
  }
}

function endpoint(value: unknown) {
  const url = text(value)
  if (!/^https?:\/\/[^/]/i.test(url) || /[\\\s?#\x00-\x1f]/.test(url)) return ''
  try {
    const parsed = new URL(url)
    return parsed.username || parsed.password ? '' : parsed.href.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function protocol(type: string, url: string, family: string): Protocol | undefined {
  const host = new URL(url).hostname
  const mini = /(^|\.)minimaxi?\.(io|chat|cn|com)$/i.test(host) || /^minimax(?:$|[-:])/i.test(family)
  switch (type) {
    case 'anthropic-messages':
    case 'anthropic':
      return mini ? 'minimax-anthropic' : 'anthropic'
    case 'openai':
      // Legacy providers also use this kind for third-party Chat Completions endpoints.
      return host === 'api.openai.com' ? 'responses' : 'chat'
    case 'openai-responses':
    case 'responses':
      return 'responses'
    case 'google-generative-ai':
    case 'gemini':
      return 'gemini'
    case 'openai-chat-completions':
    case 'openai-compatible':
    case 'chat':
      if (mini) return 'minimax'
      return /(^|\.)(moonshot\.(ai|cn)|kimi\.com)$/i.test(host) || /^(moonshot|kimi)(?:$|[-:])/i.test(family)
        ? 'kimi'
        : 'chat'
    case 'minimax':
    case 'minimax-anthropic':
    case 'kimi':
      return type
    // Google Interactions is not generateContent.
    default:
      return undefined
  }
}

function parseCredential(raw: unknown): { value?: string; placeholder?: boolean } {
  const key = text(raw)
  if (
    !key ||
    key.length > 8192 ||
    /[\s\x00-\x1f]|[*•]{3}|^(?:oauth|keychain|keyring|encrypted|vault|secret|file|credential|env)(?:$|:)/i.test(
      key,
    )
  )
    return {}
  const ref = /^\{env:([A-Za-z_]\w*)\}$/.exec(key)
  if (ref) return { value: '${' + ref[1] + '}' }
  if (/^\$\{[A-Za-z_]\w*\}$/.test(key)) return { value: key }
  if (!/[$\{\}]|:\/\//.test(key)) {
    if (isPlaceholderKey(key)) return { placeholder: true }
    return { value: key }
  }
  return {}
}

function efforts(values: string[], aliases: Row = {}) {
  const normalized = values
    .map((v) => text(aliases[v]) || v)
    .map((v) =>
      v
        .toLowerCase()
        .replace(/^(?:extra|x)[-_ ]?high$/, 'xhigh')
        .replace(/^maximum$/, 'max'),
    )
  return levels.filter((v) => normalized.includes(v))
}

function legacyId(id: string) {
  const match = /^builtin:(zai|bigmodel)(-start-plan|-coding-plan)?$/.exec(id)
  if (!match) return id
  return !match[2]
    ? `${match[1]}-api`
    : `account:${match[1]}-${match[2] === '-start-plan' ? 'start-plan' : 'individual-coding-plan'}`
}

function legacy(id: string, p: Row): Candidate | undefined {
  const ext = row(p.zcode),
    options = row(p.options),
    endpoints = row(p.endpoints ?? ext.endpoints)
  if (
    (p.enabled ?? ext.enabled) === false ||
    p.systemDisabledReason ||
    ext.systemDisabledReason ||
    id === 'builtin:zapi'
  )
    return
  const npm = text(p.npm)
  const kind =
    text(p.kind) ||
    (npm.includes('anthropic')
      ? 'anthropic'
      : npm === '@ai-sdk/openai'
        ? 'openai'
        : npm === '@ai-sdk/google'
          ? 'gemini'
          : npm.includes('openai-compatible')
            ? 'openai-compatible'
            : text(p.apiFormat ?? ext.apiFormat ?? p.defaultKind ?? ext.defaultKind) ||
              (endpoints.anthropic ? 'anthropic' : 'openai-compatible'))
  const anthropic = kind.startsWith('anthropic')
  const key = anthropic
    ? 'anthropic'
    : ['openai', 'openai-responses', 'responses'].includes(kind)
      ? 'openai'
      : 'openai-compatible'
  let url = endpoint(options.baseURL ?? p.api ?? p.baseURL)
  if (options.baseURL == null && p.api == null && p.baseURL == null) {
    url = endpoint(endpoints.baseURL ?? (anthropic ? endpoints.anthropic : endpoints.openai))
    const path = text(row(endpoints.paths)[key])
    if (path && url) {
      const full = endpoint(path) || endpoint(`${url}/${path.replace(/^\/+/, '')}`)
      if (!full || new URL(full).origin !== new URL(url).origin) return
      url = full
    }
  }
  const api = url && protocol(kind, url, id)
  if (!api) return
  const models = new Map<string, Model>()
  const allowed = strings(p.whitelist),
    blocked = [...strings(p.blacklist), ...strings(ext.deletedModels)]
  for (const [alias, value] of Object.entries(row(p.models))) {
    const m = row(value),
      z = row(m.zcode)
    const modelId = text(row(m.modelIdByKind ?? z.modelIdByKind)[key]) || text(m.id) || alias.trim()
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      m.enabled === false ||
      m.deleted ||
      z.deleted ||
      m.disabledReason ||
      z.disabledReason ||
      blocked.includes(alias) ||
      blocked.includes(modelId) ||
      (allowed.length && !allowed.includes(alias) && !allowed.includes(modelId))
    )
      continue
    const reasoning = row(m.reasoning ?? m.reasoningSpec ?? z.reasoning)
    const variants = strings(reasoning.variants ?? Object.keys(row(reasoning.levels ?? m.variants)))
    const name = text(m.name) || (modelId !== alias ? alias : '')
    const model = providerSchema.shape.models.element.safeParse({
      id: modelId,
      ...(name && { name }),
      contextWindow: row(m.limit).context ?? m.contextWindow ?? 128_000,
      supportsImages: strings(row(m.modalities).input).includes('image'),
      efforts:
        m.reasoning === false || reasoning.enabled === false ? [] : efforts(variants, row(reasoning.aliases)),
    })
    if (model.success) models.set(model.data.id, model.data)
  }
  const managed =
    id.startsWith('account:') ||
    [p, options, ext].some(
      (source) =>
        source.oauth ||
        source.keychain ||
        (source.auth && row(source.auth).type !== 'api-key') ||
        (source.authType && source.authType !== 'api-key'),
    )
  const env = strings(p.env)
  const ref = env.length === 1 && /^[A-Za-z_]\w*$/.test(env[0]) ? '${' + env[0] + '}' : undefined
  const parsed = managed ? {} : parseCredential(options.apiKey ?? p.apiKey ?? ref)
  return {
    provider: { id, name: text(p.name) || id, protocol: api, baseURL: url, models: [...models.values()] },
    credential: parsed.value,
    ...(parsed.placeholder && { placeholderCredential: true }),
  }
}

// Only match bounded, simple built-in patterns. Never execute option map expressions.
function matches(pattern: unknown, value: string, ignoreCase = false) {
  // These bundled model selectors exceed the generic pattern guard. Match
  // them literally rather than relaxing it for arbitrary imported regexes.
  if (ignoreCase && pattern === '(?:.*/)?glm-5(?:-[0-9]{6,8})?')
    return /^glm-5(?:-\d{6,8})?$/i.test(value.slice(value.lastIndexOf('/') + 1))
  if (ignoreCase && pattern === '.*glm-4\\.6(?!v).*') return /glm-4\.6(?!v)/i.test(value)
  if (
    typeof pattern !== 'string' ||
    pattern.length > 256 ||
    value.length > 512 ||
    /\\\d|\(\?[^:]|\)[+*?]|[{}]/.test(pattern) ||
    (pattern.match(/[+*?]/g)?.length ?? 0) > 2
  )
    return false
  try {
    return new RegExp(`^(?:${pattern})$`, ignoreCase ? 'i' : '').test(value)
  } catch {
    return false
  }
}

// Recognize only the static thinking.type shapes used by ZCode. Neither
// enable_thinking nor a map that also sets effort is this wire protocol.
function switchMap(protocol: Protocol, map: string, values: string[]) {
  if (protocol === 'responses' || protocol === 'gemini' || map.length > 1024) return false
  const compact = map.replace(/\s+/g, '').replaceAll("'", '"')
  if (protocol.startsWith('minimax'))
    return compact === '{"thinking":{"type":reasoningLevel=="disabled"?"disabled":"adaptive"}}'
  return (
    compact === '{"thinking":{"type":reasoningLevel=="enabled"?"enabled":"disabled"}}' ||
    compact === '{"thinking":{"type":reasoningLevel=="disabled"?"disabled":"enabled"}}' ||
    compact === '{"thinking":{"type":"enabled"}}' ||
    (compact === '{"thinking":{"type":reasoningLevel}}' && values.includes('enabled')) ||
    compact === 'reasoningLevel=="off"?{"thinking":{"type":"disabled"}}:{"thinking":{"type":"enabled"}}'
  )
}

function modelRules(builtin: Row, personal: Row) {
  const generic = [
    ...rows(builtin.modelRules),
    ...rows(builtin.modelApiRules),
    ...rows(builtin.providerSiteRules),
  ]
  const templates = rows(builtin.templateModelRules)
  const exact = [
    ...rows(builtin.builtinProviderModelRules),
    ...rows(personal.providerModelRules),
    ...rows(personal.manualProviderModelRules),
  ]
  return (p: Provider, template: string, type: string, id: string, fallback?: Model) => {
    const rules = [
      ...generic.filter(
        (r) =>
          matches(r.modelMatch, id, true) &&
          (r.apiTypeMatch === undefined || matches(r.apiTypeMatch, type)) &&
          (r.baseUrlMatch === undefined || matches(r.baseUrlMatch, p.baseURL)),
      ),
      ...templates.filter((r) => r.templateId === template && r.modelId === id),
      ...exact.filter((r) => r.providerId === p.id && r.modelId === id),
    ]
    let enabled = true,
      contextWindow = fallback?.contextWindow ?? 128_000,
      supportsImages = fallback?.supportsImages ?? false
    let values: string[] = fallback?.efforts ?? [],
      map = '',
      name = fallback?.name
    for (const rule of rules) {
      const c = row(rule.config),
        properties = row(c.properties),
        input = row(properties.inputFormat)
      const spec = row(c.optionSpecs).reasoningLevel
      if (typeof c.enabled === 'boolean') enabled = c.enabled
      if (typeof properties.contextWindow === 'number') contextWindow = properties.contextWindow
      if (typeof input.supportsImage === 'boolean') supportsImages = input.supportsImage
      if (spec === null || c.optionSpecs === null) {
        values = []
        map = ''
      }
      if (row(spec).values !== undefined) values = strings(row(spec).values)
      if (row(spec).map !== undefined) map = text(row(spec).map)
      name = text(rule.modelName ?? c.alias) || name
    }
    if (!enabled) return
    const choices = /^\{\s*\}$/.test(map) ? [] : efforts(values)
    let mapping: Model['mapping']
    if (switchMap(p.protocol, map, values)) {
      mapping = 'switch'
      // Selections store Effort, not a boolean. Reserve one internal key only
      // for a source that explicitly supports enabling the switch.
      if (!choices.length && values.some((v) => v === 'enabled' || v === 'on')) choices.push(levels[0])
    } else if (/budget_tokens|thinkingBudget|\bthinking\b/i.test(map) && !/effort/i.test(map)) {
      mapping = 'thinking'
    } else if (p.protocol === 'kimi' && /effort/i.test(map)) {
      mapping = 'effort'
    }
    const model = providerSchema.shape.models.element.safeParse({
      id,
      ...(name && { name }),
      contextWindow,
      supportsImages,
      efforts: choices,
      ...(mapping && { mapping }),
    })
    return model.data
  }
}

function collect(root: string) {
  const file = read(join(root, 'provider_config.json'))
  if (file.schemaVersion !== undefined && file.schemaVersion !== 1) throw Error('unsupported version')
  const personal = row(file.config ?? file),
    rules = rows(row(personal.providerConfigRules).providerRules)
  const builtin = rules.length ? baseline(root) : {},
    base = row(builtin.providerConfigRules)
  const resolveModel = modelRules(row(builtin.modelConfigRules), row(personal.modelConfigRules))
  const candidates: Candidate[] = []
  let skipped = 0
  const old = new Map<string, Candidate>()
  try {
    const legacyFile = read(join(root, 'config.json'))
    for (const [alias, value] of Object.entries(row(legacyFile.provider))) {
      const p = row(value),
        id = legacyId(text(p.id) || alias.trim())
      const entry = legacy(id, p)
      if (entry && !old.has(id)) old.set(id, entry)
      else skipped++
    }
  } catch {
    skipped++
  }

  const order = new Map(strings(personal.providerOrder).map((id, i) => [id, i]))
  const rank = (r: Row) => order.get(text(r.providerId)) ?? Infinity
  const seen = new Set<string>()
  for (const rule of rules.sort((a, b) => rank(a) - rank(b))) {
    const id = text(rule.providerId),
      template = text(rule.templateId),
      c = row(rule.config)
    const prior = old.get(id)
    old.delete(id) // Never resurrect a disabled or unsupported provider from the rollback file.
    if (!id || seen.has(id)) {
      skipped++
      continue
    }
    seen.add(id)
    const parent =
      rows(base.providerRules).find((r) => r.providerId === id) ??
      rows(base.templateRules).find((r) => r.templateId === template)
    const inherited = row(parent?.config),
      api = row(c.api),
      defaults = row(inherited.api)
    const url = endpoint(api.baseUrl === undefined ? defaults.baseUrl : api.baseUrl)
    const type = text(api.type === undefined ? defaults.type : api.type)
    const adapter = url && protocol(type, url, template || id)
    if (
      rule.enabled === false ||
      c.api === null ||
      (c.visibility ?? inherited.visibility) === 'hidden' ||
      !adapter
    ) {
      skipped++
      continue
    }
    const compatible =
      prior?.provider.baseURL === url && prior.provider.protocol === adapter ? prior : undefined
    const name =
      text(rule.providerName) ||
      text(row(parent?.templateNameMap)['zh-CN']) ||
      compatible?.provider.name ||
      id
    const provider: Provider = { id, name, baseURL: url, protocol: adapter, models: [] }
    const members = new Set([
      ...strings(c.builtinModelIds ?? inherited.builtinModelIds),
      ...strings(c.personalModelIds),
    ])
    const ids = new Set([
      ...strings(c.modelOrder).filter((m) => members.has(m) || (!parent && !!template) || !members.size),
      ...members,
    ])
    for (const modelId of ids) {
      const model = resolveModel(
        provider,
        template,
        type,
        modelId,
        compatible?.provider.models.find((m) => m.id === modelId),
      )
      if (model) provider.models.push(model)
      else skipped++
    }
    const access = row(c.access),
      authType = access.type ?? row(inherited.access).type
    let key: string | undefined
    let placeholderCredential = false
    if (!id.startsWith('account:') && c.access !== null) {
      if (authType === 'api-key' || authType === 'zhipu-coding-plan-api-key') {
        const parsed = parseCredential(access.apiKey)
        key = parsed.value
        placeholderCredential = !!parsed.placeholder
      }
      if ((authType === 'api-key' || authType === undefined) && access.apiKey === undefined) {
        key = compatible?.credential
        placeholderCredential = !!compatible?.placeholderCredential
      }
    }
    candidates.push({
      provider,
      credential: key,
      ...(placeholderCredential && { placeholderCredential: true }),
    })
  }
  candidates.push(...old.values())
  return { candidates, skipped }
}

// A copied key in a label, model ID or URL path would otherwise be exposed to the panel.
function includesCredential(p: Provider, values: Set<string>) {
  const fields = [p.id, p.name, p.baseURL, ...p.models.flatMap((m) => [m.id, m.name ?? ''])]
  for (const value of values) {
    if (fields.some((field) => field === value || (value.length >= 8 && field.includes(value)))) return true
  }
  return false
}

export function importProviders(store: Store): string {
  try {
    const root = join(store.home, 'v2')
    if (lstatSync(root, { throwIfNoEntry: false })) {
      const dest = relative(realpathSync(root), realpathSync(store.dir))
      if (!isAbsolute(dest) && dest !== '..' && !dest.startsWith('..' + sep))
        throw Error('overlapping storage')
    }
    let { candidates, skipped } = collect(root)
    // Without a credential to store, no private writer and no ACL work is needed.
    const secretsWrite = candidates.some((entry) => Boolean(entry.credential))
      ? store.prepareWrite('secrets.json')
      : undefined
    try {
      return store.atomic(() => {
        const c = config(store),
          keys = secrets(store)
        const privateValues = new Set<string>()
        for (const key of [...Object.values(keys), ...candidates.map((entry) => entry.credential)]) {
          if (!key) continue
          privateValues.add(key)
          const resolved = resolveKey(key)
          if (resolved) privateValues.add(resolved)
        }
        const changes: ProviderChanges = new Map()
        let added = 0,
          models = 0,
          newLevels = 0,
          newSwitches = 0,
          missing = 0,
          placeholders = 0,
          filled = 0
        for (const entry of candidates) {
          const result = providerSchema.safeParse(entry.provider)
          if (!result.success || !result.data.models.length || includesCredential(result.data, privateValues)) {
            skipped++
            continue
          }
          const p = result.data,
            existing = c.providers.filter((v) => v.id === p.id),
            prev = existing[0]
          // An orphaned credential has no provable origin. Do not bind it to a new catalog entry.
          if (
            existing.length > 1 ||
            (!prev && keys[p.id]) ||
            (prev && (endpoint(prev.baseURL) !== p.baseURL || prev.protocol !== p.protocol))
          ) {
            skipped++
            continue
          }
          if (!prev) {
            c.providers.push(p)
            added++
            models += p.models.length
          } else {
            const changed = new Set<string>()
            const saved = new Map(prev.models.map((m) => [m.id, m]))
            for (const model of p.models) {
              const current = saved.get(model.id)
              if (!current) {
                prev.models.push(model)
                changed.add(model.id)
                models++
                continue
              }
              if (!current.mapping && !current.efforts.length && model.mapping && model.efforts.length)
                current.mapping = model.mapping
              // Never leak the switch's internal selection key into a tiered
              // model or reinterpret saved choices under a different mapping.
              if (model.mapping === 'switch' || current.mapping === 'switch') {
                if (model.mapping === 'switch' && current.mapping === 'switch' && !current.efforts.length && model.efforts.length) {
                  current.efforts.push(model.efforts[0])
                  changed.add(model.id)
                  newSwitches++
                }
                continue
              }
              const fresh = model.efforts.filter((level) => !current.efforts.includes(level))
              if (fresh.length) {
                current.efforts.push(...fresh)
                current.efforts.sort((a, b) => levels.indexOf(a) - levels.indexOf(b))
                changed.add(model.id)
                newLevels += fresh.length
              }
            }
            if (changed.size) changes.set(p.id, changed)
          }
          if ((!keys[p.id] || isPlaceholderKey(keys[p.id])) && entry.credential) {
            const value = resolveKey(entry.credential)
            const origin = new URL(p.baseURL).origin
            const reused = Object.entries(keys).some(([id, key]) => {
              if (id === p.id) return false
              if (key !== entry.credential && (!value || resolveKey(key) !== value)) return false
              const bound = c.providers.filter((v) => v.id === id)
              return bound.length !== 1 || new URL(bound[0].baseURL).origin !== origin
            })
            if (!reused) {
              keys[p.id] = entry.credential
              if (prev) changes.set(p.id, 'all')
              filled++
            }
          }
          if (!usableKey(keys[p.id])) {
            missing++
            if (entry.placeholderCredential) placeholders++
          }
        }
        resetProviderFailures(store, c, changes)
        // Publish the catalog first: an interrupted import can leave a missing credential, never an unbound one.
        if (models || newLevels || newSwitches) store.write('config.json', c)
        if (filled) store.write('secrets.json', keys, secretsWrite)
        const extra =
          (newLevels ? `、${newLevels} 个推理档位` : '') + (newSwitches ? `、${newSwitches} 个思考开关` : '')
        const placeholderNote = placeholders ? `（已忽略 ${placeholders} 个占位符凭据）` : ''
        return `新增 ${added} 个供应商、${models} 个模型${extra}；跳过 ${skipped} 项；${missing} 个供应商缺少凭据${placeholderNote}${missing ? '，请手动填写或配置环境变量' : ''}。`
      })
    } finally {
      secretsWrite?.discard()
    }
  } catch (err) {
    // JSON, filesystem and schema errors may include private data.
    debug('importer', 'import_failed', err)
    return '导入失败，请检查配置文件和读写权限。'
  }
}
