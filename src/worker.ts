// The plugin's worker: collects the week's signals (git commits, focused workspace, agent
// activity), keeps them in orca.storage, reads what is already logged in Tempo, answers the
// panel and pushes worklogs on request. A save restarts it and drops memory, so everything that
// must last lives in storage.
import type { OrcaWorkerApi } from 'orca/worker'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  addDays,
  buildView,
  dayStart,
  dueNotifications,
  emptyDay,
  firstActivity,
  extractKey,
  formatMinutes,
  keyRules,
  localDate,
  planWorklogs,
  weekStart,
  type DayState,
  type KeyRules
} from './core'
import { collectCommits, type Worktree } from './collector'
import { jiraClient, jiraWorklogBody, tempoClient, tempoWorklogBody, trimUrl } from './remote'
import { orcaJiraConnection, orcaJiraSearch, type Issue } from './orca-jira'
import type { DayView, LoggedWorklog, PlannedWorklog, PushResult, WeekView } from './protocol'

const POLL_MS = 5 * 60_000
const KEEP_DAYS = 90
const MAX_SIGNALS = 2000
const TEMPO_TTL_MS = 2 * 60_000
const KEY_RE = /^[A-Z][A-Z0-9]+-\d+$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const DEFAULT_TEMPO = 'https://api.tempo.io'

/** Orca's Jira CLI, swappable so tests never run the real binary. */
export const deps = { orcaJiraConnection, orcaJiraSearch }

let timer: ReturnType<typeof setInterval> | undefined
let notifyTimer: ReturnType<typeof setInterval> | undefined

type Config = {
  jiraBaseUrl: string
  jiraEmail: string
  destination: 'jira' | 'tempo'
  tempoBaseUrl: string
  roundingMinutes: number
  idleMinutes: number
  targetMinutes: number
  reminderTime: string
  repeatMinutes: number
  alertMinutes: number
  desktopNotify: boolean
  rules: KeyRules
  jiraToken: string | null
  tempoToken: string | null
}

/** Jira as the plugin can reach it: lookups always, worklog writes only with a token. */
type Jira = {
  source: 'orca' | 'settings'
  siteUrl: string
  accountId: () => Promise<string>
  search: (jql: string, limit: number) => Promise<Issue[]>
  rest: ReturnType<typeof jiraClient> | null
}

type Titles = Record<string, { id: string; summary: string }>

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code })

