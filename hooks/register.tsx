import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Filter, Limit, Session, Snapshot, Sort } from '../types'

const PANE = 'token-usage'
const TITLE = 'Token usage'
const PERIOD_MS = 60 * 1000
const SHOWN = 25
// "compact" is offered from this context fill on (the bar turns amber at 70 %, red at 90 %).
const COMPACT_FROM = 70
const REPO_URL = 'https://github.com/slibbinas/claude-token-usage'
const AUTHOR_URL = 'https://github.com/slibbinas'

const snapshot = atom({ plugin: 'token-usage', key: 'snapshot' } as const, null, { shape: 'snapshot-1' })
const sortBy = atom({ plugin: 'token-usage', key: 'sortBy' } as const, 'hour' as Sort)
// By default only working sessions are listed.
// The legend is folded until opened.
const showLegend = atom({ plugin: 'token-usage', key: 'showLegend' } as const, false)
const filterBy = atom({ plugin: 'token-usage', key: 'filterBy' } as const, 'working' as Filter, { shape: 'filter-1' })

const NODES = ['node', 'C:\\Program Files\\nodejs\\node.exe']

// 6 712 345 -> "6.7M", 845 000 -> "845k".
const amount = (n: number) => {
  if (n < 1) return '0'
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M'
  if (n >= 1e3) return Math.round(n / 1e3) + 'k'
  return String(Math.round(n))
}

// 7 380 000 ms -> "2 h 3 min".
const duration = (ms: number) => {
  const min = Math.max(1, Math.round(ms / 60000))
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60
  if (d > 0) return `${d} d ${h} h`
  if (h > 0) return `${h} h ${m} min`
  return `${m} min`
}

const resetsIn = (iso: string | undefined, now: number) => {
  if (!iso) return ''
  const ms = Date.parse(iso) - now
  return ms > 0 ? `resets in ${duration(ms)}` : 'resets now'
}

