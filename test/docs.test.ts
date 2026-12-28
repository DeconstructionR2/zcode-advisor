import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'

// The roadmap is the single backlog authority. Its anchors name a file and a
// symbol (`src/core/config.ts:select`), never a line number, which drifts with
// every edit.
const roadmap = 'docs/roadmap.md'
const filePattern = String.raw`(?:src|widget|test|scripts|native|\.github)/[\w./-]+\.[a-z][a-z0-9]*`
// Match any backticked repo path, including optional `:` or `#` anchor suffixes so
// malformed, dotted or `#`-separated anchors can never quietly bypass validation.
const refPattern = new RegExp(String.raw`\`(${filePattern})(?:([:#])([^\`\s]*))?\``, 'g')
const symbolPattern = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/
const lineSuffixPattern = /^L?\d+(?:-L?\d+)?$/i
const lineAnchorPattern = /(?<![A-Za-z0-9_/-])[\w./-]+\.[A-Za-z][A-Za-z0-9]{0,11}(?::[Ll]?|#[Ll]?)\d+(?:-[Ll]?\d+)?/g

const REGEX_PREFIX_KEYWORDS = new Set([
  'as',
  'await',
  'case',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'in',
  'new',
  'of',
  'return',
  'satisfies',
  'throw',
  'typeof',
  'void',
  'yield',
])
const CONTROL_KEYWORDS = new Set(['for', 'if', 'while', 'with'])

function isIdentStart(ch: string) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$'
}
function isIdentPart(ch: string) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function stripYamlOrShell(text: string): string {
  const lines = text.split('\n')
  return lines
    .map((line) => {
      let out = ''
      let i = 0
      let prevWs = true
      let prevDelim = true
      while (i < line.length) {
        const ch = line[i]!
        if (ch === '#' && prevWs) break
        if ((ch === '"' || ch === "'") && prevDelim) {
          const quote = ch
          out += ' '
          i++
          while (i < line.length) {
            const c = line[i]!
            if (quote === '"' && c === '\\') {
              i += 2
              continue
            }
            if (quote === "'" && c === "'" && line[i + 1] === "'") {
              i += 2
              continue
            }
            i++
            if (c === quote) break
          }
          prevWs = false
          prevDelim = false
          continue
        }
        out += ch
        prevWs = ch === ' ' || ch === '\t' || ch === '\r'
        prevDelim = prevWs || ':,-[{(='.includes(ch)
        i++
      }
      return out
    })
    .join('\n')
}

