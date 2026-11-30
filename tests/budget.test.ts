import { describe, expect, mock, test } from 'claude-code/testing'
import type { On, SessionRateLimit } from 'claude-code'

// Mercredi 11 nov. 2026, 22:00 à Paris (21:00 UTC, heure d'hiver).
const WED_22H_PARIS = Date.UTC(2026, 10, 11, 21, 0)
// Reset : mardi 17 nov. 2026, 21:00 à Paris = 20:00 UTC.
const RESET = '2026-11-17T20:00:00.000Z'
const NEXT_RESET = '2026-11-24T20:00:00.000Z'
const DAY = 24 * 3_600_000

const BAND = {
  plugin: 'budget-quotidien',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

type World = {
  limits: SessionRateLimit[]
  toasts: string[]
  aborted: string[]
}

/** Le monde sous le mod : usage, store, horloge, commandes, toasts. */
function world(on: On, limits: SessionRateLimit[], store: Record<string, unknown> = {}, now = WED_22H_PARIS) {
  const w: World = { limits, toasts: [], aborted: [] }
  const clock = mock.clock(on, { now })
  mock.store(on, store)
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200_000 }, rateLimits: w.limits },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('command.register', () => ({ value: { command: 'budget' } }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.abort', (_, e) => {
    w.aborted.push(e.turnId)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  return { w, clock }
}

const week = (percentUsed: number, resetsAt: string | undefined = RESET): SessionRateLimit[] => [
  { kind: 'five_hour', percentUsed: 3, resetsAt: '2026-11-11T23:00:00.000Z' },
  resetsAt === undefined ? { kind: 'seven_day', percentUsed } : { kind: 'seven_day', percentUsed, resetsAt },
]

async function start($: any) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
}

async function measure($: any, w: World) {
  await $.session.measure({ context: { window: 200_000 }, rateLimits: w.limits, changed: ['rateLimits'] })
}

async function submit($: any, text: string) {
  return $.prompt.submit({ text, wait: false })
}

async function codexCmd($: any, args: string) {
  return $.command.run({ command: 'codex', args })
}

async function budgetCmd($: any, args = '') {
  return $.command.run({ command: 'budget', args })
}

