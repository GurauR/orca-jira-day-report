// Pure logic shared by the worker and its tests: dates, key extraction, the estimator, the day
// view and the report text. No Orca or Node APIs here.
import type { DayView, EntryView } from './protocol'

export const LEAD_MINUTES = 15
export const DEFAULT_START = '09:00'
export const DEFAULT_KEY_PATTERN = '\\b[A-Z][A-Z0-9]+-\\d+\\b'

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

/** Local calendar day, YYYY-MM-DD (not UTC: toISOString is wrong near midnight). */
export function localDate(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Local midnight of a YYYY-MM-DD day, in ms. */
export function dayStart(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y, m - 1, d).getTime()
}

/** `+0100` style offset of the local zone at that local time (Jira wants no colon). */
export function offsetAt(date: string, hhmm: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const [h, mi] = hhmm.split(':').map(Number)
  const off = -new Date(y, m - 1, d, h, mi).getTimezoneOffset()
  const a = Math.abs(off)
  return `${off < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}${pad(a % 60)}`
}

/** YYYY-MM-DD plus `n` days (local calendar, DST-safe). */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return localDate(new Date(y, m - 1, d + n).getTime())
}

/** The Monday of the week holding `date`. */
export function weekStart(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return addDays(date, -((new Date(y, m - 1, d).getDay() + 6) % 7))
}

