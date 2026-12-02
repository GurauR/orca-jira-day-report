import { assert, test } from 'orca/testing'
import {
  addDays,
  addMinutes,
  buildView,
  dayStart,
  emptyDay,
  estimate,
  extractKey,
  keyRules,
  localDate,
  offsetAt,
  parseHours,
  planWorklogs,
  reportText,
  roundMinutes,
  weekStart,
  dueNotifications,
  firstActivity,
  type Point
} from './core'

const DAY = '2026-11-30'
const START = dayStart(DAY)
const at = (h: number, m = 0): number => new Date(2026, 10, 30, h, m).getTime()
const commit = (ts: number, key: string | null): Point => ({ ts, key, kind: 'commit' })
const opts = { dayStart: START, idleMinutes: 90 }

test('a single commit counts the lead time', () => {
  assert.deepEqual([...estimate([commit(at(10), 'A-1')], opts)], [['A-1', 15]])
})

test('commits within the idle threshold bridge the gap', () => {
  const est = estimate([commit(at(10), 'A-1'), commit(at(11), 'A-1')], opts)
  assert.equal(est.get('A-1'), 75)
})

test('a gap past the idle threshold is a break', () => {
  const est = estimate([commit(at(9), 'A-1'), commit(at(12), 'A-1')], opts)
  assert.equal(est.get('A-1'), 30)
})

test('interleaved tickets never add up past the wall clock', () => {
  const est = estimate([commit(at(10), 'A-1'), commit(at(10, 30), 'B-2'), commit(at(11), 'A-1')], opts)
  assert.equal(est.get('A-1'), 15 + 30)
  assert.equal(est.get('B-2'), 30)
  assert.equal(est.get('A-1')! + est.get('B-2')!, 75)
})

test('a focus switch hands the time before it to the previous ticket', () => {
  const est = estimate(
    [commit(at(10), 'A-1'), { ts: at(10, 40), key: 'B-2', kind: 'focus' }, commit(at(11), 'B-2')],
    opts
  )
  assert.equal(est.get('A-1'), 15 + 40)
  assert.equal(est.get('B-2'), 20)
})

test('clicking through worktrees does not draft a block', () => {
  const day = emptyDay(DAY)
  day.focus = [
    { ts: at(9), key: 'A-1' },
    { ts: at(9) + 5_000, key: 'B-2' },
    { ts: at(9) + 10_000, key: 'C-3' }
  ]
  const v = buildView(day, {}, { idleMinutes: 90, roundingMinutes: 15, destination: 'jira', jiraBaseUrl: '', configured: true }, at(9) + 20_000)
  assert.deepEqual(v.entries.filter((e) => e.minutes > 0).map((e) => e.key), [])
})

test('the workspace you are on right now counts up to now', () => {
  const day = emptyDay(DAY)
  day.focus = [{ ts: at(9), key: 'A-1' }]
  const v = buildView(day, {}, { idleMinutes: 90, roundingMinutes: 15, destination: 'jira', jiraBaseUrl: '', configured: true }, at(9, 20))
  assert.equal(v.entries.find((e) => e.key === 'A-1')?.estimatedMinutes, 20)
})

test('a focus past the idle threshold keeps a lead of time, not zero', () => {
  const est = estimate([{ ts: at(9), key: 'A-1', kind: 'focus' }], { ...opts, end: at(9, 89) })
  assert.equal(est.get('A-1'), 89)
  assert.equal(estimate([{ ts: at(9), key: 'A-1', kind: 'focus' }], { ...opts, end: at(11) }).get('A-1'), 15)
})

test('a background agent does not take the time of the ticket you focus', () => {
  const est = estimate(
    [{ ts: at(9), key: 'A-1', kind: 'agent', end: at(12) }, { ts: at(10), key: 'B-2', kind: 'focus' }],
    { dayStart: START, idleMinutes: 30, end: at(12) }
  )
  // A-1 alone until you show up on B-2, B-2 while you are there (gone quiet: 15 min), then A-1 again.
  assert.equal(est.get('A-1'), 60 + 105)
  assert.equal(est.get('B-2'), 15)
})

