import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { BudgetView } from '../types'
import {
  HOUR,
  boundary,
  clampReserve,
  compute,
  dueToasts,
  fmt,
  fromStored,
  frenchHour,
  frenchWhen,
  isLow,
  isStored,
  parseReset,
  sevenDay,
} from './budget'
import type { Computed, Settings, Stored } from './budget'

const STATE_KEY = 'state'
const SETTINGS_KEY = 'settings'
const REFRESH_MS = 5 * 60_000

const view = atom({ plugin: 'budget-quotidien', key: 'view' } as const, { status: 'unknown' } as BudgetView)

type $ = EngineInterface

async function loadStored($: $): Promise<Stored | undefined> {
  const raw = await $.store.get(STATE_KEY)
  return isStored(raw) ? raw : undefined
}

async function loadSettings($: $): Promise<Settings> {
  const raw = (await $.store.get(SETTINGS_KEY)) as Partial<Settings> | undefined
  return { isOff: raw?.isOff === true }
}

function toView(c: Computed, now: number, settings: Settings): BudgetView {
  return {
    status: 'ok',
    available: c.available,
    cap: c.cap,
    week: c.week,
    isLow: isLow(c) || c.isOver,
    resetLabel: frenchWhen(c.stored.resetMs),
    hoursLeft: Math.max(0, Math.round((c.stored.resetMs - now) / HOUR)),
    isOff: settings.isOff,
    isWeekend: c.isWeekend,
  }
}

/** Prochaine borne de 21:00 : fin de la période en cours. */
function nextUnlock(c: Computed): number {
  return boundary(c.stored.resetMs, c.remaining - 1)
}

/**
 * Met à jour l'état depuis des rateLimits frais. Renvoie `undefined` quand la
 * fenêtre de 7 jours est inconnue : rien n'est bloqué dans ce cas.
 */
async function refresh(
  $: $,
  rateLimits: readonly SessionRateLimit[] | undefined,
  reserve: number,
  skipWeekend: boolean,
): Promise<Computed | undefined> {
  const w = sevenDay(rateLimits)
  if (!w) return undefined
  const now = await $.clock.now()
  const [previous, settings] = await Promise.all([loadStored($), loadSettings($)])
  const resetMs = parseReset(w.resetsAt, now, previous?.resetMs)
  const c = compute({ now, percent: w.percentUsed, resetMs, previous, reserve, skipWeekend })

  const toasts = dueToasts(c)
  if (toasts.length > 0) c.stored.toasted = [...c.stored.toasted, ...toasts]
  await $.store.set(STATE_KEY, c.stored)
  await update($, view, () => toView(c, now, settings))

  if (c.isMoved && c.movedFrom !== undefined) {
    const weekend = c.skipsWeekend ? ', week-end hors budget' : ''
    $.ui.toast(
      `Reset hebdo déplacé : ${frenchWhen(c.movedFrom)} → ${frenchWhen(c.stored.resetMs)}. Plafond recalculé : ${fmt(c.cap)} % d’ici ${frenchWhen(nextUnlock(c))}${weekend}.`,
      { timeoutMs: 8_000 },
    )
  }

  const top = c.isWeekend ? 0 : Math.max(0, ...toasts)
  if (top === 100) {
    $.ui.toast(`Plafond du jour atteint : semaine ${fmt(c.week)} % / ${fmt(c.cap)} %. Déblocage ${frenchWhen(nextUnlock(c))}.`)
  } else if (top === 80) {
    $.ui.toast(`Plus que ${fmt(c.available)} % dispo aujourd’hui (semaine ${fmt(c.week)} % / plafond ${fmt(c.cap)} %).`)
  }
  return c
}

async function refreshFromUsage($: $, reserve: number, skipWeekend: boolean): Promise<Computed | undefined> {
  const usage = await $.session.usage()
  return refresh($, usage.rateLimits, reserve, skipWeekend)
}

// ---------- /codex : déléguer une tâche à Codex, sans token Claude ----------

