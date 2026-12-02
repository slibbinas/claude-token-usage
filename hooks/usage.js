// Token counter for the Token usage pane.
// Reads Claude Code transcripts (~/.claude/projects/**/*.jsonl) and takes from them only the `usage`
// numbers, the time and the model of each assistant response. It never takes, keeps or prints any text.
// A cache (token-usage-cache.json) remembers how far each file was read, so later runs read only what
// was appended.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const HOME = os.homedir()
const PROJECTS = path.join(HOME, '.claude', 'projects')
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local')
// Where the Claude desktop app keeps its session list (Windows); elsewhere titles fall back to the project.
const DESKTOP = path.join(LOCAL, 'Claude-Data')
const CACHE_DIR = process.platform === 'win32' ? path.join(LOCAL, 'ClaudeTokenUsage') : path.join(HOME, '.cache', 'claude-token-usage')
const CACHE = path.join(CACHE_DIR, 'token-usage-cache.json')
const CACHE_VERSION = 1
const CHUNK = 8 * 1024 * 1024
const HEAD = 6000
const WORKING_MS = 2 * 60 * 1000
const CONTEXT_WINDOW = 1000000

const now = Date.now()
const DAY = now - 24 * 3600 * 1000
const HOUR = now - 3600 * 1000

// Weighted tokens by price ratios: input 1, cache write 1.25, cache read 0.1, output 5.
const weighted = u =>
  (u.input_tokens || 0) +
  (u.cache_creation_input_tokens || 0) * 1.25 +
  (u.cache_read_input_tokens || 0) * 0.1 +
  (u.output_tokens || 0) * 5
const rawSum = u =>
  (u.input_tokens || 0) +
  (u.cache_creation_input_tokens || 0) +
  (u.cache_read_input_tokens || 0) +
  (u.output_tokens || 0)

function loadCache() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'))
    if (c.version === CACHE_VERSION) return c
  } catch {}
  return { version: CACHE_VERSION, files: {}, sessions: {}, heads: {} }
}

function walk(dir, out, filter) {
  let list
  try { list = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of list) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out, filter)
    else if (filter(e.name)) out.push(p)
  }
  return out
}

// A session's key: its main transcript's id; subagent transcripts count for their parent session.
function keyOf(file) {
  const rel = path.relative(PROJECTS, file).split(path.sep)
  const isMain = rel.length === 2
  const key = isMain ? rel[1].replace(/\.jsonl$/, '') : rel[1]
  return { key, project: rel[0], isMain }
}

function session(cache, key, project) {
  return cache.sessions[key] || (cache.sessions[key] = {
    project, ev: {}, ctx: 0, ctxAt: 0, model: '', lastAt: 0, mtime: 0,
  })
}

function readNew(cache, file, stat) {
  const { key, project, isMain } = keyOf(file)
  const s = session(cache, key, project)
  if (stat.mtimeMs > s.mtime) s.mtime = stat.mtimeMs
  let f = cache.files[file]
  if (!f || stat.size < f.offset) f = cache.files[file] = { offset: 0 }
  if (stat.size === f.offset) return 0
  const fd = fs.openSync(file, 'r')
  let pos = f.offset
  let carry = Buffer.alloc(0)
  let bytes = 0
  try {
    while (pos < stat.size) {
      const len = Math.min(CHUNK, stat.size - pos)
      const buf = Buffer.alloc(len)
      const n = fs.readSync(fd, buf, 0, len, pos)
      if (n <= 0) break
      pos += n
      bytes += n
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n)
      let start = 0
      let nl
      while ((nl = data.indexOf(10, start)) !== -1) {
        line(s, data, start, nl, isMain)
        start = nl + 1
      }
      carry = Buffer.from(data.subarray(start))
    }
  } finally {
    fs.closeSync(fd)
  }
  // An unfinished last line is left for the next run.
  f.offset = pos - carry.length
  return bytes
}

const USAGE = Buffer.from('"usage"')
const ASSISTANT = Buffer.from('"type":"assistant"')

function line(s, data, start, end, isMain) {
  const slice = data.subarray(start, end)
  if (slice.indexOf(USAGE) === -1 || slice.indexOf(ASSISTANT) === -1) return
  let o
  try { o = JSON.parse(slice.toString('utf8')) } catch { return }
  if (o.type !== 'assistant' || !o.message || !o.message.usage) return
  const at = Date.parse(o.timestamp)
  if (!(at > 0)) return
  const u = o.message.usage
  if (at > s.lastAt) s.lastAt = at
  if (isMain && !o.isSidechain && at >= s.ctxAt) {
    s.ctxAt = at
    s.ctx = rawSum(u)
    s.model = o.message.model || s.model
  }
  if (at < DAY) return
  // One response repeats in the transcript for each content block: it is counted once.
  const id = (o.requestId || '') + '|' + (o.message.id || '')
  s.ev[id] = [at, Math.round(weighted(u)), rawSum(u)]
}