test('parallel agents split the time nobody else claims', () => {
  const est = estimate(
    [
      { ts: at(9), key: 'A-1', kind: 'agent', end: at(10) },
      { ts: at(9), key: 'B-2', kind: 'agent', end: at(10) },
      { ts: at(9, 30), key: 'B-2', kind: 'agent', end: at(10) }
    ],
    opts
  )
  assert.equal(est.get('A-1'), 30)
  assert.equal(est.get('B-2'), 30)
})

test('an agent span left open on a past day stops at its midnight', () => {
  const day = emptyDay(DAY)
  day.agents = [{ pane: 'p', key: 'A-1', start: at(23), end: null }]
  const v = buildView(day, {}, { idleMinutes: 90, roundingMinutes: 15, destination: 'jira', jiraBaseUrl: '', configured: true }, at(23) + 86_400_000)
  assert.equal(v.entries.find((e) => e.key === 'A-1')?.estimatedMinutes, 60)
})

test('time in a workspace without a ticket is shown, and joins the ticket it is assigned to', () => {
  const day = emptyDay(DAY)
  day.focus = [{ ts: at(9), key: null, ctx: 'fairmatserver · master' }]
  const s = { idleMinutes: 90, roundingMinutes: 15, destination: 'jira' as const, jiraBaseUrl: '', configured: true }
  let v = buildView(day, {}, s, at(10))
  assert.deepEqual(v.contexts, [{ label: 'fairmatserver · master', minutes: 60, startTime: '09:00', from: at(9), to: at(10) }])
  assert.equal(v.entries.length, 0, 'not pushable by itself')
  assert.equal(v.totalMinutes, 0)
  assert.match(reportText(v), /Worked on fairmatserver in branch master/)
  day.spans.push({ ctx: 'fairmatserver · master', key: 'PLC-7', from: v.contexts[0].from, to: v.contexts[0].to })
  v = buildView(day, {}, s, at(10))
  assert.deepEqual(v.contexts, [])
  assert.deepEqual(v.entries.map((e) => [e.key, e.minutes, e.description, e.contexts]), [
    ['PLC-7', 60, 'Worked on fairmatserver in branch master', [{ label: 'fairmatserver · master', from: at(9) }]]
  ])
})

test('assigning a stretch of a context leaves the rest of the workspace alone', () => {
  const day = emptyDay(DAY)
  const ctx = 'fairmatserver · master'
  day.focus = [
    { ts: at(9), key: null, ctx },
    { ts: at(10), key: 'A-1' },
    { ts: at(11), key: null, ctx }
  ]
  day.spans.push({ ctx, key: 'PLC-7', from: at(9), to: at(10) })
  const v = buildView(day, {}, { idleMinutes: 90, roundingMinutes: 15, destination: 'jira', jiraBaseUrl: '', configured: true }, at(12))
  assert.deepEqual(v.entries.map((e) => [e.key, e.estimatedMinutes]).sort(), [['A-1', 60], ['PLC-7', 60]])
  assert.deepEqual(v.contexts, [{ label: ctx, minutes: 60, startTime: '11:00', from: at(11), to: at(12) }], 'the other stretch stays visible')
})

test('the lead time stops at midnight and yesterday is ignored', () => {
  const est = estimate([commit(START - 60_000, 'A-1'), commit(at(0, 5), 'A-1')], opts)
  assert.equal(est.get('A-1'), 5)
})

test('commits without a key land under null', () => {
  const est = estimate([commit(at(10), null)], opts)
  assert.equal(est.get(null), 15)
})

