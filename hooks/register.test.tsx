import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'token-usage',
  component: 'Pane',
  requestId: 'token-usage',
  props: {
    title: 'Token usage',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const COUNTED = {
  at: Date.parse('2026-12-03T00:14:00Z'),
  ms: 100,
  bytes: 0,
  self: 'local_self',
  sessions: [
    { key: 'a', local: 'local_a', title: 'Refactor auth', isDesktop: true, isArchived: false, isWorking: true, hourW: 9e6, dayW: 19.9e6, hourRaw: 0, dayRaw: 0, ctx: 8e5, ctxPct: 80, model: 'claude-opus-5-5', lastAt: 0 },
    { key: 'b', local: 'local_b', title: 'Release notes', isDesktop: true, isArchived: false, isWorking: false, hourW: 0, dayW: 21.3e6, hourRaw: 0, dayRaw: 0, ctx: 1.4e5, ctxPct: 14, model: 'claude-opus-5-5', lastAt: 0 },
    { key: 'c', local: 'local_c', title: 'Docs site', isDesktop: true, isArchived: false, isWorking: false, hourW: 3e6, dayW: 19e6, hourRaw: 0, dayRaw: 0, ctx: 9.6e5, ctxPct: 96, model: 'claude-opus-5-5', lastAt: 0 },
  ],
}

const plan = (fiveHour: number, weekly: number, fiveHourReset: string, weeklyReset: string) => ({
  plan: {
    status: 'ok',
    windows: [
      { label: '5-hour limit', percentUsed: fiveHour, resetsAt: fiveHourReset },
      { label: 'Weekly · all models', percentUsed: weekly, resetsAt: weeklyReset },
    ],
  },
})

const PLAN = plan(10, 4, '2026-12-03T04:30:00Z', '2026-12-07T18:00:00Z')

// The engine beneath the mod: the counter's output, the app's answers, an open pane.
const engine = (on: any, planAnswer: unknown, sent: unknown[] = [], opened: string[] = []) => {
  on('command.register', () => ({ value: { command: 'token-usage' } }))
  on('ui.open', (_: unknown, e: any) => (opened.push(e.id), { value: { isPlaced: true } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: JSON.stringify(COUNTED), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('mcp.call', (_: unknown, e: any) => {
    if (e.tool === 'send_message') sent.push(e.args)
    return { value: { content: [{ type: 'text', text: JSON.stringify(planAnswer) }], isError: false } }
  })
}

const start = async ($: any) => {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return $.command.run({ command: 'token-usage', args: '', origin: 'user' })
}

test('the pane draws the limits and the sessions', async ($, on) => {
  engine(on, PLAN)
  const ran = await start($)
  expect((ran as any).text).toBe('Token usage pane opened.')

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'All' })
    expect((await ui.find({ type: 'Text', text: /^80 %$/ }))?.text).toBe('80 %')
    expect((await ui.find({ type: 'Text', text: /^5-hour$/ }))?.text).toBe('5-hour')
    expect((await ui.find({ type: 'Text', text: /Release notes/ }))?.text).toBe('Release notes')
    expect((await ui.find({ type: 'Text', text: /^9\.0M$/ }))?.text).toBe('9.0M')
    expect((await ui.find({ type: 'Text', text: /^by slibbinas/ }))?.text).toBe('by slibbinas ·')
    // The legend is folded until "Legend ▸" is pressed.
    expect(await ui.find({ type: 'Text', text: /costs your plan the most/ })).toBeUndefined()
    await ui.press({ key: 'Legend ▸' })
    expect((await ui.find({ type: 'Text', text: /costs your plan the most/ }))?.text).toContain('weighted by API price')
    await ui.press({ key: 'Legend ▾' })
    await ui.unmount()
  }
})

test('"compact" sends /compact only to an idle session with a full context', async ($, on) => {
  const sent: unknown[] = []
  engine(on, PLAN, sent)
  on('tool.call', (_: unknown, e: any) => ({ result: { questions: e.questions, answers: { [e.questions[0].question]: 'Compact' } } }) as any)
  await start($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'All' })
  expect(await ui.find({ type: 'Button', key: 'compact-a' } as any)).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'compact-b' } as any)).toBeUndefined()
  await ui.press({ key: 'compact-c' })
  expect(sent).toEqual([{ session_id: 'local_c', message: '/compact' }])
  await ui.unmount()
})

test('the right-click row opens the pane', async ($, on) => {
  const opened: string[] = []
  engine(on, PLAN, [], opened)

  const ui = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', component: 'ContextMenu', props: {} } as any)
  expect((await ui.find({ type: 'Button', key: 'token-usage' } as any))?.text).toBe('Token usage pane')
  await ui.press({ key: 'token-usage' })
  expect(opened).toEqual(['token-usage'])
  await ui.unmount()
})

test('forecast: 80 % in 3 h with the reset in 2 h runs out in 45 min', async ($, on) => {
  const now = Date.now()
  engine(on, plan(80, 10, new Date(now + 2 * 3600 * 1000).toISOString(), new Date(now + 5 * 24 * 3600 * 1000).toISOString()))
  await start($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /runs out/ }))?.text).toContain('at this pace it runs out in 45 min (~')
  expect((await ui.find({ type: 'Text', text: /lasts/ }))?.text).toBe('at this pace it lasts until the reset')
  await ui.unmount()
})

test('filter: "Working" by default, "All" lists every session', async ($, on) => {
  engine(on, PLAN)
  await start($)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Refactor auth/ }))?.text).toBe('Refactor auth')
  expect(await ui.find({ type: 'Text', text: /Release notes/ })).toBeUndefined()
  await ui.press({ key: 'All' })
  expect((await ui.find({ type: 'Text', text: /Release notes/ }))?.text).toBe('Release notes')
  await ui.unmount()
})
