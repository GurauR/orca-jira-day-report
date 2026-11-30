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
  roundMinutes,
  weekStart,
  dueNotifications,
  firstActivity,
  type Point
} from './core'

const DAY = '2026-11-30'
const START = dayStart(DAY)
const at = (h: number, m = 0): number => new Date(2026, 10, 30, h, m).getTime()
const commit = (ts: number, key: string | null): Point => ({ ts, key, claimsBefore: true })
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
    [commit(at(10), 'A-1'), { ts: at(10, 40), key: 'B-2', claimsBefore: false }, commit(at(11), 'B-2')],
    opts
  )
  assert.equal(est.get('A-1'), 15 + 40)
  assert.equal(est.get('B-2'), 20)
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
