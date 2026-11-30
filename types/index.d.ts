export type BudgetView =
  | { status: 'unknown' }
  | {
      status: 'ok'
      /** Disponible aujourd'hui : plafond − % de la semaine. */
      available: number
      /** Plafond de la semaine d'ici la fin de la période en cours. */
      cap: number
      week: number
      /** Moins de 20 % d'une part de jour dispo, ou plafond atteint : bande en rouge. */
      isLow?: boolean
      resetLabel: string
      hoursLeft: number
      isOff: boolean
      /** Absent dans un état écrit par une version antérieure. */
      isWeekend?: boolean
    }

declare module 'claude-code' {
  interface PluginState {
    'budget-quotidien': { view: BudgetView }
  }
}
