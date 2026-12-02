// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

export type CommitView = { hash: string; ts: number; subject: string; repo: string }

export type EntryView = {
  /** The ticket key, or `KEY#n` for an entry added by hand: a ticket can have several per day. */
  id: string
  key: string
  title: string | null
  /** Raw estimate, before rounding and edits. */
  estimatedMinutes: number
  /** What will be pushed: the edit, or the rounded estimate; once pushed, what was sent. */
  minutes: number
  /** HH:mm where the block sits and the worklog starts: an edit, or when the work began. */
  startTime: string
  include: boolean
  description: string
  commits: CommitView[]
  /** Contexts without a ticket whose time was assigned to this entry. */
  /** Stretches of no-ticket time given to this ticket (`from`: ms). */
  contexts: { label: string; from: number }[]
  pushed: { id: string; at: number; destination: string; seconds?: number } | null
}

export type DayView = {
  date: string
  entries: EntryView[]
  unassigned: CommitView[]
  /** Time in a workspace with no ticket key (`project · branch`), not pushable until assigned. */
  contexts: { label: string; minutes: number; startTime: string; from: number; to: number }[]
  totalMinutes: number
  destination: 'jira' | 'tempo'
  jiraBaseUrl: string
  configured: boolean
}

/** A worklog already in Tempo (read-only), whoever made it. */
export type LoggedWorklog = {
  id: string
  issueId: string
  date: string
  key: string | null
  title: string | null
  startTime: string
  minutes: number
  description: string
  /** Kept so an edit sends them back unchanged: a Tempo PUT replaces the whole worklog. */
  billableSeconds: number
  attributes: { key: string; value: string }[]
}

export type WeekView = {
  /** Monday, YYYY-MM-DD. */
  start: string
  today: string
  /** Monday to Sunday. */
  days: DayView[]
  /** Tempo worklogs of the week; null when Tempo is not the destination or not set up. */
  logged: LoggedWorklog[] | null
  loggedError: string | null
  targetMinutes: number
  destination: 'jira' | 'tempo'
  jiraBaseUrl: string
  configured: boolean
  /** Where Jira lookups come from: Orca's own connection, the plugin settings, or nowhere. */
  jiraSource: 'orca' | 'settings' | null
  /** Today's reminder or full-day alert, until dismissed. */
  alert: { title: string; body: string } | null
}

export type PlannedWorklog = {
  id: string
  key: string
  date: string
  startTime: string
  seconds: number
  description: string
  /** The exact JSON body that will be sent. */
  body: unknown
}

export type PushResult = { key: string; ok: boolean; id?: string; error?: string }

export type SetupStatus = {
  jiraBaseUrl: string
  jiraEmail: string
  destination: 'jira' | 'tempo'
  tempoBaseUrl: string
  jiraToken: boolean
  tempoToken: boolean
  protection: 'os-keyring' | 'unavailable' | 'unknown'
  reminderTime: string
  /** Hours after the first tracked work for the full-day notification; 0 = off. */
  workdayAlertHours: number
  /** Repeat the reminder this often while something waits to be pushed; 0 = once. */
  reminderRepeatMinutes: number
  desktopNotify: boolean
  /** Orca's own Jira connection, when it has one. */
  orcaJira: { siteUrl: string; email: string } | null
}

declare module 'orca' {
  interface PluginRequests {
    /** A week (default: this one); `refresh` re-reads git for it and Tempo. */
    'week.get': { input: { start?: string; refresh?: boolean; skipLogged?: boolean } | undefined; output: WeekView }
    'week.logged': {
      input: { start: string; refresh?: boolean }
      output: { logged: LoggedWorklog[] | null; loggedError: string | null }
    }
    /** Edits one entry of a day by `id` (a ticket key, also one not detected, or a manual entry id). */
    'day.update': {
      input: { date: string; id: string; minutes?: number; include?: boolean; description?: string; startTime?: string }
      output: DayView
    }
    /** Adds an entry by hand: the same ticket can have several in a day. */
    'day.add': { input: { date: string; key: string; startTime: string; minutes: number; description?: string }; output: DayView }
    /** Removes a manual entry that was not pushed yet. */
    'day.remove': { input: { date: string; id: string }; output: DayView }
    /** Deletes a detected entry (`id`) or a no-ticket stretch (`context` + `from`) from the day. */
    'day.delete': { input: { date: string; id?: string; context?: string; from?: number }; output: DayView }
    /** Gives a commit (`hash`) or one stretch of a context's time (`context`, `from`, `to` in ms) a ticket key; an empty key removes it. */
    'day.assign': { input: { date: string; hash?: string; context?: string; from?: number; to?: number; key: string }; output: DayView }
    /** Jira issues for the ticket autocomplete: by key or words from the title; no query = yours. */
    'tickets.search': { input: { query: string }; output: { key: string; title: string }[] }
    /** What a push of that day would send; sends nothing. */
    'push.preview': {
      input: { date: string; id?: string }
      output: { destination: 'jira' | 'tempo'; worklogs: PlannedWorklog[] }
    }
    /** Sends that day's worklogs (only the entry `id` if given); an entry already pushed is never sent again. */
    'push.commit': { input: { date: string; id?: string }; output: { results: PushResult[]; day: DayView } }
    /** Changes a worklog already in Tempo (time, length, description). */
    'logged.update': {
      input: { id: string; startTime?: string; minutes?: number; description?: string }
      output: { ok: true }
    }
    /** Deletes a worklog from Tempo. */
    'logged.delete': { input: { id: string }; output: { ok: true } }
    /** Clears today's alert from the status bar and the calendar. */
    'alert.dismiss': { output: { ok: true } }
    /** Shows a test notification; `delivered` is what Orca reports. */
    'notify.test': { output: { delivered: boolean } }
    /** Checks the Jira side (Orca's connection or the token) and Tempo when it is the destination. */
    'auth.test': { output: { ok: boolean; message: string } }
    'settings.status': { output: SetupStatus }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after a day changes; the panel reloads its week. */
    'day.changed': { date: string }
  }
}