const CODEX_LAST_KEY = 'codex:last'
/** Une session lancée par Desktop n'a pas toujours Homebrew dans son PATH. */
const CODEX_CANDIDATES = ['codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex']
/** « Full auto » de Codex : écriture limitée au dossier du projet, approbations validées automatiquement. */
const CODEX_FLAGS = ['exec', '-s', 'workspace-write', '--approve-for-me', '--skip-git-repo-check']
const CODEX_MAX_KEEP = 200_000
const CODEX_MAX_SHOW = 12_000

/** La tâche Codex en cours (une à la fois). Un rechargement du mod l'arrête, et vide ceci. */
const codexJob: { current?: { task: string; stop: () => void } } = {}

function keepTail(text: string, max: number): string {
  return text.length > max ? text.slice(text.length - max) : text
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} caractères de plus : voir /codex last)` : text
}

/**
 * Lance `codex exec` en arrière-plan et rend la main tout de suite ; à la fin,
 * un toast prévient et le résultat est ajouté à la conversation comme note
 * (une ligne `system`, que le modèle ne lit jamais : zéro token Claude).
 */
async function runCodex($: $, task: string): Promise<void> {
  const startedAt = await $.clock.now()
  let out = ''
  let err = ''
  let code: number | null = null
  let signal: string | null = null
  let isStopped = false
  let hasStarted = false

  for (const bin of CODEX_CANDIDATES) {
    const child = $.process.spawn({ argv: [bin, ...CODEX_FLAGS, task] })
    codexJob.current = {
      task,
      stop: () => {
        isStopped = true
        void child.return(undefined as never)
      },
    }
    try {
      for await (const piece of child) {
        hasStarted = true
        if (piece.stream === 'stdout') out = keepTail(out + piece.text, CODEX_MAX_KEEP)
        else err = keepTail(err + piece.text, CODEX_MAX_KEEP)
      }
      ;({ code, signal } = await child.result)
      hasStarted = true
      break
    } catch (error) {
      // Introuvable à cet endroit : on essaie le suivant ; sinon c'est une vraie erreur.
      if (hasStarted || isStopped) {
        err += `\n${error instanceof Error ? error.message : String(error)}`
        break
      }
      err = `Codex introuvable (essayé : ${CODEX_CANDIDATES.join(', ')}).`
    }
  }
  codexJob.current = undefined

  const seconds = Math.round(((await $.clock.now()) - startedAt) / 1000)
  const isOk = hasStarted && code === 0 && !isStopped
  const status = isStopped ? 'arrêté' : isOk ? 'terminé' : `échec (code ${code ?? signal ?? '?'})`
  const body = out.trim() || keepTail(err.trim(), 4_000) || '(aucune sortie)'
  const text = `Codex — ${status} en ${seconds} s\nTâche : ${task}\n\n${body}`

  await $.store.set(CODEX_LAST_KEY, { task, text, at: startedAt })
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: cut(text, CODEX_MAX_SHOW) }] } }).catch(() => undefined)
  $.ui.toast(
    isOk ? `Codex a fini (${seconds} s) : résultat dans la conversation, ou /codex last.` : `Codex : ${status}. Détail : /codex last.`,
    { timeoutMs: 8_000 },
  )
}

/** Le texte de /budget help : les commandes, le fonctionnement et les réglages en cours. */
function helpText(reserve: number, canAbort: boolean, isOff: boolean, skipWeekend: boolean): string {
  return [
    'budget-quotidien : aide',
    '',
    'Commandes',
    '  /budget              Détail : plafond du jour, disponible, jour compté, réserve',
    '  /budget help         Cette aide',
    '  /budget +N           Monte le plafond du jour de N points, pris d’abord dans la réserve,',
    '                       le surplus emprunté sur les jours suivants',
    '  /budget off | on     Désactive / réactive le blocage (l’affichage reste)',
    '  /codex <tâche>       Confie la tâche à Codex en arrière-plan, sans token Claude',
    '                       (écriture limitée au projet, approbations automatiques)',
    '  /codex last          Réaffiche le dernier résultat Codex',
    '  /codex stop          Arrête la tâche Codex en cours',
    '',
    'Fonctionnement',
    '  · Rythme linéaire : chaque jour compté ajoute (100 − réserve) / jours comptés au plafond.',
    '    Fin du 3e jour sur 5 : 60 % de la semaine au plus. Ce qui n’est pas utilisé un jour',
    '    reste disponible les jours suivants.',
    '  · Le calcul ne dépend que du % de la semaine et de la date : plusieurs PC sur le même',
    '    compte voient le même plafond et le même disponible. /budget +N reste propre au PC.',
    '  · Les jours commencent à l’heure du reset (resetsAt de Claude ; sinon le dernier reset',
    '    connu reporté d’une semaine ; à défaut mardi 21h00 heure de Paris).',
    '  · Reset déplacé (resetsAt change sans nouvelle semaine) : le mod le suit tout seul.',
    '  · Reset le dimanche soir : seuls les 5 jours ouvrés comptent ; samedi et dimanche,',
    '    tout ce qui reste est disponible.',
    '  · Le dernier jour compté, plus de plafond : la réserve est rendue.',
    '  · Plafond atteint : les prompts sont refusés, les commandes /… passent toujours.',
    '    Toasts quand il reste moins de 20 % d’une part de jour et au plafond.',
    '  · Usage inconnu (pas d’abonnement, pas encore de mesure) : rien n’est bloqué,',
    '    sauf si la dernière mesure enregistrée de la période dit que le plafond est atteint.',
    '',
    'Réglages en cours (/config, ou pluginConfigs dans ~/.claude/settings.json)',
    `  réserve : ${fmt(reserve)} % · interruption des tours : ${canAbort ? 'activée' : 'désactivée'} · blocage : ${isOff ? 'désactivé' : 'actif'}`,
    `  week-end hors budget (reset le dimanche soir) : ${skipWeekend ? 'oui' : 'non'}`,
  ].join('\n')
}

export const register: Register = (on, options) => {
  const reserve = clampReserve(options.reserve)
  const canAbort = options.interrompre_tour === true
  const skipWeekend = options.exclure_weekend !== false
  // Variables de module : perdues à un rechargement, ce qui est sans conséquence ici.
  let runningTurn: string | undefined
  let abortedTurn: string | undefined

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    try {
      await $.command.register({
        name: 'budget',
        description: 'Budget quotidien : détail, +N pour dépanner, on/off pour le blocage, help pour l’aide',
        argumentHint: '[help | +N | on | off]',
        immediate: true,
      })
      await $.command.register({
        name: 'codex',
        description: 'Délègue une tâche à Codex en arrière-plan (full auto, zéro token Claude) ; stop, last',
        argumentHint: '<tâche> | stop | last',
        immediate: true,
      })
      // Les bornes de 21:00 passent même sans activité : on recalcule régulièrement.
      $.clock.every(REFRESH_MS, () => {
        refreshFromUsage($, reserve, skipWeekend).catch(() => undefined)
      })
      if (!(await refreshFromUsage($, reserve, skipWeekend))) {
        // Pas encore de rateLimits : la bande montre la dernière mesure de la période, s'il y en a une.
        const now = await $.clock.now()
        const last = fromStored(now, await loadStored($), reserve, skipWeekend)
        if (last) await update($, view, () => toView(last, now, { isOff: false }))
      }
    } catch {
      // Jamais bloquant : la bande reste sur « usage inconnu ».
    }
    return result
  })

  on('session.measure', async ($, e, next) => {
    try {
      const c = await refresh($, e.rateLimits, reserve, skipWeekend)
      if (canAbort && c?.isOver && !c.isWeekend && runningTurn && runningTurn !== abortedTurn) {
        const settings = await loadSettings($)
        if (!settings.isOff) {
          abortedTurn = runningTurn
          await $.turn.abort({ turnId: runningTurn })
          $.ui.toast(`Tour interrompu : plafond du jour atteint (semaine ${fmt(c.week)} % / ${fmt(c.cap)} %).`)
        }
      }
    } catch {
      // Observation seulement : une erreur ici ne change rien à la session.
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) runningTurn = e.turnId
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.turnId === runningTurn) runningTurn = undefined
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // Les commandes ne sont jamais bloquées, pour que /budget reste utilisable.
    if (e.command !== undefined || e.text.trimStart().startsWith('/')) return next(e)
    let reason: string | undefined
    try {
      const [fresh, settings] = await Promise.all([refreshFromUsage($, reserve, skipWeekend), loadSettings($)])
      const now = await $.clock.now()
      // Début de session sans rateLimits : on juge d'après la dernière mesure de la période.
      const c = fresh ?? fromStored(now, await loadStored($), reserve, skipWeekend)
      if (c && c.isOver && !c.isWeekend && !settings.isOff) {
        const unlock = nextUnlock(c)
        const hours = Math.max(1, Math.round((unlock - now) / HOUR))
        const pot = c.potAvailable > 0 ? ` (réserve dispo : ${fmt(c.potAvailable)} %)` : ''
        reason =
          `Plafond du jour atteint : semaine à ${fmt(c.week)} % pour ${fmt(c.cap)} % autorisés d’ici ${frenchWhen(unlock)}` +
          `${fresh ? '' : ' (dernière mesure connue)'}. La prochaine période débloque ${fmt(c.dailyShare)} % de plus ${frenchWhen(unlock)} ` +
          `(dans ~${hours} h, à ${frenchHour(unlock)}). /budget +N pour dépanner${pot}, /budget off pour lever le blocage, ` +
          `ou /codex <tâche> pour la confier à Codex.`
      }
    } catch {
      reason = undefined // en cas d'erreur, le prompt passe
    }
    return reason ? { drop: reason } : next(e)
  }).catch(($, e, next) => next(e)) // plantage ou délai dépassé : le prompt passe

  on('command.run', { command: 'budget' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    try {
      if (arg === 'help' || arg === 'aide' || arg === '?') {
        return { text: helpText(reserve, canAbort, (await loadSettings($)).isOff, skipWeekend) }
      }

      if (arg === 'off' || arg === 'on') {
        const isOff = arg === 'off'
        await $.store.set(SETTINGS_KEY, { isOff } satisfies Settings)
        await refreshFromUsage($, reserve, skipWeekend)
        await update($, view, v => (v.status === 'ok' ? { ...v, isOff } : v))
        return { text: isOff ? 'Blocage désactivé (l’affichage reste actif).' : 'Blocage réactivé.' }
      }

      const plus = /^\+\s*(\d+(?:[.,]\d+)?)$/.exec(arg)
      if (plus?.[1]) {
        const add = Number(plus[1].replace(',', '.'))
        const c = await refreshFromUsage($, reserve, skipWeekend)
        if (!c) return { text: 'Usage inconnu pour l’instant (pas encore de réponse du serveur) : réessaie après un premier échange.' }
        const fromPot = Math.min(add, c.potAvailable)
        const borrowed = add - fromPot
        const stored = { ...c.stored, bonus: c.stored.bonus + add }
        // Ce qui est emprunté au-delà de la cagnotte n'est pas rendu les jours suivants.
        // Le dépannage peut faire repasser sous les seuils : on autorise de nouveaux toasts.
        stored.toasted = []
        await $.store.set(STATE_KEY, stored)
        const after = await refreshFromUsage($, reserve, skipWeekend)
        const parts = [
          fromPot > 0 ? `${fmt(fromPot)} pris dans la réserve (reste ${fmt(c.potAvailable - fromPot)} %)` : '',
          borrowed > 0 ? `${fmt(borrowed)} emprunté(s) sur les jours suivants` : '',
        ].filter(Boolean)
        return {
          text: `+${fmt(add)} point(s) : plafond du jour ${fmt(after ? after.cap : c.cap + add)} %, ${fmt(after ? after.available : c.available + add)} % dispo aujourd’hui. ${parts.join(', ')}.`,
        }
      }

      if (arg !== '') return { text: 'Usage : /budget, /budget help, /budget +5, /budget off, /budget on' }

      const c = await refreshFromUsage($, reserve, skipWeekend)
      const settings = await loadSettings($)
      if (!c) {
        const s = await loadStored($)
        const last = s ? `\nDernière mesure connue : semaine ${fmt(s.lastPercent)} %.` : ''
        return { text: `Budget quotidien : usage inconnu (pas encore de rateLimits dans cette session).${last}` }
      }
      const dayLine = c.isWeekend
        ? '  Week-end : hors budget, tout ce qui reste de la semaine est disponible'
        : `  ${c.skipsWeekend ? 'Jour ouvré' : 'Jour'} ${c.dayIndex} sur ${c.dayCount}${c.skipsWeekend ? ' · week-end hors budget' : ''}` +
          `${c.isLastPeriod ? ' · dernier jour compté, plus de plafond' : ` · ${fmt(c.dailyShare)} % par jour`}`
      const lines = [
        'Budget quotidien',
        `  Période en cours : depuis ${frenchWhen(c.stored.periodStart)}, jusqu’à ${frenchWhen(nextUnlock(c))}`,
        `  Semaine : ${fmt(c.week)} % · reset ${frenchWhen(c.stored.resetMs)}`,
        `  Plafond d’ici ${frenchWhen(nextUnlock(c))} : ${fmt(c.cap)} %${c.stored.bonus ? ` (dont +${fmt(c.stored.bonus)} de dépannage)` : ''}`,
        `  Disponible aujourd’hui : ${fmt(c.available)} %`,
        dayLine,
        c.isLastPeriod
          ? `  Réserve : ${fmt(reserve)} % (rendue : plus de plafond)`
          : `  Réserve : ${fmt(reserve)} % (reste ${fmt(c.potAvailable)} % cette semaine)`,
        `  Blocage : ${settings.isOff ? 'désactivé' : 'actif'}${canAbort ? ' · interruption des tours activée' : ''}`,
      ]
      return { text: lines.join('\n') }
    } catch (err) {
      return { text: `budget-quotidien : erreur (${err instanceof Error ? err.message : String(err)}).` }
    }
  })

  on('command.run', { command: 'codex' }, async ($, e) => {
    const task = e.args.trim()
    try {
      if (task === '' || task === 'help') {
        const running = codexJob.current ? `\nEn cours : « ${codexJob.current.task} »` : ''
        return { text: `Usage : /codex <tâche>, /codex stop, /codex last${running}` }
      }
      if (task === 'stop') {
        if (!codexJob.current) return { text: 'Aucune tâche Codex en cours.' }
        codexJob.current.stop()
        return { text: 'Arrêt de Codex demandé.' }
      }
      if (task === 'last') {
        const last = (await $.store.get(CODEX_LAST_KEY)) as { text?: string } | undefined
        return { text: last?.text ?? 'Aucun résultat Codex pour l’instant.' }
      }
      if (codexJob.current) {
        return { text: `Codex tourne déjà sur « ${codexJob.current.task} ». /codex stop pour l’arrêter.` }
      }
      // Pas d'attente : la commande rend la main, Codex tourne en arrière-plan.
      void runCodex($, task).catch(() => {
        codexJob.current = undefined
        $.ui.toast('Codex : erreur inattendue du mod.')
      })
      return {
        text: `Codex lancé en arrière-plan (workspace-write, approbations automatiques) : « ${task} ». Un toast te prévient à la fin.`,
      }
    } catch (err) {
      return { text: `budget-quotidien : erreur /codex (${err instanceof Error ? err.message : String(err)}).` }
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const v = await read($, view)
    const { Box, Text } = $.ui.resolve(e)
    if (v.status !== 'ok' || typeof v.cap !== 'number') {
      return (
        <Box>
          <Text dimColor>Budget : usage inconnu (en attente d’une mesure)</Text>
        </Box>
      )
    }
    const off = v.isOff ? ' · blocage off' : ''
    if (v.isWeekend) {
      return (
        <Box>
          <Text dimColor>
            Week-end (hors budget) · Semaine {fmt(v.week)} % · reset {v.resetLabel} (dans {v.hoursLeft} h)
          </Text>
        </Box>
      )
    }
    const isHot = v.isLow === true
    return (
      <Box>
        <Text color={isHot ? 'error' : undefined} dimColor={!isHot}>
          {`Dispo aujourd'hui ${fmt(v.available)} % · Semaine ${fmt(v.week)} % / plafond ${fmt(v.cap)} % · reset ${v.resetLabel} (dans ${v.hoursLeft} h)${off}`}
        </Text>
      </Box>
    )
  })
}