test('key extraction: subject first, then branch, allowlist drops noise', () => {
  const any = keyRules(undefined, '')
  assert.equal(extractKey(any, 'PLC-124 fix grafana', 'FFK-41-x'), 'PLC-124')
  assert.equal(extractKey(any, 'fix grafana', 'FFK-41-grafana-panel'), 'FFK-41')
  assert.equal(extractKey(any, 'switch to UTF-8', null), 'UTF-8')
  const only = keyRules(undefined, 'plc, ffk')
  assert.equal(extractKey(only, 'switch to UTF-8', 'FFK-41-x'), 'FFK-41')
  assert.equal(extractKey(only, 'nothing here', 'main'), null)
  assert.equal(extractKey(keyRules('[', ''), 'AB-1'), 'AB-1', 'a broken pattern falls back')
})

test('hours parsing accepts dot, comma and h:mm', () => {
  assert.equal(parseHours('1.5'), 90)
  assert.equal(parseHours('1,25'), 75)
  assert.equal(parseHours('0:45'), 45)
  assert.equal(parseHours('2'), 120)
  assert.equal(parseHours('1.'), 60)
  assert.equal(parseHours(''), null)
  assert.equal(parseHours('abc'), null)
  assert.equal(parseHours('30'), null)
})

test('dates, offsets and rounding', () => {
  assert.equal(localDate(at(23, 59)), DAY)
  assert.match(offsetAt(DAY, '09:00'), /^[+-]\d{4}$/)
  assert.equal(addMinutes('09:00', 90), '10:30')
  assert.equal(addMinutes('23:00', 120), '23:59')
  assert.equal(roundMinutes(0, 15), 0)
  assert.equal(roundMinutes(3, 15), 15)
  assert.equal(roundMinutes(52, 15), 45)
  assert.equal(roundMinutes(53, 15), 60)
})

test('the view keeps edits; worklogs start when the work began unless moved', () => {
  const day = emptyDay(DAY)
  day.commits = [
    { hash: 'a', ts: at(10), key: 'A-1', subject: 'A-1: one', repo: 'r' },
    { hash: 'b', ts: at(11), key: 'B-2', subject: 'two', repo: 'r' },
    { hash: 'c', ts: at(11, 30), key: null, subject: 'three', repo: 'r' }
  ]
  day.edits['B-2'] = { minutes: 120, description: 'my words' }
  day.pushed['C-3'] = { id: '9', at: 1, destination: 'jira', seconds: 1800 }
  const s = { idleMinutes: 90, roundingMinutes: 15, destination: 'jira' as const, jiraBaseUrl: '', configured: true }
  const view = buildView(day, { 'A-1': { id: '1', summary: 'Title' } }, s, at(12))
  assert.deepEqual(view.entries.map((e) => [e.key, e.minutes, e.description]), [
    ['A-1', 15, 'one'],
    ['B-2', 120, 'my words'],
    ['C-3', 30, '']
  ])
  assert.equal(view.entries[0].title, 'Title')
  assert.equal(view.unassigned.length, 1)
  const plan = planWorklogs(view)
  // A-1: 15 min lead before its 10:00 commit. B-2: the gap since 10:00 leads to its commit.
  assert.deepEqual(plan.map((w) => [w.key, w.startTime, w.seconds]), [
    ['A-1', '09:45', 900],
    ['B-2', '10:00', 7200]
  ])
  day.edits['A-1'] = { startTime: '14:30' }
  assert.equal(buildView(day, {}, s, at(12)).entries[0].startTime, '14:30')
})

test('weeks start on Monday, across month and DST boundaries', () => {
  assert.equal(weekStart('2026-11-30'), '2026-11-30')
  assert.equal(weekStart('2026-12-06'), '2026-11-30')
  assert.equal(weekStart('2026-11-29'), '2026-11-23')
  assert.equal(addDays('2026-03-28', 2), '2026-03-30')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
})

