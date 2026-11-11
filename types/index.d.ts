export type BudgetView =
  | { status: 'unknown' }
  | {
      status: 'ok'
      used: number
      budget: number
      week: number
      resetLabel: string
      hoursLeft: number
      isOff: boolean
    }

declare module 'claude-code' {
  interface PluginState {
    'budget-quotidien': { view: BudgetView }
  }
}