/** Adds minutes to HH:mm, clamped to 23:59 so a long day never spills into tomorrow. */
export function addMinutes(hhmm: string, minutes: number): string {
  const [h, m] = hhmm.split(':').map(Number)
  const t = Math.min(h * 60 + m + minutes, 23 * 60 + 59)
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`
}

export type KeyRules = { pattern: string; projects: string[] }

export function keyRules(pattern: unknown, projects: unknown): KeyRules {
  return {
    pattern: typeof pattern === 'string' && pattern.trim() ? pattern : DEFAULT_KEY_PATTERN,
    projects:
      typeof projects === 'string'
        ? projects
            .split(/[\s,;]+/)
            .map((p) => p.trim().toUpperCase())
            .filter(Boolean)
        : []
  }
}

/** First ticket key in the texts, in order (commit subject, then branch); null when none. */
export function extractKey(rules: KeyRules, ...texts: (string | null | undefined)[]): string | null {
  let re: RegExp
  try {
    re = new RegExp(rules.pattern, 'g')
  } catch {
    re = new RegExp(DEFAULT_KEY_PATTERN, 'g')
  }
  for (const text of texts) {
    if (!text) continue
    for (const m of text.matchAll(re)) {
      const key = m[0].toUpperCase()
      const project = key.split('-')[0]
      if (rules.projects.length === 0 || rules.projects.includes(project)) return key
    }
  }
  return null
}

/**
 * One moment of evidence. `claimsBefore`: the time since the previous point was spent on this
 * point's key (a commit, an agent still working). Otherwise the time since the previous point
 * belongs to the previous key (a focus switch: you were on the old ticket until you switched).
 */
export type Point = { ts: number; key: string | null; claimsBefore: boolean }

/**
 * Minutes per key. Walks every point of the day in time order and gives each gap to exactly one
 * key, so interleaved tickets never add up past the wall clock. A gap longer than `idleMinutes`
 * counts as a break: only `LEAD_MINUTES` before the next claiming point are counted.
 */
export function estimate(
  points: Point[],
  opts: { dayStart: number; idleMinutes: number; leadMinutes?: number },
  /** Filled with when each key's first counted time began (ms). */
  firsts?: Map<string | null, number>
): Map<string | null, number> {
  const lead = (opts.leadMinutes ?? LEAD_MINUTES) * 60_000
  const idle = opts.idleMinutes * 60_000
  const sorted = points.filter((p) => p.ts >= opts.dayStart).sort((a, b) => a.ts - b.ts)
  const out = new Map<string | null, number>()
  const add = (key: string | null, from: number, ms: number): void => {
    if (ms <= 0) return
    out.set(key, (out.get(key) ?? 0) + ms)
    if (firsts && !firsts.has(key)) firsts.set(key, from)
  }
  let prev: Point | null = null
  for (const p of sorted) {
    const gap = prev ? p.ts - prev.ts : Infinity
    if (prev && gap <= idle) add(p.claimsBefore ? p.key : prev.key, prev.ts, gap)
    else if (p.claimsBefore) {
      const ms = Math.min(lead, p.ts - opts.dayStart)
      add(p.key, p.ts - ms, ms)
    }
    prev = p
  }
  for (const [k, ms] of out) out.set(k, ms / 60_000)
  return out
}

/** Local HH:mm of a time, down to the quarter hour. */
export function quarterClock(ts: number): string {
  const d = new Date(ts)
  return `${pad(d.getHours())}:${pad(Math.floor(d.getMinutes() / 15) * 15)}`
}

/** Nearest multiple of `step`; anything worked but under half a step still shows one step. */
export function roundMinutes(minutes: number, step: number): number {
  if (minutes <= 0) return 0
  return Math.max(step, Math.round(minutes / step) * step)
}

export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = Math.round(minutes % 60)
  return h && m ? `${h}h ${m}m` : h ? `${h}h` : `${m}m`
}

/** `1.5`, `1,5`, `1:30` -> minutes; null when it is not a sane number of hours. */
export function parseHours(text: string): number | null {
  const t = text.trim()
  const hm = /^(\d{1,2}):([0-5]\d)$/.exec(t)
  if (hm) return Number(hm[1]) * 60 + Number(hm[2])
  if (!/^\d{0,2}([.,]\d{0,2})?$/.test(t) || !/\d/.test(t)) return null
  const minutes = Math.round(Number(t.replace(',', '.')) * 60)
  return minutes <= 24 * 60 ? minutes : null
}

// ---- stored day --------------------------------------------------------------------------

export type Commit = { hash: string; ts: number; key: string | null; subject: string; repo: string }
export type Focus = { ts: number; key: string | null }
export type AgentSpan = { pane: string; ws?: string; key: string | null; start: number; end: number | null }
export type Edit = { minutes?: number; include?: boolean; description?: string; startTime?: string }
export type Pushed = { id: string; at: number; destination: string; seconds?: number }

export type DayState = {
  date: string
  commits: Commit[]
  focus: Focus[]
  agents: AgentSpan[]
  edits: Record<string, Edit>
  assigned: Record<string, string>
  pushed: Record<string, Pushed>
}

export function emptyDay(date: string): DayState {
  return { date, commits: [], focus: [], agents: [], edits: {}, assigned: {}, pushed: {} }
}

/** Every point of the day: commits, focus switches, and agent spans as start/tick/end points. */
export function pointsOf(day: DayState, now: number): Point[] {
  const points: Point[] = []
  for (const c of day.commits) {
    points.push({ ts: c.ts, key: day.assigned[c.hash] ?? c.key, claimsBefore: true })
  }
  for (const f of day.focus) points.push({ ts: f.ts, key: f.key, claimsBefore: false })
  for (const a of day.agents) {
    // ponytail: a 30 min tick keeps a long agent run under any idle threshold >= 30 min.
    const end = Math.min(a.end ?? now, now)
    points.push({ ts: a.start, key: a.key, claimsBefore: false })
    for (let t = a.start + 30 * 60_000; t < end; t += 30 * 60_000) {
      points.push({ ts: t, key: a.key, claimsBefore: true })
    }
    if (end > a.start) points.push({ ts: end, key: a.key, claimsBefore: true })
  }
  return points
}

export type ViewSettings = {
  idleMinutes: number
  roundingMinutes: number
  destination: 'jira' | 'tempo'
  jiraBaseUrl: string
  configured: boolean
}

export function buildView(
  day: DayState,
  titles: Record<string, { id: string; summary: string }>,
  s: ViewSettings,
  now: number
): DayView {
  const firsts = new Map<string | null, number>()
  const est = estimate(pointsOf(day, now), { dayStart: dayStart(day.date), idleMinutes: s.idleMinutes }, firsts)
  const keyOf = (c: Commit): string | null => day.assigned[c.hash] ?? c.key
  const keys = new Set<string>()
  for (const k of est.keys()) if (k) keys.add(k)
  for (const c of day.commits) if (keyOf(c)) keys.add(keyOf(c) as string)
  for (const k of Object.keys(day.edits)) keys.add(k)
  for (const k of Object.keys(day.pushed)) keys.add(k)

  const entries: EntryView[] = [...keys].sort().map((key) => {
    const commits = day.commits.filter((c) => keyOf(c) === key).sort((a, b) => a.ts - b.ts)
    // "ABC-1: fix x" -> "fix x": the worklog already sits on ABC-1.
    const subjects = [
      ...new Set(commits.map((c) => c.subject.replace(key, '').replace(/^[\s:\-–|\]\[()]+/, '') || c.subject))
    ]
    const estimated = Math.round(est.get(key) ?? 0)
    const edit = day.edits[key] ?? {}
    const sent = day.pushed[key]?.seconds
    return {
      key,
      title: titles[key]?.summary ?? null,
      estimatedMinutes: estimated,
      // A pushed entry shows what was logged, not the estimate that kept growing after.
      minutes: sent !== undefined ? sent / 60 : edit.minutes ?? roundMinutes(estimated, s.roundingMinutes),
      // Where the block sits on the calendar: when the work began, on the quarter hour.
      startTime: edit.startTime ?? (firsts.has(key) ? quarterClock(firsts.get(key) as number) : DEFAULT_START),
      include: edit.include ?? true,
      description: edit.description ?? subjects.join('; ').slice(0, 1000),
      commits: commits.map((c) => ({ hash: c.hash, ts: c.ts, subject: c.subject, repo: c.repo })),
      pushed: day.pushed[key] ?? null
    }
  })
  const unassigned = day.commits
    .filter((c) => !keyOf(c))
    .sort((a, b) => a.ts - b.ts)
    .map((c) => ({ hash: c.hash, ts: c.ts, subject: c.subject, repo: c.repo }))
  return {
    date: day.date,
    entries,
    unassigned,
    totalMinutes: entries.filter((e) => e.include).reduce((n, e) => n + e.minutes, 0),
    destination: s.destination,
    jiraBaseUrl: s.jiraBaseUrl,
    configured: s.configured
  }
}

/** Plain-text report for copy and paste. */
export function reportText(view: DayView): string {
  const rows = view.entries.filter((e) => e.include && e.minutes > 0)
  const lines = [`${view.date}  ${formatMinutes(view.totalMinutes)}`, '']
  for (const e of rows) {
    lines.push(`${e.key}  ${formatMinutes(e.minutes)}${e.title ? `  ${e.title}` : ''}`)
    if (e.description) lines.push(`  ${e.description}`)
  }
  if (view.unassigned.length) lines.push('', `${view.unassigned.length} commit(s) without a ticket`)
  return lines.join('\n')
}

/** Planned worklogs: included, not yet pushed, more than zero, at their calendar start time. */
export function planWorklogs(
  view: DayView
): { key: string; date: string; startTime: string; seconds: number; description: string }[] {
  return view.entries
    .filter((e) => e.include && !e.pushed && e.minutes > 0)
    .map((e) => ({ key: e.key, date: view.date, startTime: e.startTime, seconds: e.minutes * 60, description: e.description }))
}

/** `reminder` holds the reminder time it was shown for, so a changed time fires again. */
export type Sent = { reminder?: string | boolean; reminderAt?: number; workday?: boolean }

/**
 * Notifications due now, each at most once a day:
 * - `reminder`: on weekdays, once the clock passes `reminderTime` (HH:mm; empty = off), then
 *   again every `repeatMinutes` (0 = never) while something is still waiting to be pushed;
 * - `workday`: once your first tracked work today began `alertMinutes` ago (0 = off).
 */
export function dueNotifications(o: {
  now: number
  reminderTime: string
  repeatMinutes?: number
  /** Something is still waiting to be pushed today. */
  pending?: boolean
  alertMinutes: number
  firstActivity: number | null
  sent: Sent
}): ('reminder' | 'workday')[] {
  const out: ('reminder' | 'workday')[] = []
  const d = new Date(o.now)
  const weekday = d.getDay() >= 1 && d.getDay() <= 5
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (weekday && /^([01]\d|2[0-3]):[0-5]\d$/.test(o.reminderTime) && hhmm >= o.reminderTime) {
    const first = o.sent.reminder !== o.reminderTime
    const repeat =
      !first &&
      Boolean(o.pending) &&
      (o.repeatMinutes ?? 0) > 0 &&
      o.now - (o.sent.reminderAt ?? 0) >= (o.repeatMinutes ?? 0) * 60_000
    if (first || repeat) out.push('reminder')
  }
  if (
    !o.sent.workday &&
    o.alertMinutes > 0 &&
    o.firstActivity !== null &&
    o.now - o.firstActivity >= o.alertMinutes * 60_000
  ) {
    out.push('workday')
  }
  return out
}

/** When the first counted work of the day began (ms), or null before any. */
export function firstActivity(day: DayState, now: number, idleMinutes: number): number | null {
  const firsts = new Map<string | null, number>()
  estimate(pointsOf(day, now), { dayStart: dayStart(day.date), idleMinutes }, firsts)
  const keyed = [...firsts].filter(([k]) => k !== null).map(([, t]) => t)
  return keyed.length ? Math.min(...keyed) : null
}
