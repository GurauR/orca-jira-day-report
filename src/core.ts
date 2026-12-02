// Pure logic shared by the worker and its tests: dates, key extraction, the estimator, the day
// view and the report text. No Orca or Node APIs here.
import type { DayView, EntryView } from './protocol'

export const LEAD_MINUTES = 15
export const MIN_FOCUS_MINUTES = 2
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
 * One piece of evidence. `commit`: you worked on its key in the time before it. `focus`: you are on
 * its key from here on. `agent`: an agent worked on its key from `ts` to `end`, with or without you.
 */
export type Point =
  | { ts: number; key: string | null; kind: 'commit' | 'focus' }
  | { ts: number; key: string | null; kind: 'agent'; end: number }

export type Slice = { key: string | null; from: number; ms: number }

type Seg = { from: number; to: number; key: string | null; rank: number }

/**
 * Minutes per key. Every instant of the day has at most one owner, so interleaved tickets never add
 * up past the wall clock. By rank:
 * 2. a commit claims the time since the previous human event (commit or focus), or only `lead`
 *    before it when that was more than `idleMinutes` ago (a break);
 * 1. otherwise you are on the key of your last human event, until the next one; past `idleMinutes`
 *    of silence that counts as a break, and only `lead` after a focus switch is kept;
 * 0. time nobody is present for goes to the agents running then, split evenly between their keys.
 * `end` closes the last focus (now, for today).
 */
export function estimate(
  points: Point[],
  opts: { dayStart: number; idleMinutes: number; leadMinutes?: number; end?: number },
  /** Filled with when each key's first counted time began (ms). */
  firsts?: Map<string | null, number>,
  /** Filled with every counted slice, so a ticket's day can be split into sessions. */
  slices?: Slice[]
): Map<string | null, number> {
  const lead = (opts.leadMinutes ?? LEAD_MINUTES) * 60_000
  const idle = opts.idleMinutes * 60_000
  const human = points
    .filter((p) => p.kind !== 'agent' && p.ts >= opts.dayStart)
    .sort((a, b) => a.ts - b.ts)
  const segs: Seg[] = []
  human.forEach((p, i) => {
    const prev = human[i - 1]
    const next = human[i + 1]
    if (p.kind === 'commit') {
      const from = prev && p.ts - prev.ts <= idle ? prev.ts : Math.max(opts.dayStart, p.ts - lead)
      segs.push({ from, to: p.ts, key: p.key, rank: 2 })
    }
    const stop = next ? next.ts : p.kind === 'focus' ? opts.end ?? p.ts : p.ts
    if (stop - p.ts <= idle) segs.push({ from: p.ts, to: stop, key: p.key, rank: 1 })
    else if (p.kind === 'focus') segs.push({ from: p.ts, to: Math.min(stop, p.ts + lead), key: p.key, rank: 1 })
  })
  for (const a of points) {
    if (a.kind === 'agent') segs.push({ from: Math.max(a.ts, opts.dayStart), to: Math.min(a.end, opts.end ?? a.end), key: a.key, rank: 0 })
  }

  const out = new Map<string | null, number>()
  const add = (key: string | null, from: number, ms: number): void => {
    if (ms <= 0) return
    out.set(key, (out.get(key) ?? 0) + ms)
    if (firsts && !firsts.has(key)) firsts.set(key, from)
    slices?.push({ key, from, ms })
  }
  // ponytail: O(cuts x segs) sweep, fine for a day's MAX_SIGNALS; an interval tree if it ever is not.
  const cuts = [...new Set(segs.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b)
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]]
    const here = segs.filter((s) => s.from <= a && s.to >= b)
    const top = Math.max(...here.map((s) => s.rank))
    if (top > 0) {
      add(here.filter((s) => s.rank === top).at(-1)!.key, a, b - a)
    } else if (here.length) {
      const keys = [...new Set(here.map((s) => s.key))]
      for (const k of keys) add(k, a, (b - a) / keys.length)
    }
  }
  for (const [k, ms] of out) out.set(k, ms / 60_000)
  return out
}