describe('budget-quotidien', () => {
  // Reset mardi 21h : 7 jours comptés, 100 / 7 = 14,3 % par jour. Mercredi soir = jour 2.

  test('jour normal : plafond cumulé au rythme linéaire', async ($, on) => {
    const { w } = world(on, week(10))
    await start($)
    w.limits = week(15)
    await measure($, w)

    const r = await submit($, 'bonjour')
    expect(r.drop).toBeUndefined()
    expect(r.text).toBe('bonjour')

    const detail = await budgetCmd($)
    expect(detail.text).toContain('Plafond d’ici jeudi 21h : 28,6 %') // 2 × 100 / 7
    expect(detail.text).toContain('Disponible aujourd’hui : 13,6 %')
    expect(detail.text).toContain('Jour 2 sur 7 · 14,3 % par jour')
    expect(detail.text).toContain('Réserve : 0 %')

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      const band = await ui.find({ type: 'Text', text: /Dispo aujourd'hui/ })
      expect(band?.text).toBe("Dispo aujourd'hui 13,6 % · Semaine 15 % / plafond 28,6 % · reset mardi 21h (dans 143 h)")
      await ui.unmount()
    }
  })

  test('deux PC sur le même compte : la consommation de l’autre PC est comptée', async ($, on) => {
    // Le PC pro n'a jamais rien vu cette semaine ; le perso a déjà consommé 25 % de la semaine.
    const { w } = world(on, week(25), {}, Date.UTC(2026, 10, 12, 9, 0)) // jeudi 12 nov., 10:00 Paris
    await start($)
    await measure($, w)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('Plafond d’ici jeudi 21h : 28,6 %')
    expect(detail.text).toContain('Disponible aujourd’hui : 3,6 %')
    w.limits = week(29)
    await measure($, w)
    expect((await submit($, 'x')).drop).toBeDefined()
  })

  test('réserve configurable', { options: { reserve: 7 } }, async ($, on) => {
    world(on, week(10))
    await start($)
    expect((await budgetCmd($)).text).toContain('Plafond d’ici jeudi 21h : 26,6 %') // 2 × 93 / 7
  })

  test('dépassement : prompt refusé avec plafond et heure de déblocage ; toasts bientôt puis atteint', async ($, on) => {
    const { w } = world(on, week(10))
    await start($)

    w.limits = week(26)
    await measure($, w)
    expect(w.toasts).toEqual(['Plus que 2,6 % dispo aujourd’hui (semaine 26 % / plafond 28,6 %).'])

    w.limits = week(29)
    await measure($, w)
    expect(w.toasts[1]).toBe('Plafond du jour atteint : semaine 29 % / 28,6 %. Déblocage jeudi 21h.')

    const r = await submit($, 'encore un prompt')
    expect(r.drop).toContain('semaine à 29 % pour 28,6 % autorisés d’ici jeudi 21h')
    expect(r.drop).toContain('14,3 % de plus jeudi 21h')
    expect(r.drop).toContain('/codex <tâche>')

    // Dépannage : +5 points pour aujourd'hui.
    const plus = await budgetCmd($, '+5')
    expect(plus.text).toContain('plafond du jour 33,6 %')
    expect(plus.text).toContain('5 emprunté(s) sur les jours suivants')
    expect((await submit($, 'après dépannage')).drop).toBeUndefined()
  })

  test('/budget off lève le blocage, /budget on le remet', async ($, on) => {
    const { w } = world(on, week(10))
    await start($)
    w.limits = week(30)
    await measure($, w)
    expect((await submit($, 'x')).drop).toBeDefined()

    await budgetCmd($, 'off')
    expect((await submit($, 'x')).drop).toBeUndefined()
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect((await ui.find({ type: 'Text', text: /blocage off/ }))?.text).toContain('blocage off')
    await ui.unmount()

    await budgetCmd($, 'on')
    expect((await submit($, 'x')).drop).toBeDefined()
  })

  test('prompt "/" : jamais bloqué, même au plafond', async ($, on) => {
    const { w } = world(on, week(10))
    await start($)
    w.limits = week(40)
    await measure($, w)
    expect((await submit($, 'texte')).drop).toBeDefined()
    expect((await submit($, '/budget')).drop).toBeUndefined()
    expect((await submit($, '  /compact')).drop).toBeUndefined()
  })

  test('nouveau jour : à 21h le plafond monte d’une part', async ($, on) => {
    const { w, clock } = world(on, week(10))
    await start($)
    w.limits = week(30)
    await measure($, w)
    expect((await submit($, 'x')).drop).toBeDefined()

    await clock.advance(DAY) // jeudi 22:00 Paris
    await measure($, w)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('Plafond d’ici vendredi 21h : 42,9 %') // 3 × 100 / 7
    expect(detail.text).toContain('Disponible aujourd’hui : 12,9 %')
    expect(detail.text).toContain('Jour 3 sur 7')
    expect((await submit($, 'x')).drop).toBeUndefined()
  })

  test('nouvelle semaine : percentUsed baisse ou l’ancien reset est passé', async ($, on) => {
    const { w, clock } = world(on, week(10))
    await start($)
    w.limits = week(55)
    await measure($, w)
    expect((await submit($, 'x')).drop).toBeDefined()

    // percentUsed baisse (reset anticipé) : nouvelle semaine.
    w.limits = week(1)
    await measure($, w)
    expect((await budgetCmd($)).text).toContain('Disponible aujourd’hui : 27,6 %')
    expect((await submit($, 'x')).drop).toBeUndefined()

    // L'ancien reset (mardi 17) passe : le rafraîchissement toutes les 5 min bascule la semaine,
    // même sans resetsAt frais, en reportant le reset au mardi 24.
    await clock.advance(7 * DAY) // mercredi 18 nov., 22:00 Paris
    w.limits = week(2, NEXT_RESET)
    await measure($, w)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('reset mardi 21h')
    expect(detail.text).toContain('Jour 2 sur 7')
    expect(detail.text).toContain('Disponible aujourd’hui : 26,6 %')
  })

  // Reset le dimanche 29 nov. 2026, 21:00 à Paris = 20:00 UTC.
  const SUNDAY_RESET = '2026-11-29T20:00:00.000Z'

  test('reset le dimanche soir : 5 jours ouvrés comptés, 20 % par jour', async ($, on) => {
    world(on, week(10, SUNDAY_RESET), {}, Date.UTC(2026, 10, 23, 9, 0)) // lundi 23 nov., 10:00 Paris
    await start($)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('Jour ouvré 1 sur 5 · week-end hors budget · 20 % par jour')
    expect(detail.text).toContain('Plafond d’ici lundi 21h : 20 %')
    expect(detail.text).toContain('Disponible aujourd’hui : 10 %')
    expect(detail.text).toContain('reset dimanche 21h')
  })

  test('reset le dimanche soir : le vendredi, plus de plafond', async ($, on) => {
    world(on, week(70, SUNDAY_RESET), {}, Date.UTC(2026, 10, 27, 9, 0))
    await start($)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('Jour ouvré 5 sur 5 · week-end hors budget · dernier jour compté, plus de plafond')
    expect(detail.text).toContain('Disponible aujourd’hui : 30 %')
  })

  test('reset le dimanche soir : le week-end n’est pas plafonné', async ($, on) => {
    const { w } = world(on, week(80, SUNDAY_RESET), {}, Date.UTC(2026, 10, 28, 14, 0)) // samedi 15:00
    await start($)
    w.limits = week(99, SUNDAY_RESET)
    await measure($, w)
    expect((await submit($, 'x')).drop).toBeUndefined()
    expect(w.toasts).toEqual([])
    expect((await budgetCmd($)).text).toContain('Week-end : hors budget')
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /Week-end/ }))?.text).toBe(
      'Week-end (hors budget) · Semaine 99 % · reset dimanche 21h (dans 30 h)',
    )
    await ui.unmount()
  })

  test('option exclure_weekend désactivée : 7 jours comptés', { options: { exclure_weekend: false } }, async ($, on) => {
    world(on, week(10, SUNDAY_RESET), {}, Date.UTC(2026, 10, 23, 9, 0))
    await start($)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('Jour 1 sur 7')
    expect(detail.text).toContain('Plafond d’ici lundi 21h : 14,3 %')
  })

  test('reset déplacé en cours de semaine : suivi tout seul', async ($, on) => {
    const { w } = world(on, week(10))
    await start($)
    w.limits = week(15)
    await measure($, w)

    // Le reset passe de mardi 17 à dimanche 15 nov. 21h, sans remise à zéro de l'usage.
    w.limits = week(16, '2026-11-15T20:00:00.000Z')
    await measure($, w)
    expect(w.toasts.some(t => t.startsWith('Reset hebdo déplacé : mardi 21h → dimanche 21h'))).toBe(true)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('reset dimanche 21h')
    // Semaine du dim. 8 au dim. 15 : jeudi est le 4e jour ouvré, 4 × 20 = 80.
    expect(detail.text).toContain('Jour ouvré 4 sur 5')
    expect(detail.text).toContain('Plafond d’ici jeudi 21h : 80 %')
  })

  test('resetsAt absent : le dernier reset connu est reporté d’une semaine', async ($, on) => {
    const stored = {
      v: 1,
      resetMs: Date.parse('2026-11-22T20:00:00.000Z'), // dimanche 22 nov. 21h, passé
      periodStart: Date.UTC(2026, 10, 21, 20, 0),
      baseline: 90,
      bonus: 0,
      toasted: [],
      lastPercent: 95,
      lastSeen: Date.UTC(2026, 10, 22, 12, 0),
    }
    world(on, week(5, undefined), { state: stored }, Date.UTC(2026, 10, 23, 9, 0))
    await start($)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('reset dimanche 21h')
    expect(detail.text).toContain('Jour ouvré 1 sur 5')
    expect(detail.text).toContain('Disponible aujourd’hui : 15 %')
  })

  test('resetsAt absent et rien de connu : prochain mardi 21h00 Europe/Paris', async ($, on) => {
    world(on, week(10, undefined))
    await start($)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('reset mardi 21h')
    expect(detail.text).toContain('Jour 2 sur 7')
  })

  test('rateLimits absents : jamais bloquant, « usage inconnu »', async ($, on) => {
    const { w } = world(on, [])
    await start($)
    await measure($, w)
    expect((await submit($, 'x')).drop).toBeUndefined()
    expect((await budgetCmd($)).text).toContain('usage inconnu')
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /usage inconnu/ }))?.text).toContain('usage inconnu')
    await ui.unmount()

    w.limits = week(10)
    await measure($, w)
    expect((await budgetCmd($)).text).toContain('Plafond d’ici jeudi 21h : 28,6 %')
  })

  test('réserve-cagnotte : /budget +N pioche dedans, le surplus est emprunté', { options: { reserve: 5 } }, async ($, on) => {
    const { w, clock } = world(on, week(10))
    await start($)
    let detail = await budgetCmd($)
    expect(detail.text).toContain('Réserve : 5 % (reste 5 % cette semaine)')
    expect(detail.text).toContain('Plafond d’ici jeudi 21h : 27,1 %') // 2 × 95 / 7

    const plus = await budgetCmd($, '+3')
    expect(plus.text).toContain('plafond du jour 30,1 %')
    expect(plus.text).toContain('3 pris dans la réserve (reste 2 %)')
    expect(plus.text).not.toContain('emprunté')

    const more = await budgetCmd($, '+4')
    expect(more.text).toContain('2 pris dans la réserve (reste 0 %)')
    expect(more.text).toContain('2 emprunté(s) sur les jours suivants')

    // Lendemain : la cagnotte prise (5) reste acquise, l'emprunt (2) non.
    w.limits = week(20)
    await clock.advance(DAY)
    await measure($, w)
    detail = await budgetCmd($)
    expect(detail.text).toContain('Réserve : 5 % (reste 0 % cette semaine)')
    expect(detail.text).toContain('Plafond d’ici vendredi 21h : 45,7 %') // 3 × 95 / 7 + 5
  })

  test('jour sans utilisation : ce qui n’est pas utilisé reste disponible', { options: { reserve: 5 } }, async ($, on) => {
    const { w, clock } = world(on, week(0))
    await start($)
    expect((await budgetCmd($)).text).toContain('Disponible aujourd’hui : 27,1 %')
    await clock.advance(DAY)
    await measure($, w)
    expect((await budgetCmd($)).text).toContain('Disponible aujourd’hui : 40,7 %')
  })

  test('dernier jour : plus de plafond, la réserve est rendue', { options: { reserve: 5 } }, async ($, on) => {
    // Lundi 16 nov., 22:00 à Paris : la dernière période avant le reset de mardi 21h.
    world(on, week(80), {}, Date.UTC(2026, 10, 16, 21, 0))
    await start($)
    const detail = await budgetCmd($)
    expect(detail.text).toContain('Jour 7 sur 7 · dernier jour compté, plus de plafond')
    expect(detail.text).toContain('Disponible aujourd’hui : 20 %')
    expect(detail.text).toContain('Réserve : 5 % (rendue')
  })

  test('début de session sans rateLimits : bloqué d’après la dernière mesure de la période', async ($, on) => {
    const now = WED_22H_PARIS
    const stored = {
      v: 1,
      resetMs: Date.parse(RESET),
      periodStart: Date.UTC(2026, 10, 11, 20, 0),
      baseline: 20,
      bonus: 0,
      toasted: [80, 100],
      lastPercent: 32,
      lastSeen: now - 60_000,
    }
    world(on, [], { state: stored }, now)
    await start($)
    const r = await submit($, 'x')
    expect(r.drop).toContain('dernière mesure connue')
    expect(r.drop).toContain('semaine à 32 % pour 28,6 %')
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /Dispo/ }))?.text).toContain("Dispo aujourd'hui 0 % · Semaine 32 % / plafond 28,6 %")
    await ui.unmount()
  })

  test('dernière mesure d’une période passée : ignorée, le prompt passe', async ($, on) => {
    const stored = {
      v: 1,
      resetMs: Date.parse(RESET),
      periodStart: Date.UTC(2026, 10, 10, 20, 0), // la veille
      baseline: 40,
      bonus: 0,
      toasted: [],
      lastPercent: 60,
      lastSeen: WED_22H_PARIS - DAY,
    }
    world(on, [], { state: stored })
    await start($)
    expect((await submit($, 'x')).drop).toBeUndefined()
  })

  test('/budget help : commandes, fonctionnement et réglages en cours', { options: { reserve: 5 } }, async ($, on) => {
    world(on, week(10))
    await start($)
    for (const arg of ['help', 'aide', '?']) {
      const help = await budgetCmd($, arg)
      expect(help.text).toContain('/budget +N')
      expect(help.text).toContain('/codex stop')
      expect(help.text).toContain('Rythme linéaire')
      expect(help.text).toContain('plusieurs PC')
      expect(help.text).toContain('réserve : 5 %')
    }
    expect((await budgetCmd($, 'xyz')).text).toContain('/budget help')
  })

  test('état du store illisible : ignoré, le prompt passe', async ($, on) => {
    world(on, week(10), { state: { v: 99, garbage: true } })
    await start($)
    expect((await submit($, 'x')).drop).toBeUndefined()
  })

  test('option interrompre_tour : le tour en cours est arrêté au plafond', { options: { interrompre_tour: true } }, async ($, on) => {
    const { w } = world(on, week(10))
    await start($)
    await $.turn.start({ text: 'long', turnId: 't1' })
    w.limits = week(30)
    await measure($, w)
    expect(w.aborted).toEqual(['t1'])
  })

  test('option interrompre_tour désactivée par défaut', async ($, on) => {
    const { w } = world(on, week(10))
    await start($)
    await $.turn.start({ text: 'long', turnId: 't1' })
    w.limits = week(30)
    await measure($, w)
    expect(w.aborted).toEqual([])
  })
  describe('/codex', () => {
    test('lance codex exec en full auto, puis toast et résultat en note', async ($, on) => {
      const { w, clock } = world(on, week(40))
      const session = mock.session(on)
      const spawned: string[][] = []
      on('process.spawn', async function* (_, e) {
        spawned.push([...e.argv])
        yield { stream: 'stderr' as const, text: 'thinking…\n' }
        yield { stream: 'stdout' as const, text: 'Tests corrigés, 2 fichiers modifiés.\n' }
        return { value: { code: 0, signal: null } }
      })
      await start($)

      const r = await codexCmd($, 'corrige les tests')
      expect(r.text).toContain('Codex lancé en arrière-plan')
      await clock.settle()

      expect(spawned).toEqual([
        ['codex', 'exec', '-s', 'workspace-write', '--approve-for-me', '--skip-git-repo-check', 'corrige les tests'],
      ])
      expect(w.toasts.some(t => t.startsWith('Codex a fini'))).toBe(true)
      const notes = session.appended().filter(row => row.message.type === 'system')
      expect(JSON.stringify(notes)).toContain('Tests corrigés, 2 fichiers modifiés.')
      expect((await codexCmd($, 'last')).text).toContain('Codex — terminé')
    })

    test('codex absent du PATH : essaie /opt/homebrew/bin/codex', async ($, on) => {
      const { clock } = world(on, week(40))
      const tried: string[] = []
      on('process.spawn', async function* (_, e) {
        tried.push(e.argv[0] ?? '')
        if (e.argv[0] === 'codex') throw new Error('ENOENT')
        yield { stream: 'stdout' as const, text: 'ok' }
        return { value: { code: 0, signal: null } }
      })
      await start($)
      await codexCmd($, 'tâche')
      await clock.settle()
      expect(tried).toEqual(['codex', '/opt/homebrew/bin/codex'])
      expect((await codexCmd($, 'last')).text).toContain('terminé')
    })

    test('une seule tâche à la fois, /codex stop l’arrête', async ($, on) => {
      const { w, clock } = world(on, week(40))
      on('process.spawn', async function* () {
        yield { stream: 'stdout' as const, text: 'début' }
        await clock.sleep(60_000)
        return { value: { code: 0, signal: null } }
      })
      await start($)
      await codexCmd($, 'longue tâche')
      await clock.settle()
      expect((await codexCmd($, 'autre')).text).toContain('tourne déjà')
      expect((await codexCmd($, 'stop')).text).toContain('Arrêt')
      // Le faux Codex dort sur l'horloge simulée : on la fait avancer pour qu'il rende la main.
      await clock.advance(60_000)
      expect(w.toasts.some(t => t.includes('arrêté'))).toBe(true)
      expect((await codexCmd($, 'stop')).text).toContain('Aucune tâche')
    })
  })
})
