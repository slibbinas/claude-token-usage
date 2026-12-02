export type Sort = 'hour' | 'day'
export type Filter = 'working' | 'all'

export type Session = {
  key: string
  local: string
  title: string
  isDesktop: boolean
  isArchived: boolean
  isWorking: boolean
  hourW: number
  dayW: number
  hourRaw: number
  dayRaw: number
  ctx: number
  ctxPct: number
  model: string
  lastAt: number
}

export type Limit = { label: string; percentUsed: number; resetsAt?: string }

export type Snapshot = {
  at: number
  ms: number
  sessions: Session[]
  limits: Limit[]
  selfLocal: string
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'token-usage': {
      snapshot: Shaped<Snapshot | null>
      sortBy: Sort
      filterBy: Shaped<Filter>
      showLegend: boolean
    }
  }
}