const clock = (ms: number) => {
  const t = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(t.getHours())}:${p(t.getMinutes())}`
}

// Forecast at the average pace since the window started (window start = reset time - window length).
const WINDOW_MS: Record<string, number> = { '5-hour': 5 * 3600 * 1000, Weekly: 7 * 24 * 3600 * 1000 }
const MIN_ELAPSED_MS = 10 * 60 * 1000

const forecast = (l: Limit, now: number): { text: string; isBad: boolean } => {
  const length = WINDOW_MS[l.label]
  const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN
  if (!length || !(reset > now)) return { text: '', isBad: false }
  if (l.percentUsed >= 100) return { text: 'used up', isBad: true }
  const elapsed = now - (reset - length)
  if (elapsed < MIN_ELAPSED_MS || l.percentUsed <= 0) return { text: 'pace not known yet', isBad: false }
  const toFull = ((100 - l.percentUsed) * elapsed) / l.percentUsed
  if (toFull >= reset - now) return { text: 'at this pace it lasts until the reset', isBad: false }
  return { text: `at this pace it runs out in ${duration(toFull)} (~${clock(now + toFull)})`, isBad: true }
}

const windowLabel = (label: string) =>
  label === '5-hour limit' ? '5-hour' : label === 'Weekly · all models' ? 'Weekly' : label

let timer: { cancel: () => void } | undefined
let isBusy = false

// Sends /compact to a session after the person confirms.
async function compact($: EngineInterface, s: Session) {
  let answer = ''
  try {
    answer = await $.ui.ask(`Compact the session "${s.title}" (context ${s.ctxPct} %)? It is sent the /compact command.`, [
      'Compact',
      'Cancel',
    ])
  } catch {
    return
  }
  if (answer !== 'Compact') return
  try {
    const r = await $.mcp.call('ccd_session_mgmt', 'send_message', { session_id: s.local, message: '/compact' })
    const text = r.content.find((c: any) => c.type === 'text')?.text ?? ''
    $.ui.toast(r.isError ? `Failed: ${text.slice(0, 200)}` : `/compact sent: ${s.title}`)
  } catch (err) {
    $.ui.toast(`Failed: ${String(err).slice(0, 200)}`)
  }
}

// The app sometimes answers "unavailable" for a moment: the last limits it gave are kept.
let lastLimits: Limit[] | undefined

// Plan limits from the desktop app; while it does not answer, the last ones it gave; before any,
// the ones this session's last response carried.
async function limits($: EngineInterface): Promise<Limit[]> {
  try {
    const r = await $.mcp.call('ccd_session_mgmt', 'get_usage', {})
    const text = r.content.find((c: any) => c.type === 'text')?.text
    const plan = text ? JSON.parse(text).plan : undefined
    if (plan?.status === 'ok' && Array.isArray(plan.windows)) {
      const got: Limit[] = plan.windows
        .filter((w: any) => w.label === '5-hour limit' || w.label === 'Weekly · all models')
        .map((w: any) => ({ label: windowLabel(w.label), percentUsed: w.percentUsed, resetsAt: w.resetsAt }))
      lastLimits = got
      return got
    }
  } catch {}
  if (lastLimits) return lastLimits
  const u = await $.session.usage()
  return u.rateLimits
    .filter((r: any) => r.kind === 'five_hour' || r.kind === 'seven_day')
    .map((r: any) => ({
      label: r.kind === 'five_hour' ? '5-hour' : 'Weekly',
      percentUsed: r.percentUsed,
      resetsAt: r.resetsAt,
    }))
}

async function count($: EngineInterface): Promise<any> {
  const script = `${$.plugin.root}/hooks/usage.js`
  // The session id lets the counter keep to this account's sessions.
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const sessionId = env.CLAUDE_CODE_SESSION_ID ?? ''
  let last = ''
  for (const exe of NODES) {
    try {
      const r = await $.process.run([exe, script, sessionId], { timeoutMs: 10 * 60 * 1000 })
      if (r.exitCode === 0) return JSON.parse(r.stdout)
      last = r.stderr.slice(0, 300)
    } catch (err) {
      last = String(err).slice(0, 300)
    }
  }
  throw new Error(last || 'node did not start')
}

async function refresh($: EngineInterface) {
  if (isBusy) return
  isBusy = true
  try {
    const [counted, lim] = await Promise.all([count($), limits($).catch(() => [] as Limit[])])
    const s: Snapshot = {
      at: counted.at,
      ms: counted.ms,
      sessions: counted.sessions,
      limits: lim,
      selfLocal: counted.self ?? '',
      error: '',
    }
    await update($, snapshot, () => s)
  } catch (err) {
    await update($, snapshot, old => ({
      ...(old ?? { at: Date.now(), ms: 0, sessions: [], limits: [], selfLocal: '' }),
      error: String(err).slice(0, 300),
    }))
  } finally {
    isBusy = false
  }
}

async function open($: EngineInterface) {
  const opened = await $.ui.open({ id: PANE, title: TITLE })
  await refresh($)
  if (!timer) {
    timer = $.clock.every(PERIOD_MS, async () => {
      // Counts only while the pane is open.
      const isUp = (await $.ui.panes()).some((p: any) => p.id === PANE)
      if (!isUp) {
        timer?.cancel()
        timer = undefined
        return
      }
      await refresh($)
    })
  }
  return opened
}

async function toggle($: EngineInterface) {
  if ((await $.ui.panes()).some(p => p.id === PANE)) {
    timer?.cancel()
    timer = undefined
    await $.ui.close({ id: PANE })
    return { text: 'Token usage pane closed.' }
  }
  await open($)
  return { text: 'Token usage pane opened.' }
}

// A thin bar: the SVG stretches over its box, its height fixed in pixels by the Svg's height.
const barSvg = (pct: number, color: string, h: number) => {
  const w = Math.round(Math.max(0, Math.min(100, pct)) * 10)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${h}" viewBox="0 0 1000 ${h}" preserveAspectRatio="none"><rect width="1000" height="${h}" rx="${h / 2}" fill="#8888884d"/><rect width="${w}" height="${h}" rx="${h / 2}" fill="${color}"/></svg>`
}
const RED = '#E24B4A'
const barColor = (p: number) => (p >= 90 ? RED : p >= 70 ? '#BA7517' : '#378ADD')

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'token-usage', description: 'Open or close the Token usage pane' })
    const started = await next(e)
    // After a reload the pane stays open but its timer is gone: start it again.
    if ((await $.ui.panes()).some(p => p.id === PANE)) void open($)
    return started
  })

  on('command.run', { command: 'token-usage' }, $ => toggle($))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button, Link } = els
    // The terminal has no Svg: no bars there.
    const Svg = 'Svg' in els ? els.Svg : undefined
    // color: in place of the color by percent (a limit bar turns red when the pace will not last).
    const bar = (pct: number, height: number, alt: string, color?: string) =>
      Svg ? <Svg source={barSvg(pct, color ?? barColor(pct), 10)} alt={alt} height={height} /> : null
    const s = await read($, snapshot)
    const sort = await read($, sortBy)
    const filter = await read($, filterBy)
    const legend = await read($, showLegend)

    if (!s) return <Text dimColor>Counting…</Text>

    // "Working": sessions whose transcript changed in the last 2 min (●).
    const visible = s.sessions.filter(x => (filter === 'working' ? x.isWorking : true))
    const sessions = [...visible]
      .filter(x => x.dayW > 0)
      .sort((a, b) => (sort === 'hour' ? b.hourW - a.hourW || b.dayW - a.dayW : b.dayW - a.dayW))
      .slice(0, SHOWN)
    const totalH = visible.reduce((n, x) => n + x.hourW, 0)
    const totalD = visible.reduce((n, x) => n + x.dayW, 0)
    const NUM = 7
    const CTX = 5

    // Switches without a frame (the app sets a button's height): the chosen one blue and bold,
    // the other grey and underlined, like a link to press.
    const switchTo = (label: string, isOn: boolean, onPress: () => unknown) => (
      <Button key={label} label={label} plain onPress={onPress}>
        <Text size="footnote" weight={isOn ? 'bold' : 'regular'} color={isOn ? 'suggestion' : undefined} dimColor={!isOn} underline={!isOn}>
          {label}
        </Text>
      </Button>
    )

    const figure = (text: string, opts: { color?: string; dim?: boolean; small?: boolean } = {}) => (
      <Box width={NUM} justifyContent="flex-end">
        <Text tabular wrap="truncate" color={opts.color} dimColor={opts.dim} size={opts.small ? 'caption' : undefined}>
          {text}
        </Text>
      </Box>
    )

    // "compact": idle desktop sessions from COMPACT_FROM % context on, never this one.
    const canCompact = (x: Session) =>
      !x.isWorking && !x.isArchived && !!x.local && x.local !== s.selfLocal && x.ctxPct >= COMPACT_FROM

    // First line: state and title over the whole width, a small "compact" at its end.
    // Second line, right under it: the context bar (about 2/3 of the width), context %, last hour, last day.
    const row = (x: Session) => (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1} alignItems="center">
          <Box width={2}>
            <Text color={x.isWorking ? 'success' : 'inactive'}>{x.isWorking ? '●' : '○'}</Text>
          </Box>
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Text wrap="truncate-end" dimColor={x.isArchived}>
              {x.title + (x.isArchived ? ' · archived' : '')}
            </Text>
          </Box>
          {canCompact(x) && (
            <Button key={`compact-${x.key}`} label="Compact" plain onPress={() => compact($, x)}>
              <Text size="caption" color={x.ctxPct >= 90 ? 'error' : 'warning'}>
                compact
              </Text>
            </Button>
          )}
        </Box>
        <Box flexDirection="row" gap={1} alignItems="center">
          <Box width={2} />
          <Box flexGrow={1} flexShrink={1} minWidth={0} alignSelf="center" flexDirection="column" justifyContent="center">
            {bar(x.ctxPct, 3, `Context ${x.ctxPct} %`)}
          </Box>
          <Box width={CTX} justifyContent="flex-end">
            <Text size="caption" dimColor tabular wrap="truncate">{`${x.ctxPct} %`}</Text>
          </Box>
          {figure(amount(x.hourW), { color: x.hourW >= 2e6 ? 'error' : undefined, dim: x.hourW < 1, small: true })}
          {figure(amount(x.dayW), { small: true })}
        </Box>
      </Box>
    )

    // paddingRight: keeps the scroll bar off the content.
    return (
      <Box flexDirection="column" gap={1} paddingRight={2}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text dimColor size="caption">{`Updated ${clock(s.at)} · every 60 s`}</Text>
          <Button onPress={() => refresh($)}>Refresh</Button>
        </Box>

        <Box flexDirection="column" gap={1}>
          {s.limits.length === 0 && <Text dimColor>Plan limits could not be read.</Text>}
          {s.limits.map(l => {
            const f = forecast(l, Date.now())
            return (
              <Box flexDirection="column" gap="xs">
                <Box flexDirection="row" gap={1}>
                  <Box flexGrow={1}>
                    <Text wrap="truncate">{l.label}</Text>
                  </Box>
                  <Text tabular wrap="truncate">{`${l.percentUsed} %`}</Text>
                  <Box width={24} justifyContent="flex-end">
                    <Text dimColor wrap="truncate">{resetsIn(l.resetsAt, Date.now())}</Text>
                  </Box>
                </Box>
                {bar(l.percentUsed, 3, `${l.label} ${l.percentUsed} %`, f.isBad ? RED : undefined)}
                {f.text ? (
                  <Text size="caption" color={f.isBad ? 'error' : undefined} dimColor={!f.isBad}>
                    {f.text}
                  </Text>
                ) : null}
              </Box>
            )
          })}
        </Box>

        <Box flexDirection="column" gap="xs">
          <Box flexDirection="row" gap={1} alignItems="center">
            <Box width={2} />
            <Box flexGrow={1} flexDirection="row" gap={1}>
              {switchTo('Working', filter === 'working', () => update($, filterBy, () => 'working'))}
              {switchTo('All', filter !== 'working', () => update($, filterBy, () => 'all'))}
            </Box>
            <Box width={CTX} />
            <Box width={NUM} justifyContent="flex-end">
              {switchTo('1 h', sort === 'hour', () => update($, sortBy, () => 'hour'))}
            </Box>
            <Box width={NUM} justifyContent="flex-end">
              {switchTo('Day', sort === 'day', () => update($, sortBy, () => 'day'))}
            </Box>
          </Box>
          {sessions.length === 0 && <Text dimColor>No such sessions.</Text>}
          {sessions.map(row)}
          <Box flexDirection="row" gap={1}>
            <Box width={2} />
            <Box flexGrow={1}>
              <Text dimColor>Total</Text>
            </Box>
            <Box width={CTX} />
            {figure(amount(totalH))}
            {figure(amount(totalD))}
          </Box>
        </Box>

        {switchTo(legend ? 'Legend ▾' : 'Legend ▸', false, () => update($, showLegend, v => !v))}
        {legend && (
        <Box flexDirection="column" gap="xs">
          <Text dimColor size="caption">● working: the session wrote to its transcript in the last 2 min · ○ idle</Text>
          <Text dimColor size="caption">
            Tokens are weighted by API price (input ×1, cache write ×1.25, cache read ×0.1, output ×5), so the biggest
            number is the session that costs your plan the most. A long session rereading its cache counts far less
            than raw tokens suggest.
          </Text>
          <Text dimColor size="caption">
            Context %: how full the session's 1M-token context window is. From 70 % an idle session gets "compact",
            which sends it /compact after you confirm.
          </Text>
          <Text dimColor size="caption">
            Forecast: the average pace since the limit window started. /token-usage opens and closes this pane.
          </Text>
        </Box>
        )}
        {s.error && <Text color="error">{`Error: ${s.error}`}</Text>}
        <Box flexDirection="row" gap={1} flexWrap="wrap">
          <Text dimColor size="caption">by slibbinas ·</Text>
          <Link href={REPO_URL} label="claude-token-usage" />
          <Text dimColor size="caption">·</Text>
          <Link href={AUTHOR_URL} label="github.com/slibbinas" />
        </Box>
      </Box>
    )
  })

  // The right-click menu on a transcript row: opens or closes the pane.
  on('ui.render', { component: 'ContextMenu' }, async ($, e) => {
    const { Button } = $.ui.resolve(e)
    return (
      <Button key="token-usage" onPress={() => toggle($)}>
        Token usage pane
      </Button>
    )
  })
}