// Lexically strip comments, string/template prose and regex literals without
// desyncing on quotes inside regexes (e.g. `/["'`]/`) or nested `${...}` blocks.
function stripCode(text: string, allowJsLiterals: boolean, path: string): string {
  let out = ''
  let i = 0
  const n = text.length
  let canStartRegex = true
  let prevWasDot = false
  let lastWord = ''
  let inTemplate = false
  const templateBraces: number[] = []
  const parenKind: ('control' | 'expr')[] = []

  while (i < n) {
    if (inTemplate) {
      const ch = text[i]!
      if (ch === '\\') {
        if (text[i + 1] === '\r' && text[i + 2] === '\n') {
          out += '\n'
          i += 3
          continue
        }
        if (text[i + 1] === '\n') out += '\n'
        i += 2
        continue
      }
      if (ch === '`') {
        out += ' '
        inTemplate = false
        canStartRegex = false
        prevWasDot = false
        lastWord = ''
        i++
        continue
      }
      if (ch === '$' && text[i + 1] === '{') {
        out += ' '
        inTemplate = false
        templateBraces.push(0)
        canStartRegex = true
        prevWasDot = false
        lastWord = ''
        i += 2
        continue
      }
      if (ch === '\n') out += '\n'
      i++
      continue
    }

    const ch = text[i]!
    const next = text[i + 1]

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      out += ' '
      i += 2
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      out += ' '
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n'
        i++
      }
      if (i < n) i += 2
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      out += ' '
      i++
      while (i < n) {
        const c = text[i]!
        if (c === '\\') {
          if (text[i + 1] === '\r' && text[i + 2] === '\n') {
            out += '\n'
            i += 3
            continue
          }
          if (text[i + 1] === '\n') out += '\n'
          i += 2
          continue
        }
        if (c === '\n') break
        i++
        if (c === quote) break
      }
      canStartRegex = false
      prevWasDot = false
      lastWord = ''
      continue
    }
    if (allowJsLiterals && ch === '`') {
      out += ' '
      inTemplate = true
      i++
      continue
    }
    if (allowJsLiterals && ch === '/' && canStartRegex) {
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < n) {
        const c = text[j]!
        if (c === '\n' || c === '\r') break
        if (c === '\\') {
          if (j + 1 >= n || text[j + 1] === '\n' || text[j + 1] === '\r') break
          j += 2
          continue
        }
        if (c === '[' && !inClass) inClass = true
        else if (c === ']' && inClass) inClass = false
        else if (c === '/' && !inClass) {
          closed = true
          j++
          while (j < n && /[a-zA-Z]/.test(text[j]!)) j++
          break
        }
        j++
      }
      if (closed) {
        out += ' '
        i = j
        canStartRegex = false
        prevWasDot = false
        lastWord = ''
        continue
      }
    }
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < n && isIdentPart(text[j]!)) j++
      const word = text.slice(i, j)
      out += word
      const keyword = !prevWasDot ? word : ''
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(keyword)
      lastWord = keyword
      prevWasDot = false
      i = j
      continue
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1
      while (j < n && (isIdentPart(text[j]!) || text[j] === '.')) j++
      out += text.slice(i, j)
      canStartRegex = false
      prevWasDot = false
      lastWord = ''
      i = j
      continue
    }
    if (ch === '(') {
      out += ch
      parenKind.push(CONTROL_KEYWORDS.has(lastWord) ? 'control' : 'expr')
      canStartRegex = true
      prevWasDot = false
      lastWord = ''
      i++
      continue
    }
    if (ch === ')') {
      out += ch
      canStartRegex = parenKind.pop() === 'control'
      prevWasDot = false
      lastWord = ''
      i++
      continue
    }
    if (ch === '{') {
      out += ch
      if (templateBraces.length) templateBraces[templateBraces.length - 1]!++
      canStartRegex = true
      prevWasDot = false
      lastWord = ''
      i++
      continue
    }
    if (ch === '}') {
      if (templateBraces.length) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop()
          out += ' '
          inTemplate = true
          i++
          continue
        }
        templateBraces[templateBraces.length - 1]!--
      }
      out += ch
      canStartRegex = true
      prevWasDot = false
      lastWord = ''
      i++
      continue
    }
    if (ch === ']') {
      out += ch
      canStartRegex = false
      prevWasDot = false
      lastWord = ''
      i++
      continue
    }
    if (ch === '.' && text[i + 1] === '.' && text[i + 2] === '.') {
      out += '...'
      canStartRegex = true
      prevWasDot = false
      lastWord = ''
      i += 3
      continue
    }
    if (ch === '.') {
      out += ch
      canStartRegex = false
      prevWasDot = true
      lastWord = ''
      i++
      continue
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next
      canStartRegex = false
      prevWasDot = false
      lastWord = ''
      i += 2
      continue
    }
    if (ch === '=' && next === '>') {
      out += '=>'
      canStartRegex = true
      prevWasDot = false
      lastWord = ''
      i += 2
      continue
    }
    if (ch === '!' && next !== '=') {
      out += ch
      prevWasDot = false
      lastWord = ''
      i++
      continue
    }
    out += ch
    canStartRegex = true
    prevWasDot = false
    lastWord = ''
    i++
  }

  if (allowJsLiterals && (inTemplate || templateBraces.length || parenKind.length)) {
    throw Error(`Lexer desynced while scanning ${path}`)
  }
  return out
}

function stripNonCode(text: string, path: string): string {
  if (/\.(?:ya?ml|sh)$/i.test(path)) return stripYamlOrShell(text)
  if (/\.[cm]?[jt]sx?$/i.test(path)) return stripCode(text, true, path)
  if (/\.[ch]$/i.test(path)) return stripCode(text, false, path)
  return text
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function hasSymbol(code: string, symbol: string, path: string): boolean {
  const boundary = /\.ya?ml$/i.test(path) ? String.raw`[\w$-]` : String.raw`[\w$]`
  return symbol
    .split('.')
    .every((part) => new RegExp(String.raw`(?<!${boundary})${escapeRe(part)}(?!${boundary})`).test(code))
}

function names(text: string, symbol: string, path: string): boolean {
  return hasSymbol(stripNonCode(text, path), symbol, path)
}

function collectRefs(markdown: string) {
  const paths = new Set<string>()
  const anchors: { path: string; sep: string; symbol: string }[] = []
  for (const match of markdown.matchAll(refPattern)) {
    const path = match[1]!
    const sep = match[2]
    const symbol = match[3]
    paths.add(path)
    if (sep !== undefined) anchors.push({ path, sep, symbol: symbol ?? '' })
  }
  return { paths, anchors }
}

function findLineAnchors(markdown: string): string[] {
  const withoutUrls = markdown.replace(/https?:\/\/[^\s)>\]]+/g, '')
  return [...withoutUrls.matchAll(lineAnchorPattern)].map((match) => match[0]!)
}

