// Jira Cloud and Tempo Cloud clients. Only the user's own hosts are contacted; tokens never
// reach logs or error messages.
import { offsetAt } from './core'

export type JiraConfig = { baseUrl: string; email: string; token: string }
export type TempoConfig = { baseUrl: string; token: string }
export type Fetch = typeof fetch
export type Worklog = {
  key: string
  date: string
  startTime: string
  seconds: number
  description: string
}

const TIMEOUT_MS = 20_000

export const trimUrl = (url: string): string => url.trim().replace(/\/+$/, '')

/** Jira v3 wants an ADF comment; a blank one is left out rather than sent empty. */
export function jiraWorklogBody(w: Worklog): Record<string, unknown> {
  const body: Record<string, unknown> = {
    timeSpentSeconds: w.seconds,
    started: `${w.date}T${w.startTime}:00.000${offsetAt(w.date, w.startTime)}`
  }
  if (w.description.trim()) {
    body.comment = {
      version: 1,
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: w.description.trim() }] }]
    }
  }
  return body
}

export function tempoWorklogBody(w: Worklog, issueId: string, accountId: string): Record<string, unknown> {
  return {
    issueId: Number(issueId),
    startDate: w.date,
    startTime: `${w.startTime}:00`,
    timeSpentSeconds: w.seconds,
    authorAccountId: accountId,
    description: w.description.trim()
  }
}

/** A readable reason, with the server's own message (e.g. a submitted Tempo period) appended. */
export function describeFailure(service: string, status: number, body: string): string {
  const hint: Record<number, string> = {
    400: 'the request was refused',
    401: 'the credentials were rejected: check the email and token',
    403: 'permission denied: you need Browse projects and Work on issues, and time tracking must be on',
    404: service === 'Tempo'
      ? 'not found: check the Tempo base URL (region) and that the issue exists'
      : 'not found: check the Jira base URL and the issue key',
    429: 'rate limited: try again in a minute'
  }
  let detail = ''
  try {
    const json = JSON.parse(body)
    const msgs = [
      ...(json.errorMessages ?? []),
      ...Object.values(json.errors ?? {}).map((e: any) => (typeof e === 'string' ? e : e?.message)),
      json.message
    ].filter((m) => typeof m === 'string' && m)
    detail = msgs.join('; ')
  } catch {
    detail = body.slice(0, 200)
  }
  return `${service} ${status}: ${hint[status] ?? 'request failed'}${detail ? ` (${detail})` : ''}`
}

async function call(
  service: string,
  f: Fetch,
  url: string,
  auth: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST'
): Promise<any> {
  let res: Response
  try {
    res = await f(url, {
      method,
      headers: {
        Authorization: auth,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
  } catch (err) {
    throw new Error(`${service}: could not reach ${new URL(url).host} (${(err as Error).message})`)
  }
  const text = await res.text()
  if (!res.ok) throw new Error(describeFailure(service, res.status, text))
  return text ? JSON.parse(text) : {}
}

export function jiraClient(cfg: JiraConfig, f: Fetch = fetch) {
  const base = trimUrl(cfg.baseUrl)
  const auth = `Basic ${Buffer.from(`${cfg.email}:${cfg.token}`).toString('base64')}`
  return {
    myself: async (): Promise<{ accountId: string; displayName: string }> =>
      call('Jira', f, `${base}/rest/api/3/myself`, auth),
    search: async (jql: string, limit: number): Promise<{ id: string; key: string; summary: string }[]> => {
      const r = await call('Jira', f, `${base}/rest/api/3/search/jql`, auth, {
        jql,
        fields: ['summary'],
        maxResults: limit
      })
      return (r.issues ?? []).map((i: any) => ({
        id: String(i.id),
        key: String(i.key),
        summary: String(i.fields?.summary ?? '')
      }))
    },
    addWorklog: async (w: Worklog): Promise<string> => {
      const r = await call(
        'Jira',
        f,
        `${base}/rest/api/3/issue/${encodeURIComponent(w.key)}/worklog`,
        auth,
        jiraWorklogBody(w)
      )
      return String(r.id)
    }
  }
}

export function tempoClient(cfg: TempoConfig, f: Fetch = fetch) {
  // Stored without `/4`; a pasted `.../4` is tolerated.
  const base = `${trimUrl(cfg.baseUrl).replace(/\/4$/, '')}/4`
  const auth = `Bearer ${cfg.token}`
  return {
    ping: async (): Promise<void> => {
      await call('Tempo', f, `${base}/work-attributes`, auth)
    },
    addWorklog: async (body: Record<string, unknown>): Promise<string> => {
      const r = await call('Tempo', f, `${base}/worklogs`, auth, body)
      return String(r.tempoWorklogId ?? r.id)
    },
    /** Replaces a worklog: Tempo wants the whole body again. */
    updateWorklog: async (id: string, body: Record<string, unknown>): Promise<void> => {
      await call('Tempo', f, `${base}/worklogs/${encodeURIComponent(id)}`, auth, body, 'PUT')
    },
    deleteWorklog: async (id: string): Promise<void> => {
      await call('Tempo', f, `${base}/worklogs/${encodeURIComponent(id)}`, auth, undefined, 'DELETE')
    },
    /** Your worklogs between two days, inclusive. */
    listWorklogs: async (
      accountId: string,
      from: string,
      to: string
    ): Promise<
      {
        id: string
        issueId: string
        date: string
        startTime: string
        seconds: number
        billableSeconds: number
        attributes: { key: string; value: string }[]
        description: string
      }[]
    > => {
      const q = `from=${from}&to=${to}&limit=1000`
      const r = await call('Tempo', f, `${base}/worklogs/user/${encodeURIComponent(accountId)}?${q}`, auth)
      return (r.results ?? []).map((w: any) => ({
        id: String(w.tempoWorklogId),
        issueId: String(w.issue?.id ?? ''),
        date: String(w.startDate),
        startTime: String(w.startTime ?? '09:00:00').slice(0, 5),
        seconds: Number(w.timeSpentSeconds) || 0,
        billableSeconds: Number(w.billableSeconds ?? w.timeSpentSeconds) || 0,
        attributes: (w.attributes?.values ?? []).map((a: any) => ({ key: String(a.key), value: String(a.value) })),
        description: String(w.description ?? '')
      }))
    }
  }
}