test('notifications: reminder after its time on weekdays, full day after the first work', () => {
  const mon = (h: number, m = 0): number => new Date(2026, 10, 30, h, m).getTime() // a Monday
  const sat = new Date(2026, 11, 5, 19).getTime()
  const base = { reminderTime: '18:00', alertMinutes: 540, firstActivity: mon(9, 12), sent: {} }
  assert.deepEqual(dueNotifications({ ...base, now: mon(17, 59) }), [], '9h default: 8h of work plus a 1h break')
  assert.deepEqual(dueNotifications({ ...base, now: mon(18), sent: { workday: true } }), ['reminder'])
  assert.deepEqual(dueNotifications({ ...base, now: mon(18, 12), sent: { reminder: '18:00' } }), ['workday'])
  assert.deepEqual(dueNotifications({ ...base, now: mon(18), sent: { reminder: '18:00', workday: true } }), [])
  assert.deepEqual(dueNotifications({ ...base, now: mon(18), sent: { reminder: '17:30', workday: true } }), ['reminder'], 'a new time fires again')
  assert.deepEqual(dueNotifications({ ...base, now: sat, firstActivity: null }), [], 'no reminder at the weekend')
  assert.deepEqual(dueNotifications({ ...base, now: mon(19), reminderTime: '', alertMinutes: 0 }), [], 'both off')
})

test('first activity is where the first drafted block begins', () => {
  const day = emptyDay(DAY)
  assert.equal(firstActivity(day, at(12), 90), null)
  day.commits = [
    { hash: 'a', ts: at(10), key: 'A-1', subject: 'x', repo: 'r' },
    { hash: 'b', ts: at(8), key: null, subject: 'no key', repo: 'r' }
  ]
  // The keyless 08:00 commit is 2h earlier (past the idle threshold): A-1 begins at its 15 min lead.
  assert.equal(firstActivity(day, at(12), 90), at(9, 45))
})

test('the reminder repeats while something is waiting, and stops once pushed', () => {
  const mon = (h: number, m = 0): number => new Date(2026, 10, 30, h, m).getTime()
  const base = { reminderTime: '18:00', repeatMinutes: 30, alertMinutes: 0, firstActivity: null }
  const shown = { reminder: '18:00', reminderAt: mon(18) }
  assert.deepEqual(dueNotifications({ ...base, now: mon(18, 29), pending: true, sent: shown }), [])
  assert.deepEqual(dueNotifications({ ...base, now: mon(18, 30), pending: true, sent: shown }), ['reminder'])
  assert.deepEqual(dueNotifications({ ...base, now: mon(19), pending: false, sent: shown }), [], 'all pushed: no repeat')
  assert.deepEqual(dueNotifications({ ...base, now: mon(19), pending: true, repeatMinutes: 0, sent: shown }), [], '0: once')
})

test('a ticket worked on in two far-apart stretches gets two blocks', () => {
  const day = emptyDay(DAY)
  day.focus = [
    { ts: at(9), key: 'A-1' },
    { ts: at(9, 30), key: 'B-2' },
    { ts: at(11), key: 'A-1' },
    { ts: at(11, 30), key: 'B-2' }
  ]
  const v = buildView(day, {}, { idleMinutes: 90, roundingMinutes: 15, destination: 'jira', jiraBaseUrl: '', configured: true }, at(12))
  const a = v.entries.filter((e) => e.key === 'A-1')
  assert.deepEqual(a.map((e) => [e.id, e.startTime, e.minutes]), [['A-1', '09:00', 30], ['A-1@11:00', '11:00', 30]])
})

test('a deleted entry and a deleted no-ticket stretch leave the day', () => {
  const day = emptyDay(DAY)
  day.focus = [{ ts: at(9), key: 'A-1' }, { ts: at(10), key: null, ctx: 'repo · main' }]
  const s = { idleMinutes: 90, roundingMinutes: 15, destination: 'jira' as const, jiraBaseUrl: '', configured: true }
  let v = buildView(day, {}, s, at(11))
  assert.equal(v.entries.some((e) => e.key === 'A-1'), true)
  assert.equal(v.contexts.length, 1)
  day.edits['A-1'] = { deleted: true }
  day.hidden = [`repo · main@${v.contexts[0].from}`]
  v = buildView(day, {}, s, at(11))
  assert.equal(v.entries.some((e) => e.key === 'A-1'), false)
  assert.equal(v.contexts.length, 0)
})