export default function activate(orca: OrcaWorkerApi): void {
  const workspaces = new Map<
    string,
    { name: string; project?: string | null; branch: string | null; state?: string; lastActivityAt?: number | null }
  >()
  /** `fairmatserver · master`: where time without a ticket key was spent. */
  const contextOf = (id: string | undefined): string | undefined => {
    const w = id ? workspaces.get(id) : undefined
    if (!w) return undefined
    const project = w.project || w.name
    return w.branch ? `${project} · ${w.branch.replace(/^refs\/heads\//, '')}` : project
  }
  const tempoCache = new Map<string, { at: number; logged: LoggedWorklog[] }>()
  const notFound = new Set<string>()
  let orcaConn: { at: number; value: Awaited<ReturnType<typeof orcaJiraConnection>> } | undefined
  let queue: Promise<unknown> = Promise.resolve()
  let pushing = false
  const today = (): string => localDate(Date.now())

  /** Storage read-modify-writes run one at a time, so events and polls never drop each other. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function config(): Promise<Config> {
    const all = await orca.settings.get()
    const str = (k: string): string => (typeof all[k] === 'string' ? (all[k] as string).trim() : '')
    const num = (k: string, d: number, min: number, max: number): number => {
      const v = Number(all[k])
      return Number.isFinite(v) && v >= min && v <= max ? v : d
    }
    return {
      jiraBaseUrl: trimUrl(str('jiraBaseUrl')),
      jiraEmail: str('jiraEmail'),
      destination: all.destination === 'tempo' ? 'tempo' : 'jira',
      tempoBaseUrl: trimUrl(str('tempoBaseUrl')) || DEFAULT_TEMPO,
      roundingMinutes: Math.round(num('roundingMinutes', 15, 1, 120)),
      idleMinutes: Math.round(num('idleMinutes', 90, 5, 600)),
      targetMinutes: Math.round(num('dailyHours', 8, 0, 24) * 60),
      reminderTime: str('reminderTime'),
      repeatMinutes: Math.round(num('reminderRepeatMinutes', 30, 0, 480)),
      alertMinutes: Math.round(num('workdayAlertHours', 9, 0, 24) * 60),
      desktopNotify: all.desktopNotify === true,
      rules: keyRules(all.keyPattern, all.projectKeys),
      jiraToken: await orca.secrets.get('jiraToken'),
      tempoToken: await orca.secrets.get('tempoToken')
    }
  }

  /** Orca's Jira connection, cached: 10 min when found, 1 min when not. */
  async function orcaJira() {
    const ttl = orcaConn?.value ? 10 * 60_000 : 60_000
    if (!orcaConn || Date.now() - orcaConn.at > ttl) {
      orcaConn = {
        at: Date.now(),
        value: await deps.orcaJiraConnection(undefined, (m) => orca.log(`Orca's Jira connection unavailable: ${m}`))
      }
    }
    return orcaConn.value
  }

  /** Plugin settings with a token win; otherwise Orca's own Jira connection. */
  async function jiraAccess(c: Config): Promise<Jira | null> {
    if (c.jiraBaseUrl && c.jiraEmail && c.jiraToken) {
      const rest = jiraClient({ baseUrl: c.jiraBaseUrl, email: c.jiraEmail, token: c.jiraToken })
      let me: string | undefined
      return {
        source: 'settings',
        siteUrl: c.jiraBaseUrl,
        accountId: async () => (me ??= (await rest.myself()).accountId),
        search: rest.search,
        rest
      }
    }
    const conn = await orcaJira()
    if (!conn) return null
    const email = c.jiraEmail || conn.email
    return {
      source: 'orca',
      siteUrl: conn.siteUrl,
      accountId: async () => conn.accountId,
      search: (jql, limit) => deps.orcaJiraSearch(jql, limit),
      rest: c.jiraToken && email ? jiraClient({ baseUrl: conn.siteUrl, email, token: c.jiraToken }) : null
    }
  }

  const isConfigured = (c: Config, j: Jira | null): boolean =>
    Boolean(j && (c.destination === 'tempo' ? c.tempoToken : j.rest))

  async function loadDay(date: string): Promise<DayState> {
    const stored = (await orca.storage.get(`day:${date}`)) as unknown as DayState | null
    return stored ? { ...emptyDay(date), ...stored } : emptyDay(date)
  }

  async function titles(): Promise<Titles> {
    return ((await orca.storage.get('titles')) as any) ?? {}
  }

  /** Looks up issues by key or numeric id in one JQL query (one by one if a bad one breaks it). */
  async function lookup(j: Jira, field: 'key' | 'id', values: string[]): Promise<Titles> {
    const known = await titles()
    const have = field === 'key' ? new Set(Object.keys(known)) : new Set(Object.values(known).map((t) => t.id))
    const missing = [...new Set(values)].filter((v) => !have.has(v) && !notFound.has(v)).slice(0, 50)
    if (missing.length) {
      const found: Issue[] = []
      try {
        found.push(...(await j.search(`${field} in (${missing.join(',')})`, missing.length)))
      } catch {
        for (const v of missing) found.push(...(await j.search(`${field} = ${v}`, 1).catch(() => [])))
      }
      for (const i of found) known[i.key] = { id: i.id, summary: i.summary }
      const got = new Set(found.flatMap((i) => [i.key, i.id]))
      for (const v of missing) if (!got.has(v)) notFound.add(v)
      if (found.length) await orca.storage.set('titles', known as any)
    }
    return known
  }

  async function dayView(date: string, c?: Config, j?: Jira | null): Promise<DayView> {
    c ??= await config()
    if (j === undefined) j = await jiraAccess(c)
    const end = Math.min(Date.now(), dayStart(date) + 86_400_000)
    return buildView(
      await loadDay(date),
      await titles(),
      {
        idleMinutes: c.idleMinutes,
        roundingMinutes: c.roundingMinutes,
        destination: c.destination,
        jiraBaseUrl: j?.siteUrl ?? '',
        configured: isConfigured(c, j)
      },
      end
    )
  }

  /** What Tempo already holds for the week, cached for a short while. */
  async function tempoLogged(c: Config, j: Jira | null, start: string, fresh = false): Promise<LoggedWorklog[] | null> {
    if (c.destination !== 'tempo' || !c.tempoToken || !j) return null
    const hit = tempoCache.get(start)
    if (!fresh && hit && Date.now() - hit.at < TEMPO_TTL_MS) return hit.logged
    const rows = await tempoClient({ baseUrl: c.tempoBaseUrl, token: c.tempoToken }).listWorklogs(
      await j.accountId(),
      start,
      addDays(start, 6)
    )
    const known = await lookup(j, 'id', rows.map((r) => r.issueId).filter(Boolean)).catch(() => titles())
    const byId = new Map(Object.entries(known).map(([key, t]) => [t.id, { key, summary: t.summary }]))
    const logged = rows.map((r) => ({
      id: r.id,
      issueId: r.issueId,
      date: r.date,
      key: byId.get(r.issueId)?.key ?? null,
      title: byId.get(r.issueId)?.summary ?? null,
      startTime: r.startTime,
      minutes: Math.round(r.seconds / 60),
      description: r.description,
      billableSeconds: r.billableSeconds,
      attributes: r.attributes
    }))
    tempoCache.set(start, { at: Date.now(), logged })
    return logged
  }

  async function currentAlert(): Promise<{ title: string; body: string } | null> {
    return (((await orca.storage.get(`notified:${today()}`)) as any) ?? {}).alert ?? null
  }

  async function dismissAlert(): Promise<void> {
    const date = today()
    const sent = ((await orca.storage.get(`notified:${date}`)) as any) ?? {}
    if (!sent.alert) return
    delete sent.alert
    await orca.storage.set(`notified:${date}`, sent)
    orca.panels.post('day.changed', { date })
    await updateStatusBar()
  }

  async function updateStatusBar(): Promise<void> {
    const v = await dayView(today())
    const n = v.unassigned.length
    const alert = await currentAlert()
    try {
      if (alert) {
        await orca.host.call('statusBar.update', {
          id: 'today',
          text: alert.title,
          icon: 'bell',
          tone: 'warning',
          tooltip: `${alert.body}\nClick to dismiss.`
        })
        return
      }
      await orca.host.call('statusBar.update', {
        icon: 'calendar',
        id: 'today',
        text: formatMinutes(v.totalMinutes),
        tone: n ? 'warning' : 'neutral',
        tooltip: n
          ? `Jira Day Report: ${n} commit(s) today without a ticket`
          : `Jira Day Report: ${v.entries.length} ticket(s) today`
      })
    } catch {
      // No status bar (not the desktop app): the panel still works.
    }
  }

  async function mutate(date: string, fn: (day: DayState) => void): Promise<DayView> {
    await serial(async () => {
      const day = await loadDay(date)
      fn(day)
      day.focus = day.focus.slice(-MAX_SIGNALS)
      day.agents = day.agents.slice(-MAX_SIGNALS)
      await orca.storage.set(`day:${date}`, day as any)
    })
    orca.panels.post('day.changed', { date })
    if (date === today()) await updateStatusBar()
    return dayView(date)
  }

  async function localWorktrees(): Promise<Worktree[]> {
    const { workspaces: rows } = await orca.host.call('workspace.list', { includeStatus: true })
    workspaces.clear()
    for (const w of rows) {
      workspaces.set(w.id, { name: w.name, project: w.project, branch: w.branch, state: w.status?.state, lastActivityAt: w.status?.lastActivityAt })
    }
    return rows
      .filter((w) => w.kind === 'worktree' && w.hostId === 'local')
      .map((w) => ({ path: w.path, branch: w.branch, name: w.name }))
  }

  /** Re-reads git for the days [from, to) and merges commits into each day. */
  async function collect(from: string, to: string): Promise<void> {
    const c = await config()
    const commits = await collectCommits(await localWorktrees(), dayStart(from), c.rules, undefined, dayStart(to))
    const byDay = new Map<string, typeof commits>()
    for (const x of commits) byDay.set(localDate(x.ts), [...(byDay.get(localDate(x.ts)) ?? []), x])
    const now = today()
    for (const date of new Set([...byDay.keys(), ...(from <= now && now < to ? [now] : [])])) {
      await mutate(date, (day) => {
        // Git is the source of truth for commits; edits, assignments and pushes live apart and stay.
        const byHash = new Map(day.commits.map((x) => [x.hash, x]))
        for (const x of byDay.get(date) ?? []) byHash.set(x.hash, x)
        day.commits = [...byHash.values()]
        if (date !== now) return
        // A lost "done" event (Orca quit, terminal closed) must not count until midnight: close
        // spans whose workspace no longer reports a working agent.
        for (const a of day.agents) {
          if (a.end !== null || !a.ws) continue
          const ws = workspaces.get(a.ws)
          if (ws?.state === 'working') continue
          a.end = Math.max(a.start, ws?.lastActivityAt ?? a.start)
        }
      })
    }
    const j = await jiraAccess(c)
    if (j) {
      const keys = [...byDay.values()].flat().map((x) => x.key).filter((k): k is string => Boolean(k))
      await lookup(j, 'key', keys).catch(() => undefined)
    }
  }

  async function tick(): Promise<void> {
    try {
      const now = today()
      await collect(weekStart(now), addDays(now, 1))
    } catch (err) {
      orca.log(`collect failed: ${(err as Error).message}`)
    }
  }

  /** Sends the reminder and the full-day alert when due, each once a day (kept in storage). */
  async function notify(): Promise<void> {
    const now = Date.now()
    const date = localDate(now)
    const c = await config()
    const day = await loadDay(date)
    const sent = ((await orca.storage.get(`notified:${date}`)) as any) ?? {}
    const first = firstActivity(day, now, c.idleMinutes)
    const v = await dayView(date, c)
    const open = v.entries.filter((e) => e.include && !e.pushed && e.minutes > 0)
    const due = dueNotifications({
      now,
      reminderTime: c.reminderTime,
      repeatMinutes: c.repeatMinutes,
      pending: open.length > 0,
      alertMinutes: c.alertMinutes,
      firstActivity: first,
      sent
    })
    if (!due.length) return
    for (const kind of due) {
      const message =
        kind === 'reminder'
          ? {
              title: 'Log your hours',
              body: open.length
                ? `${formatMinutes(open.reduce((n, e) => n + e.minutes, 0))} on ${open.length} ticket(s) not pushed yet. Open Jira Day Report to review and push.`
                : 'Nothing waiting to be pushed today. Open Jira Day Report to check.'
            }
          : {
              title: `${formatMinutes(c.alertMinutes)} since you started`,
              body: `Your first tracked work today began at ${new Date(first as number).toTimeString().slice(0, 5)}.`
            }
      // Inside Orca: the status bar item and a banner in the calendar, until dismissed.
      sent[kind] = kind === 'reminder' ? c.reminderTime : true
      if (kind === 'reminder') sent.reminderAt = now
      sent.alert = message
      if (c.desktopNotify) {
        const shown = await orca.host.call('notifications.show', message).catch(() => ({ delivered: false }))
        if (!shown.delivered) orca.log(`desktop notification not delivered: ${kind}`)
      }
    }
    await orca.storage.set(`notified:${date}`, sent)
    orca.panels.post('day.changed', { date })
    await updateStatusBar()
  }

  async function prune(): Promise<void> {
    const cutoff = localDate(Date.now() - KEEP_DAYS * 86_400_000)
    for (const k of await orca.storage.keys()) {
      const date = k.startsWith('day:') ? k.slice(4) : k.startsWith('notified:') ? k.slice(9) : null
      if (date && date < cutoff) await orca.storage.delete(k)
    }
  }

  function checkDate(date: unknown): string {
    if (typeof date !== 'string' || !DATE_RE.test(date) || date > today()) {
      throw failure('invalid_params', `"${String(date)}" is not a past or current day.`)
    }
    return date
  }

  // ---- events ----------------------------------------------------------------------------

  orca.events.on('workspace.created', () => void tick())

  orca.events.on('workspace.changed', async ({ context }) => {
    const { rules } = await config()
    const key = extractKey(rules, context?.branch)
    let id = context?.workspaceId
    if (!key && context && !(id && workspaces.has(id))) {
      await localWorktrees().catch(() => [])
      // ponytail: that id is readContext's, not always workspace.list's; else match name and branch.
      if (!(id && workspaces.has(id))) {
        id = [...workspaces].find(([, w]) => w.name === context.displayName && w.branch === context.branch)?.[0]
      }
    }
    const ctx = key || !context ? undefined : contextOf(id) ?? (context.displayName || context.branch || undefined)
    await mutate(today(), (day) => {
      const last = day.focus.at(-1)
      if (last?.key !== key || last?.ctx !== ctx) day.focus.push({ ts: Date.now(), key, ...(ctx ? { ctx } : {}) })
    })
  })

  orca.events.on('agent.status.changed', async (e) => {
    const id = e.workspaceListId ?? e.workspaceId
    if (!id) return
    if (!workspaces.has(id)) await localWorktrees().catch(() => [])
    const { rules } = await config()
    const key = extractKey(rules, workspaces.get(id)?.branch)
    const ctx = key ? undefined : contextOf(id)
    const ts = e.receivedAt
    await mutate(localDate(ts), (day) => {
      const open = day.agents.find((a) => a.pane === e.paneKey && a.end === null)
      if (e.state === 'working') {
        if (open) return
        const last = day.agents.filter((a) => a.pane === e.paneKey).at(-1)
        // A pane that flips back to working within a minute continues its span.
        if (last && last.key === key && last.end !== null && ts - last.end < 60_000) last.end = null
        else day.agents.push({ pane: e.paneKey, ws: id, key, ...(ctx ? { ctx } : {}), start: ts, end: null })
      } else if (open) {
        open.end = Math.max(ts, open.start)
      }
    })
  })

  orca.settings.onDidChange(() => {
    orcaConn = undefined
    tempoCache.clear()
    orca.panels.post('day.changed', { date: today() })
    void updateStatusBar().catch(() => undefined)
  })

  // ---- panel requests --------------------------------------------------------------------

  async function tempoState(c: Config, j: Jira | null, start: string, fresh?: boolean) {
    try {
      return { logged: await tempoLogged(c, j, start, fresh), loggedError: null as string | null }
    } catch (err) {
      return { logged: null, loggedError: (err as Error).message }
    }
  }

  orca.panels.handle('week.logged', async (input) => {
    const c = await config()
    return tempoState(c, await jiraAccess(c), weekStart(DATE_RE.test(input?.start ?? '') ? input!.start : today()), input?.refresh)
  })

  orca.panels.handle('week.get', async (input) => {
    const now = today()
    const start = input?.start && DATE_RE.test(input.start) ? weekStart(input.start) : weekStart(now)
    if (input?.refresh && start <= now) {
      // A failed git read still answers with what is stored; the reason lands in `orca plugin logs`.
      const to = addDays(start, 7) < addDays(now, 1) ? addDays(start, 7) : addDays(now, 1)
      await collect(start, to).catch((err) => orca.log(`collect failed: ${(err as Error).message}`))
    }
    const c = await config()
    const j = await jiraAccess(c)
    const days: DayView[] = []
    for (let i = 0; i < 7; i++) days.push(await dayView(addDays(start, i), c, j))
    const { logged, loggedError } = input?.skipLogged ? { logged: null, loggedError: null } : await tempoState(c, j, start, input?.refresh)
    return {
      start,
      today: now,
      days,
      logged,
      loggedError,
      targetMinutes: c.targetMinutes,
      destination: c.destination,
      jiraBaseUrl: j?.siteUrl ?? '',
      configured: isConfigured(c, j),
      jiraSource: j?.source ?? null,
      alert: await currentAlert()
    } satisfies WeekView
  })

  const entryId = (raw: unknown): string => {
    const id = String(raw ?? '').trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9]+-\d+(#\d+|@\d{2}:\d{2})?$/.test(id)) throw failure('invalid_params', `"${raw}" is not a ticket key.`)
    return id
  }

  orca.panels.handle('day.update', async ({ date, id: rawId, minutes, include, description, startTime }) => {
    const d = checkDate(date)
    const id = entryId(rawId)
    if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440)) {
      throw failure('invalid_params', 'Minutes must be a whole number from 0 to 1440.')
    }
    if (startTime !== undefined && !TIME_RE.test(startTime)) throw failure('invalid_params', 'Start must be HH:mm.')
    return mutate(d, (day) => {
      if (id.includes('#') && !day.manual.some((m) => m.id === id)) throw failure('invalid_params', 'Unknown entry.')
      const edit = { ...day.edits[id] }
      if (startTime !== undefined) edit.startTime = startTime
      if (minutes !== undefined) edit.minutes = minutes
      if (include !== undefined) edit.include = Boolean(include)
      if (description !== undefined) edit.description = String(description).slice(0, 4000)
      day.edits[id] = edit
    })
  })

  orca.panels.handle('day.add', async ({ date, key, startTime, minutes, description }) => {
    const d = checkDate(date)
    const k = String(key ?? '').trim().toUpperCase()
    if (!KEY_RE.test(k)) throw failure('invalid_params', `"${key}" is not a ticket key.`)
    if (!TIME_RE.test(startTime)) throw failure('invalid_params', 'Start must be HH:mm.')
    if (!(Number.isInteger(minutes) && minutes > 0 && minutes <= 1440)) {
      throw failure('invalid_params', 'Minutes must be a whole number from 1 to 1440.')
    }
    return mutate(d, (day) => {
      const n = Math.max(0, ...day.manual.filter((m) => m.key === k).map((m) => Number(m.id.split('#')[1]))) + 1
      const id = `${k}#${n}`
      day.manual.push({ id, key: k })
      day.edits[id] = { startTime, minutes, include: true, description: String(description ?? '').slice(0, 4000) }
    })
  })

  orca.panels.handle('day.remove', async ({ date, id: rawId }) => {
    const d = checkDate(date)
    const id = entryId(rawId)
    return mutate(d, (day) => {
      if (day.pushed[id]) throw failure('invalid_params', 'That entry was already pushed.')
      day.manual = day.manual.filter((m) => m.id !== id)
      delete day.edits[id]
    })
  })

  orca.panels.handle('day.assign', async ({ date, hash, context, key }) => {
    const d = checkDate(date)
    const k = String(key ?? '').trim().toUpperCase()
    if (k && !KEY_RE.test(k)) throw failure('invalid_params', `"${key}" is not a ticket key.`)
    return mutate(d, (day) => {
      if (typeof context === 'string') {
        if (!context || context.length > 500) throw failure('invalid_params', 'Unknown context.')
        day.assignedCtxAt ??= {}
        if (k) {
          day.assignedCtx[context] = k
          day.assignedCtxAt[context] = Date.now()
        } else {
          delete day.assignedCtx[context]
          delete day.assignedCtxAt[context]
        }
        return
      }
      if (!day.commits.some((c) => c.hash === hash)) throw failure('invalid_params', 'Unknown commit.')
      if (k) day.assigned[hash as string] = k
      else delete day.assigned[hash as string]
    })
  })

  orca.panels.handle('tickets.search', async ({ query }) => {
    const j = await jiraAccess(await config())
    if (!j) return []
    const q = String(query ?? '').trim().slice(0, 100)
    const words = q.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).slice(0, 6)
    if (!words.length) {
      return (await j.search('assignee = currentUser() ORDER BY updated DESC', 8).catch(() => [])).map((i) => ({ key: i.key, title: i.summary }))
    }
    const text = words.map((w) => `summary ~ "${w}*"`).join(' AND ')
    // A key that does not exist makes JQL fail, so it is its own query.
    const [byText, byKey] = await Promise.all([
      j.search(`${text} ORDER BY updated DESC`, 8).catch(() => []),
      KEY_RE.test(q.toUpperCase()) ? j.search(`key = "${q.toUpperCase()}"`, 1).catch(() => []) : []
    ])
    const seen = new Set<string>()
    return [...byKey, ...byText].filter((i) => !seen.has(i.key) && seen.add(i.key)).map((i) => ({ key: i.key, title: i.summary }))
  })

  /** The exact bodies a push of `date` sends, at each block's calendar time. Tempo needs numeric
   *  issue ids and your account id. */
  async function plan(c: Config, j: Jira | null, date: string, only?: string): Promise<PlannedWorklog[]> {
    if (!j) throw failure('invalid_params', 'No Jira connection: connect Jira in Orca, or enter a URL, email and token in Setup.')
    if (c.destination === 'jira') {
      if (!j.rest) {
        throw failure(
          'invalid_params',
          "Jira worklogs need a Jira API token (Orca's Jira connection can read issues but not write worklogs). Add one in Setup, or post to Tempo."
        )
      }
      return planWorklogs(await dayView(date, c, j), only).map((w) => ({ ...w, body: jiraWorklogBody(w) }))
    }
    if (!c.tempoToken) throw failure('invalid_params', 'Set the Tempo API token in Setup first.')
    const planned = planWorklogs(await dayView(date, c, j), only)
    const accountId = await j.accountId()
    const known = await lookup(j, 'key', planned.map((w) => w.key))
    return planned.map((w) => {
      const issue = known[w.key]
      if (!issue) throw failure('invalid_params', `${w.key} was not found in Jira.`)
      return { ...w, body: tempoWorklogBody(w, issue.id, accountId) }
    })
  }

  orca.panels.handle('push.preview', async ({ date, id }) => {
    const c = await config()
    return { destination: c.destination, worklogs: await plan(c, await jiraAccess(c), checkDate(date), id) }
  })

  orca.panels.handle('push.commit', async ({ date, id: only }) => {
    const d = checkDate(date)
    if (pushing) throw failure('conflict', 'A push is already running.')
    pushing = true
    try {
      const c = await config()
      const j = await jiraAccess(c)
      const worklogs = await plan(c, j, d, only)
      const send =
        c.destination === 'jira'
          ? (w: PlannedWorklog) => (j!.rest as NonNullable<Jira['rest']>).addWorklog(w)
          : (w: PlannedWorklog) =>
              tempoClient({ baseUrl: c.tempoBaseUrl, token: c.tempoToken as string }).addWorklog(
                w.body as Record<string, unknown>
              )
      const results: PushResult[] = []
      for (const w of worklogs) {
        try {
          const id = await send(w)
          // Recorded one by one: a later failure never loses an earlier success.
          await mutate(w.date, (day) => {
            day.pushed[w.id] = { id, at: Date.now(), destination: c.destination, seconds: w.seconds }
          })
          results.push({ key: w.key, ok: true, id })
        } catch (err) {
          results.push({ key: w.key, ok: false, error: (err as Error).message })
        }
      }
      tempoCache.delete(weekStart(d))
      return { results, day: await dayView(d, c, j) }
    } finally {
      pushing = false
    }
  })

  /** A worklog already in Tempo, found in the week cache (the panel has just shown it). */
  async function loggedById(c: Config, j: Jira | null, id: string): Promise<LoggedWorklog> {
    if (c.destination !== 'tempo' || !c.tempoToken || !j) {
      throw failure('invalid_params', 'Changing logged worklogs needs Tempo as the destination.')
    }
    for (const { logged } of tempoCache.values()) {
      const hit = logged.find((l) => l.id === id)
      if (hit) return hit
    }
    throw failure('invalid_params', 'That worklog is not in the week shown; refresh and try again.')
  }

  orca.panels.handle('logged.update', async ({ id, startTime, minutes, description }) => {
    if (startTime !== undefined && !TIME_RE.test(startTime)) throw failure('invalid_params', 'Start must be HH:mm.')
    if (minutes !== undefined && !(Number.isInteger(minutes) && minutes > 0 && minutes <= 1440)) {
      throw failure('invalid_params', 'Minutes must be a whole number from 1 to 1440.')
    }
    const c = await config()
    const j = await jiraAccess(c)
    const w = await loggedById(c, j, id)
    const seconds = (minutes ?? w.minutes) * 60
    const body: Record<string, unknown> = {
      ...tempoWorklogBody(
        { key: w.key ?? '', date: w.date, startTime: startTime ?? w.startTime, seconds, description: description ?? w.description },
        w.issueId,
        await j!.accountId()
      ),
      // Fully billable stays fully billable; otherwise keep the billable part, never above the time.
      billableSeconds: w.billableSeconds >= w.minutes * 60 ? seconds : Math.min(w.billableSeconds, seconds)
    }
    if (w.attributes.length) body.attributes = w.attributes
    await tempoClient({ baseUrl: c.tempoBaseUrl, token: c.tempoToken as string }).updateWorklog(id, body)
    tempoCache.delete(weekStart(w.date))
    orca.panels.post('day.changed', { date: w.date })
    return { ok: true as const }
  })

  orca.panels.handle('logged.delete', async ({ id }) => {
    const c = await config()
    const j = await jiraAccess(c)
    const w = await loggedById(c, j, id)
    await tempoClient({ baseUrl: c.tempoBaseUrl, token: c.tempoToken as string }).deleteWorklog(id)
    tempoCache.delete(weekStart(w.date))
    // If this plugin pushed it, the entry is a suggestion again (not lost behind "pushed").
    await mutate(w.date, (day) => {
      for (const [k, p] of Object.entries(day.pushed)) if (p.id === id) delete day.pushed[k]
    })
    return { ok: true as const }
  })

  orca.panels.handle('auth.test', async () => {
    try {
      orcaConn = undefined
      const c = await config()
      const j = await jiraAccess(c)
      if (!j) {
        return { ok: false, message: 'No Jira: connect Jira in Orca, or enter a URL, email and token in Setup.' }
      }
      let message =
        j.source === 'orca'
          ? `Jira: using Orca's connection to ${new URL(j.siteUrl).host}.`
          : `Jira: signed in as ${(await j.rest!.myself()).displayName}.`
      if (c.destination === 'jira' && !j.rest) {
        return { ok: false, message: `${message} Jira worklogs need a Jira API token.` }
      }
      if (c.destination === 'tempo') {
        if (!c.tempoToken) return { ok: false, message: `${message} Tempo: no token set.` }
        await tempoClient({ baseUrl: c.tempoBaseUrl, token: c.tempoToken }).ping()
        message += ' Tempo: token accepted.'
      }
      return { ok: true, message }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  })

  orca.commands.register('dismissReminder', async () => {
    await dismissAlert()
    return 'Reminder dismissed.'
  })

  // The calendar tab is an editor for a `.jdr-week` file, and Orca opens files of a workspace:
  // use the focused workspace (or the first local one), creating the empty file there once.
  orca.panels.handle('view.open', async () => {
    const { workspaces: rows } = await orca.host.call('workspace.list')
    const focused = (await orca.host.call('workspace.readContext').catch(() => null))?.workspaceId
    const ws = rows.find((w) => w.id === focused && w.hostId === 'local') ?? rows.find((w) => w.hostId === 'local')
    if (!ws) throw failure('invalid_params', 'No local workspace to open the calendar in.')
    const file = 'Jira Day Report.jdr-week'
    const path = join(ws.path, file)
    await access(path).catch(() => writeFile(path, ''))
    // Orca wants the path relative to the workspace root.
    await orca.host.call('editor.open', { workspaceId: ws.id, path: file })
    return { ok: true as const }
  })

  orca.panels.handle('alert.dismiss', async () => {
    await dismissAlert()
    return { ok: true as const }
  })

  orca.panels.handle('notify.test', async () =>
    orca.host.call('notifications.show', {
      title: 'Jira Day Report',
      body: 'Test notification: if you can read this, reminders will reach you.'
    })
  )

  orca.panels.handle('settings.status', async () => {
    const c = await config()
    let protection: 'os-keyring' | 'unavailable' | 'unknown' = 'unknown'
    try {
      protection = (await orca.host.call('secrets.protection')).status
    } catch {
      // Older Orca: leave it unknown.
    }
    const conn = await orcaJira()
    return {
      jiraBaseUrl: c.jiraBaseUrl,
      jiraEmail: c.jiraEmail,
      destination: c.destination,
      tempoBaseUrl: c.tempoBaseUrl,
      jiraToken: Boolean(c.jiraToken),
      tempoToken: Boolean(c.tempoToken),
      protection,
      reminderTime: c.reminderTime,
      workdayAlertHours: c.alertMinutes / 60,
      reminderRepeatMinutes: c.repeatMinutes,
      desktopNotify: c.desktopNotify,
      orcaJira: conn ? { siteUrl: conn.siteUrl, email: conn.email } : null
    }
  })

  void prune().catch(() => undefined)
  void tick()
  timer = setInterval(() => void tick(), POLL_MS)
  timer.unref?.()
  const safeNotify = (): void => void notify().catch((err) => orca.log(`notify failed: ${(err as Error).message}`))
  notifyTimer = setInterval(safeNotify, 60_000)
  notifyTimer.unref?.()
  safeNotify()
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
  if (notifyTimer) clearInterval(notifyTimer)
  timer = undefined
}
