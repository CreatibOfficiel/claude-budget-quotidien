// Logique pure du budget quotidien : aucune dépendance à `$`, testable seule.

export const HOUR = 3_600_000
export const DAY = 24 * HOUR
/** Écart toléré sur `resetsAt` avant de conclure à une nouvelle semaine. */
const RESET_JITTER = HOUR
/** Baisse de percentUsed tolérée (arrondi à 0,1) avant de conclure à une nouvelle semaine. */
const DROP_TOLERANCE = 0.5

/** Ce que le mod garde dans `$.store`, partagé entre le CLI et Desktop. */
export type Stored = {
  v: 1
  /** Reset hebdomadaire retenu (ms epoch). */
  resetMs: number
  /** Début de la période de 24 h en cours (ms epoch). */
  periodStart: number
  /** percentUsed hebdomadaire au début de la période. */
  baseline: number
  /** Points ajoutés au budget du jour par /budget +N. */
  bonus: number
  /** Points pris dans la cagnotte (réserve) lors des périodes précédentes de la semaine. */
  potUsedBefore?: number
  /** Seuils de toast déjà annoncés pour cette période (80, 100). */
  toasted: number[]
  /** Dernier percentUsed connu, et quand. */
  lastPercent: number
  lastSeen: number
}

/** Réglages persistants, indépendants de la période. */
export type Settings = { isOff: boolean }

export type Computed = {
  stored: Stored
  used: number
  budget: number
  week: number
  remaining: number
  /** Ce que la cagnotte peut encore donner aujourd'hui via /budget +N. */
  potAvailable: number
  isLastPeriod: boolean
  isOver: boolean
  isNewWeek: boolean
  isNewPeriod: boolean
  /** Le reset de la semaine a été déplacé (sans nouvelle semaine) : budget recalculé sur la nouvelle date. */
  isMoved: boolean
  /** Ancienne date de reset, quand `isMoved`. */
  movedFrom?: number
  /** Le week-end est hors budget cette semaine (reset le dimanche soir). */
  skipsWeekend: boolean
  /** La période en cours est un jour de week-end, hors budget. */
  isWeekend: boolean
  /** Périodes comptées dans le budget, celle en cours incluse (jours ouvrés si `skipsWeekend`). */
  workRemaining: number
}

// ---------- Heure de Paris (sans Intl : règle UE de l'heure d'été) ----------

/** Dernier dimanche du mois `month` (0-11) de `year`, à 01:00 UTC. */
function lastSundayAt1Utc(year: number, month: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0))
  const back = lastDay.getUTCDay() // 0 = dimanche
  return Date.UTC(year, month, lastDay.getUTCDate() - back, 1)
}

/** Décalage de Paris par rapport à UTC, en minutes, à l'instant `ms`. */
export function parisOffsetMinutes(ms: number): number {
  const year = new Date(ms).getUTCFullYear()
  const start = lastSundayAt1Utc(year, 2) // mars
  const end = lastSundayAt1Utc(year, 9) // octobre
  return ms >= start && ms < end ? 120 : 60
}

/** Date et heure murales de Paris à l'instant `ms`. */
export function parisParts(ms: number): { weekday: number; hour: number; minute: number } {
  const d = new Date(ms + parisOffsetMinutes(ms) * 60_000)
  return { weekday: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes() }
}

/** Prochain mardi 21:00 (Europe/Paris) strictement après `now`. */
export function nextTuesday21Paris(now: number): number {
  const local = new Date(now + parisOffsetMinutes(now) * 60_000)
  for (let add = 0; add <= 7; add++) {
    const y = local.getUTCFullYear()
    const m = local.getUTCMonth()
    const day = local.getUTCDate() + add
    const wall = Date.UTC(y, m, day, 21, 0, 0)
    if (new Date(wall).getUTCDay() !== 2) continue
    // Heure murale -> UTC : on corrige avec le décalage en vigueur à ce moment-là.
    const guess = wall - 60 * 60_000
    const utc = wall - parisOffsetMinutes(guess) * 60_000
    if (utc > now) return utc
  }
  return now + 7 * DAY // inatteignable en pratique
}

/**
 * La borne de période `k` jours avant le reset, à la même heure murale de
 * Paris que le reset (21:00), même si l'heure d'été change dans la semaine.
 */