/** Local HH:mm of a time. */
const hhmm = (ts: number): string => `${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`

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
/** `ctx`: where you were when there was no ticket key, e.g. `fairmatserver · master`. */
export type Focus = { ts: number; key: string | null; ctx?: string }
export type AgentSpan = { pane: string; ws?: string; key: string | null; ctx?: string; start: number; end: number | null }
export type Edit = { minutes?: number; include?: boolean; description?: string; startTime?: string; deleted?: boolean }
export type CtxSpan = { ctx: string; key: string; from: number; to: number }
export type Pushed ={ id: string; at: number; destination: string; seconds?: number }

export type DayState = {
  date: string
  commits: Commit[]
  focus: Focus[]
  agents: AgentSpan[]
  edits: Record<string, Edit>
  assigned: Record<string, string>
  /** Time in a workspace without a ticket, given to a ticket for one stretch: [from, to) in ms. */
  spans: CtxSpan[]
  /** Entries added by hand: `id` is `KEY#n`; edits and pushes of them are keyed by that id. */
  manual: { id: string; key: string }[]
  pushed: Record<string, Pushed>
  /** Deleted no-ticket stretches, as `label@from`. */
  hidden?: string[]
}

export function emptyDay(date: string): DayState {
  return { date, commits: [], focus: [], agents: [], edits: {}, assigned: {}, spans: [], manual: [], pushed: {} }
}

/** Estimator key of time in a context without a ticket; never a Jira key. */
export const CTX = '@'

/** "fairmatserver · master" -> "Worked on fairmatserver in branch master". */
export function contextSentence(label: string): string {
  const i = label.lastIndexOf(' · ')
  return i < 0 ? `Worked on ${label}` : `Worked on ${label.slice(0, i)} in branch ${label.slice(i + 3)}`
}

/** Every point of the day: commits, focus switches (not mere click-throughs) and agent spans. */
export function pointsOf(day: DayState, now: number): Point[] {
  const points: Point[] = []
  // No ticket key: the time goes to the ticket whose assigned stretch holds it, else to the context.
  // ponytail: judged by where a span starts, so one running across a stretch's edge stays outside.
  const keyOf = (key: string | null, ctx: string | undefined, ts: number): string | null => {
    if (key || !ctx) return key
    return (day.spans ?? []).find((s) => s.ctx === ctx && ts >= s.from && ts < s.to)?.key ?? CTX + ctx
  }
  for (const c of day.commits) {
    points.push({ ts: c.ts, key: day.assigned[c.hash] ?? c.key, kind: 'commit' })
  }
  // A worktree you only clicked through (left again within MIN_FOCUS_MINUTES) is not work: skip it,
  // its seconds stay with whatever came before.
  day.focus.forEach((f, i) => {
    const next = day.focus[i + 1]
    if (!next || next.ts - f.ts >= MIN_FOCUS_MINUTES * 60_000) points.push({ ts: f.ts, key: keyOf(f.key, f.ctx, f.ts), kind: 'focus' })
  })
  for (const a of day.agents) {
    points.push({ ts: a.start, key: keyOf(a.key, a.ctx, a.start), kind: 'agent', end: Math.min(a.end ?? now, now) })
  }
  return points
}

/**
 * `estimate` over a stored day: today runs up to now, a past day up to its midnight. A workspace
 * entered under MIN_FOCUS_MINUTES ago closes the one before but earns nothing yet.
 */
export function estimateDay(
  day: DayState,
  now: number,
  idleMinutes: number,
  firsts?: Map<string | null, number>,
  slices?: Slice[]
): Map<string | null, number> {
  const start = dayStart(day.date)
  const last = day.focus.at(-1)
  const end =
    localDate(now) !== day.date
      ? dayStart(addDays(day.date, 1))
      : last && now - last.ts < MIN_FOCUS_MINUTES * 60_000
        ? last.ts
        : now
  return estimate(pointsOf(day, now), { dayStart: start, idleMinutes, end }, firsts, slices)
}