// The size floors only rule out a match that quietly went empty; editing the
// roadmap must not have to keep a count.
test('roadmap: every source path it names exists', () => {
  const { paths } = collectRefs(readFileSync(roadmap, 'utf8'))
  assert.ok(paths.size >= 15, 'the roadmap stopped naming source files')
  for (const path of paths) assert.ok(existsSync(path), `${roadmap} names a missing file: ${path}`)
})

test('roadmap: file:symbol anchors resolve in code, and no line-number anchor remains', () => {
  const text = readFileSync(roadmap, 'utf8')
  const { anchors } = collectRefs(text)
  assert.ok(anchors.length >= 20, 'the roadmap stopped anchoring its claims to symbols')
  const stripped = new Map<string, string>()
  for (const { path, sep, symbol } of anchors) {
    assert.ok(
      !lineSuffixPattern.test(symbol),
      `${roadmap} uses line-number anchor ${path}${sep}${symbol}; cite a symbol instead`,
    )
    assert.match(symbol, symbolPattern, `${roadmap} has malformed anchor ${path}${sep}${symbol}`)
    let code = stripped.get(path)
    if (code === undefined) {
      code = stripNonCode(readFileSync(path, 'utf8'), path)
      stripped.set(path, code)
    }
    assert.ok(
      hasSymbol(code, symbol, path),
      `${roadmap} anchors ${symbol} in ${path}, which no longer names it in code`,
    )
  }
  assert.deepEqual(findLineAnchors(text), [], 'cite a file and a symbol, not a line number')
})

test('roadmap anchor gate strips comments, string prose and YAML comments without regex desync', () => {
  // Trailing // comments, inline /* */ comments and mid-string prose must not keep dead symbols alive.
  const ts = [
    'const ok = 1 // deadTrailing',
    'const a = /* deadInline */ 2',
    'const msg = "prose with deadDouble inside"',
    "const single = 'prose with deadSingle inside'",
    'const tpl = `prose deadTemplate ${liveExpr} tail`',
    'const re = /["\'`]/g',
    'export function afterRegex() { return liveAfterRegex / 2 }',
    'class Store { prune() { return 1 } }',
  ].join('\n')
  for (const dead of ['deadTrailing', 'deadInline', 'deadDouble', 'deadSingle', 'deadTemplate'])
    assert.equal(names(ts, dead, 'src/example.ts'), false, dead)
  for (const live of ['liveExpr', 'afterRegex', 'liveAfterRegex', 'Store.prune'])
    assert.equal(names(ts, live, 'src/example.ts'), true, live)
  assert.equal(names(ts, 'Store.missing', 'src/example.ts'), false)

  // YAML comments and quoted strings must not satisfy a job-id anchor, while real keys do.
  const yaml = [
    'jobs:',
    '  # dead-job-comment',
    '  real-job:',
    '    name: "dead-job-quoted # not comment" # dead-job-inline',
    "    run: echo 'dead-job-single'",
  ].join('\n')
  assert.equal(names(yaml, 'real-job', '.github/workflows/ci.yml'), true)
  for (const dead of ['dead-job-comment', 'dead-job-quoted', 'dead-job-inline', 'dead-job-single'])
    assert.equal(names(yaml, dead, '.github/workflows/ci.yml'), false, dead)

  // Dotted symbols, `#`-separated anchors and arbitrary-extension line numbers are all caught.
  const refs = collectRefs('`src/core/state-ledger.ts:Store.prune` `src/core/config.ts#select` `scripts/output-root.d.mts`')
  assert.deepEqual([...refs.paths], [
    'src/core/state-ledger.ts',
    'src/core/config.ts',
    'scripts/output-root.d.mts',
  ])
  assert.deepEqual(refs.anchors, [
    { path: 'src/core/state-ledger.ts', sep: ':', symbol: 'Store.prune' },
    { path: 'src/core/config.ts', sep: '#', symbol: 'select' },
  ])
  assert.deepEqual(
    findLineAnchors(
      'See `scripts/output-root.d.mts:2`, `panel.html#L10`, `foo.js:12`, `bar.sql#5`, https://example.org:8080 and 127.0.0.1:9333.',
    ),
    ['scripts/output-root.d.mts:2', 'panel.html#L10', 'foo.js:12', 'bar.sql#5'],
  )
})