export function boundary(resetMs: number, k: number): number {
  const raw = resetMs - k * DAY
  return raw + (parisOffsetMinutes(resetMs) - parisOffsetMinutes(raw)) * 60_000
}

/** Début de la période en cours et nombre de périodes restantes (elle incluse). */
export function periodOf(now: number, resetMs: number): { start: number; remaining: number } {
  for (let k = 1; k <= 8; k++) {
    const start = boundary(resetMs, k)
    if (start <= now) return { start, remaining: k }
  }
  // Reset à plus de 8 jours : improbable ; on traite comme une semaine pleine.
  return { start: now, remaining: 7 }
}

// ---------- Week-end ----------

/** Reset le dimanche soir (dimanche à partir de midi, ou lundi avant 6h), heure de Paris. */
export function isSundayEveningReset(resetMs: number): boolean {
  const p = parisParts(resetMs)
  return (p.weekday === 0 && p.hour >= 12) || (p.weekday === 1 && p.hour < 6)
}

/** Une période de 24 h est un jour de week-end si son milieu tombe un samedi ou un dimanche à Paris. */
export function isWeekendPeriod(start: number): boolean {
  const day = parisParts(start + 12 * HOUR).weekday
  return day === 0 || day === 6
}

/** Périodes hors week-end parmi les `remaining` dernières avant le reset (celle en cours incluse). */
export function workPeriodsLeft(resetMs: number, remaining: number): number {
  let n = 0
  for (let k = 1; k <= remaining; k++) if (!isWeekendPeriod(boundary(resetMs, k))) n++
  return n
}

// ---------- Calcul du budget ----------

export function clampReserve(reserve: unknown): number {
  const n = typeof reserve === 'number' && Number.isFinite(reserve) ? reserve : 0
  return Math.min(50, Math.max(0, n))
}

/** Lit la fenêtre de 7 jours parmi les rateLimits, ou `undefined`. */
export function sevenDay(
  rateLimits: readonly { kind: string; percentUsed: number; resetsAt?: string }[] | undefined,
): { percentUsed: number; resetsAt?: string } | undefined {
  const w = rateLimits?.find(r => r.kind === 'seven_day')
  if (!w || typeof w.percentUsed !== 'number' || !Number.isFinite(w.percentUsed)) return undefined
  return w
}

/** Avance `ms` de semaine en semaine (même heure murale de Paris) jusqu'à dépasser `now`. */
export function rollForward(ms: number, now: number): number {
  let next = ms
  for (let i = 0; i < 520 && next <= now; i++) next = boundary(next, -7)
  return next > now ? next : nextTuesday21Paris(now)
}

/**
 * Le reset hebdomadaire : `resetsAt` de Claude quand il est là ; sinon le dernier
 * reset connu, reporté à la semaine suivante s'il est passé (le mod garde ainsi le
 * jour appris, même s'il a changé) ; à défaut, le prochain mardi 21h de Paris.
 */
export function parseReset(resetsAt: string | undefined, now: number, knownResetMs?: number): number {
  if (resetsAt) {
    const ms = Date.parse(resetsAt)
    if (Number.isFinite(ms) && ms > now) return ms
  }
  if (typeof knownResetMs === 'number' && Number.isFinite(knownResetMs)) return rollForward(knownResetMs, now)
  return nextTuesday21Paris(now)
}

export function isStored(x: unknown): x is Stored {
  if (typeof x !== 'object' || x === null) return false
  const s = x as Record<string, unknown>
  return (
    s.v === 1 &&
    typeof s.resetMs === 'number' &&
    typeof s.periodStart === 'number' &&
    typeof s.baseline === 'number' &&
    typeof s.bonus === 'number' &&
    Array.isArray(s.toasted)
  )
}

/**
 * Recalcule l'état à partir du percentUsed hebdomadaire courant.
 * Nouvelle semaine : l'ancien reset est passé, ou percentUsed a baissé sous la baseline.
 * Reset déplacé : resetsAt a changé sans nouvelle semaine. On garde la baseline, le
 * dépannage et la cagnotte, et on recalcule les périodes sur la nouvelle date.
 * Nouvelle période : on a franchi une borne de l'heure du reset depuis la dernière fois.
 */