export type ViewSettings = {
  idleMinutes: number
  roundingMinutes: number
  destination: 'jira' | 'tempo'
  jiraBaseUrl: string
  configured: boolean
}

/** A ticket's work is split into separate blocks when its slices are further apart than this. */
export const SESSION_GAP_MINUTES = 30

/** One ticket's slices -> blocks: `from` of each, and its minutes. */
function sessionsOf(slices: Slice[]): { from: number; minutes: number; last: number }[] {
  const out: { from: number; minutes: number; last: number }[] = []
  for (const sl of [...slices].sort((a, b) => a.from - b.from)) {
    const cur = out.at(-1)
    // ponytail: ms of a shared agent slice is a share of its span, so `last` is only a bound.
    if (cur && sl.from - cur.last <= SESSION_GAP_MINUTES * 60_000) {
      cur.minutes += sl.ms / 60_000
      cur.last = Math.max(cur.last, sl.from + sl.ms)
    } else out.push({ from: sl.from, minutes: sl.ms / 60_000, last: sl.from + sl.ms })
  }
  return out
}

export function buildView(
  day: DayState,
  titles: Record<string, { id: string; summary: string }>,
  s: ViewSettings,
  now: number
): DayView {
  const firsts = new Map<string | null, number>()
  const slices: Slice[] = []
  const est = estimateDay(day, now, s.idleMinutes, firsts, slices)
  const sessions = new Map<string, { from: number; minutes: number }[]>()
  const byKey = new Map<string, Slice[]>()
  for (const x of slices) if (x.key && !x.key.startsWith(CTX)) byKey.set(x.key, [...(byKey.get(x.key) ?? []), x])
  for (const [k, sl] of byKey) sessions.set(k, sessionsOf(sl))
  const keyOf = (c: Commit): string | null => day.assigned[c.hash] ?? c.key
  const keys = new Set<string>()
  for (const k of est.keys()) if (k && !k.startsWith(CTX)) keys.add(k)
  for (const c of day.commits) if (keyOf(c)) keys.add(keyOf(c) as string)
  // Manual entries (`KEY#n`) are added below, not here.
  for (const k of Object.keys(day.edits)) if (!/[#@]/.test(k)) keys.add(k)
  for (const k of Object.keys(day.pushed)) if (!/[#@]/.test(k)) keys.add(k)

  // `sess`: one session of the ticket (its start and minutes) and the commits inside it; a
  // manual entry or a stale session id has none. The first session keeps the bare key as id.
  const entryOf = (id: string, key: string, sess?: { from: number; minutes: number; commits: Commit[] }): EntryView => {
    const commits = sess?.commits ?? []
    // "ABC-1: fix x" -> "fix x": the worklog already sits on ABC-1.
    const subjects = [
      ...new Set(commits.map((c) => c.subject.replace(key, '').replace(/^[\s:\-–|\]\[()]+/, '') || c.subject))
    ]
    const contexts = id === key ? (day.spans ?? []).filter((x) => x.key === key).map((x) => ({ label: x.ctx, from: x.from })) : []
    if (!subjects.length) subjects.push(...new Set(contexts.map((c) => contextSentence(c.label))))
    const estimated = sess ? Math.round(sess.minutes) : 0
    const edit = day.edits[id] ?? {}
    const sent = day.pushed[id]?.seconds
    return {
      id,
      key,
      title: titles[key]?.summary ?? null,
      estimatedMinutes: estimated,
      // A pushed entry shows what was logged, not the estimate that kept growing after.
      minutes: sent !== undefined ? sent / 60 : edit.minutes ?? roundMinutes(estimated, s.roundingMinutes),
      // Where the block sits on the calendar: when the work began, on the quarter hour.
      startTime: edit.startTime ?? (sess ? quarterClock(sess.from) : id.split('@')[1] ?? DEFAULT_START),
      include: edit.include ?? true,
      description: edit.description ?? subjects.join('; ').slice(0, 1000),
      commits: commits.map((c) => ({ hash: c.hash, ts: c.ts, subject: c.subject, repo: c.repo })),
      contexts,
      pushed: day.pushed[id] ?? null
    }
  }
  const entries: EntryView[] = []
  for (const k of [...keys].sort()) {
    const ss = sessions.get(k) ?? []
    const mine = day.commits.filter((c) => keyOf(c) === k).sort((a, b) => a.ts - b.ts)
    if (!ss.length) entries.push(entryOf(k, k, mine.length ? { from: mine[0].ts, minutes: 0, commits: mine } : undefined))
    ss.forEach((x, i) => {
      // A commit belongs to the last session that started before it (the first one otherwise).
      const next = ss[i + 1]?.from ?? Infinity
      const commits = mine.filter((c) => (i === 0 || c.ts >= x.from) && c.ts < next)
      entries.push(entryOf(i ? `${k}@${hhmm(x.from)}` : k, k, { ...x, commits }))
    })
  }
  // A pushed or edited session whose time no longer lines up with a detected one stays visible.
  const shown = new Set(entries.map((e) => e.id))
  for (const id of new Set([...Object.keys(day.edits), ...Object.keys(day.pushed)])) {
    if (id.includes('@') && !shown.has(id)) entries.push(entryOf(id, id.split('@')[0]))
  }
  entries.push(...day.manual.map((m) => entryOf(m.id, m.key)))
  // ponytail: a deleted session is remembered by its id; if its start moves, it comes back.
  const visible = entries.filter((e) => !day.edits[e.id]?.deleted)
  // Time outside any ticket: shown to fill gaps, pushable only once assigned to a ticket.
  const byCtx = new Map<string, Slice[]>()
  for (const x of slices) if (x.key?.startsWith(CTX)) byCtx.set(x.key.slice(CTX.length), [...(byCtx.get(x.key.slice(CTX.length)) ?? []), x])
  // One block per stretch, so a stretch can go to a ticket without taking the rest of the workspace.
  const outside = [...byCtx]
    .flatMap(([label, sl]) => sessionsOf(sl).map((x) => ({ label, x })))
    .filter(({ label, x }) => x.minutes >= MIN_FOCUS_MINUTES && !day.hidden?.includes(`${label}@${x.from}`))
    .map(({ label, x }) => ({
      label,
      minutes: roundMinutes(x.minutes, s.roundingMinutes),
      startTime: quarterClock(x.from),
      from: x.from,
      to: x.last
    }))
    .sort((a, b) => a.from - b.from)
  const unassigned = day.commits
    .filter((c) => !keyOf(c))
    .sort((a, b) => a.ts - b.ts)
    .map((c) => ({ hash: c.hash, ts: c.ts, subject: c.subject, repo: c.repo }))
  return {
    date: day.date,
    entries: visible,
    unassigned,
    contexts: outside,
    totalMinutes: visible.filter((e) => e.include).reduce((n, e) => n + e.minutes, 0),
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
  for (const c of view.contexts) lines.push(`(no ticket)  ${formatMinutes(c.minutes)}  ${contextSentence(c.label)}`)
  if (view.unassigned.length) lines.push('', `${view.unassigned.length} commit(s) without a ticket`)
  return lines.join('\n')
}

/** Planned worklogs: included, not yet pushed, more than zero, at their calendar start time. */
export function planWorklogs(
  view: DayView,
  only?: string
): { id: string; key: string; date: string; startTime: string; seconds: number; description: string }[] {
  return view.entries
    .filter((e) => e.include && !e.pushed && e.minutes > 0 && (!only || e.id === only))
    .map((e) => ({ id: e.id, key: e.key, date: view.date, startTime: e.startTime, seconds: e.minutes * 60, description: e.description }))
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
  estimateDay(day, now, idleMinutes, firsts)
  const keyed = [...firsts].filter(([k]) => k !== null).map(([, t]) => t)
  return keyed.length ? Math.min(...keyed) : null
}