// The desktop app's session list: cliSessionId -> title, account folder, archived.
function desktopSessions(cache) {
  const files = []
  let roots
  try { roots = fs.readdirSync(DESKTOP, { withFileTypes: true }) } catch { roots = [] }
  for (const r of roots) {
    if (!r.isDirectory()) continue
    walk(path.join(DESKTOP, r.name, 'claude-code-sessions'), files, n => n.startsWith('local_') && n.endsWith('.json'))
  }
  const heads = {}
  const byCli = {}
  for (const f of files) {
    let st
    try { st = fs.statSync(f) } catch { continue }
    let h = cache.heads[f]
    if (!h || h.mtime !== st.mtimeMs) {
      const fd = fs.openSync(f, 'r')
      const buf = Buffer.alloc(HEAD)
      const n = fs.readSync(fd, buf, 0, HEAD, 0)
      fs.closeSync(fd)
      const t = buf.toString('utf8', 0, n)
      const str = name => {
        const m = t.match(new RegExp('"' + name + '":"((?:[^"\\\\]|\\\\.)*)"'))
        if (!m) return ''
        try { return JSON.parse('"' + m[1] + '"') } catch { return m[1] }
      }
      const parts = path.relative(DESKTOP, f).split(path.sep)
      h = {
        mtime: st.mtimeMs,
        local: str('sessionId'),
        cli: str('cliSessionId'),
        lastCli: str('lastAssistantCliSessionId'),
        title: str('title'),
        archived: /"isArchived":true/.test(t),
        account: parts[2] || '',
      }
    }
    heads[f] = h
    for (const id of [h.cli, h.lastCli]) if (id) byCli[id] = h
  }
  cache.heads = heads
  return byCli
}

// A leading colored status dot (some mods put one in session titles, e.g. "🟡1h ") is dropped.
function cleanTitle(t) {
  return t.replace(/^[\u{1F534}\u{1F535}\u{1F7E0}-\u{1F7EB}\u{26AA}\u{26AB}]\S*\s*/u, '').trim()
}

function projectLabel(dir) {
  const parts = dir.split(/-+/).filter(Boolean)
  return parts.slice(-2).join(' ')
}

function main() {
  const t0 = Date.now()
  const cache = loadCache()
  const files = walk(PROJECTS, [], n => n.endsWith('.jsonl'))
  const alive = new Set()
  let bytes = 0
  for (const file of files) {
    let st
    try { st = fs.statSync(file) } catch { continue }
    const known = cache.files[file]
    // Old files never read before are skipped: they used nothing in the last day.
    if (!known && st.mtimeMs < DAY) continue
    alive.add(file)
    bytes += readNew(cache, file, st)
  }
  for (const f of Object.keys(cache.files)) if (!alive.has(f)) delete cache.files[f]

  const byCli = desktopSessions(cache)
  // This session (argv[2] is its CLAUDE_CODE_SESSION_ID) names the account: only that account's sessions
  // are listed, and sessions the desktop app does not know (their account is unknown).
  const self = byCli[process.argv[2] || '']
  const account = self ? self.account : ''
  const out = []
  for (const [key, s] of Object.entries(cache.sessions)) {
    for (const [id, e] of Object.entries(s.ev)) if (e[0] < DAY) delete s.ev[id]
    if (s.lastAt < DAY && Object.keys(s.ev).length === 0) {
      delete cache.sessions[key]
      continue
    }
    let hourW = 0, dayW = 0, hourRaw = 0, dayRaw = 0
    for (const [at, w, raw] of Object.values(s.ev)) {
      dayW += w; dayRaw += raw
      if (at >= HOUR) { hourW += w; hourRaw += raw }
    }
    const d = byCli[key]
    if (account && d && d.account !== account) continue
    out.push({
      key,
      local: d ? d.local : '',
      title: d && d.title ? cleanTitle(d.title) : projectLabel(s.project) + ' · ' + key.slice(0, 8),
      isDesktop: !!d,
      isArchived: d ? d.archived : false,
      isWorking: now - s.mtime < WORKING_MS,
      hourW, dayW, hourRaw, dayRaw,
      ctx: s.ctx,
      ctxPct: Math.round((s.ctx / CONTEXT_WINDOW) * 100),
      model: s.model,
      lastAt: s.lastAt,
    })
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  fs.writeFileSync(CACHE, JSON.stringify(cache))
  process.stdout.write(JSON.stringify({ at: now, ms: Date.now() - t0, bytes, self: self ? self.local : '', sessions: out }))
}

main()