export function compute(input: {
  now: number
  percent: number
  resetMs: number
  previous: Stored | undefined
  reserve: number
  /** Week-end hors budget quand le reset tombe le dimanche soir (vrai par défaut). */
  skipWeekend?: boolean
}): Computed {
  const { now, percent, resetMs, reserve } = input
  const prev = input.previous
  const { start, remaining } = periodOf(now, resetMs)

  const hasDropped = prev !== undefined && percent < prev.baseline - DROP_TOLERANCE
  const hasPassed = prev !== undefined && now >= prev.resetMs
  const isNewWeek = hasDropped || hasPassed
  const isMoved = prev !== undefined && !isNewWeek && Math.abs(prev.resetMs - resetMs) > RESET_JITTER
  const isNewPeriod = prev === undefined || isNewWeek || (!isMoved && prev.periodStart !== start)

  // Ce que les dépannages des jours précédents ont pris dans la cagnotte cette semaine.
  const potUsedBefore =
    prev === undefined || isNewWeek ? 0 : isNewPeriod ? (prev.potUsedBefore ?? 0) + prev.bonus : (prev.potUsedBefore ?? 0)

  const stored: Stored = isNewPeriod
    ? { v: 1, resetMs, periodStart: start, baseline: percent, bonus: 0, potUsedBefore, toasted: [], lastPercent: percent, lastSeen: now }
    : { ...prev, resetMs, periodStart: start, potUsedBefore, lastPercent: percent, lastSeen: now }

  // Reset le dimanche soir : le budget se répartit sur les jours ouvrés, le week-end
  // garde tout ce qui reste de la semaine (pas de plafond du jour).
  const skipsWeekend = input.skipWeekend !== false && isSundayEveningReset(resetMs)
  const isWeekend = skipsWeekend && isWeekendPeriod(start)
  const workRemaining = isWeekend ? 1 : skipsWeekend ? Math.max(1, workPeriodsLeft(resetMs, remaining)) : remaining

  // Le dernier jour compté, ce qui reste de la cagnotte est rendu : rien n'est perdu au reset.
  const isLastPeriod = workRemaining === 1
  const potHeld = isLastPeriod ? 0 : Math.max(0, reserve - potUsedBefore)
  const used = round1(Math.max(0, percent - stored.baseline))
  const base = Math.ceil(Math.max(0, 100 - stored.baseline - potHeld) / workRemaining)
  const budget = Math.max(0, base + stored.bonus)
  const potAvailable = isLastPeriod ? 0 : Math.max(0, potHeld - stored.bonus)

  return {
    stored,
    used,
    budget,
    week: round1(percent),
    remaining,
    potAvailable,
    isLastPeriod,
    isOver: used >= budget,
    isNewWeek,
    isNewPeriod,
    isMoved,
    movedFrom: isMoved ? prev?.resetMs : undefined,
    skipsWeekend,
    isWeekend,
    workRemaining,
  }
}

/** Seuils de toast franchis et pas encore annoncés pour cette période. */
export function dueToasts(c: Computed): number[] {
  const ratio = c.budget > 0 ? c.used / c.budget : 1
  return [80, 100].filter(t => ratio * 100 >= t && !c.stored.toasted.includes(t))
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10
}

const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi']

/** « mardi 21h » / « mardi 21h05 » dans l'heure de Paris. */
export function frenchWhen(ms: number): string {
  const p = parisParts(ms)
  const mm = p.minute === 0 ? '' : String(p.minute).padStart(2, '0')
  return `${JOURS[p.weekday]} ${p.hour}h${mm}`
}

/** « 21h » / « 21h05 » dans l'heure de Paris. */
export function frenchHour(ms: number): string {
  const p = parisParts(ms)
  return `${p.hour}h${p.minute === 0 ? '' : String(p.minute).padStart(2, '0')}`
}

export function fmt(n: number): string {
  return String(round1(n)).replace('.', ',')
}

/**
 * Sans mesure fraîche (début de session) : recalcule depuis la dernière mesure
 * enregistrée, si elle date de la période et de la semaine en cours. Dans une
 * même semaine percentUsed ne fait que monter, donc un « dépassé » reste vrai.
 */
export function fromStored(now: number, s: Stored | undefined, reserve: number, skipWeekend = true): Computed | undefined {
  if (!s || s.resetMs <= now) return undefined
  if (periodOf(now, s.resetMs).start !== s.periodStart) return undefined
  return compute({ now, percent: s.lastPercent, resetMs: s.resetMs, previous: s, reserve, skipWeekend })
}
