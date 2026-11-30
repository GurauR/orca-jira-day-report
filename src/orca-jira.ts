// Orca's own Jira connection, through the `orca jira` CLI: site, account id and issue lookups
// without a second Jira token. It cannot write worklogs, so Jira-native pushes still need a token.
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'

export type Issue = { id: string; key: string; summary: string }
export type OrcaJiraConnection = { siteUrl: string; email: string; accountId: string }
export type Run = (args: string[]) => Promise<string>

function candidates(): string[] {
  const exe = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const app = dirname(process.execPath)
  // The CLI ships next to the app. A bare `orca` comes last: inside Orca's worker it can resolve
  // to the app executable itself, which is not the CLI.
  return [
    ...(process.env.ORCA_CLI_COMMAND ? [process.env.ORCA_CLI_COMMAND] : []),
    join(app, 'resources', 'bin', exe),
    join(app, '..', 'Resources', 'bin', exe),
    'orca'
  ]
}

/** The worker runs as Electron-in-Node mode; the CLI must not inherit that. */
function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

let found: string | undefined

/** Runs the first `orca` binary that exists; a missing one (ENOENT) tries the next. */
export const runOrca: Run = async (args) => {
  for (const bin of found ? [found] : candidates()) {
    try {
      const out = await new Promise<string>((resolve, reject) =>
        execFile(bin, args, { timeout: 30_000, windowsHide: true, maxBuffer: 8 << 20, env: cliEnv() }, (err, stdout) =>
          err && !stdout ? reject(err) : resolve(stdout)
        )
      )
      found = bin
      return out
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  throw new Error('The orca command line was not found.')
}

function parse(out: string): any {
  const json = JSON.parse(out)
  if (json.ok === false) throw new Error(json.error?.message ?? 'orca jira failed')
  return json.result
}

/** The active site of Orca's Jira connection, or null when Orca has none. */
export async function orcaJiraConnection(
  run: Run = runOrca,
  onError?: (message: string) => void
): Promise<OrcaJiraConnection | null> {
  try {
    const r = parse(await run(['jira', 'connection', '--json']))
    const site = r?.sites?.find((s: any) => s.id === r.activeSiteId) ?? r?.sites?.[0]
    if (!r?.connected || !site?.siteUrl) return null
    return {
      siteUrl: String(site.siteUrl).replace(/\/+$/, ''),
      email: String(site.email ?? r.viewer?.email ?? ''),
      accountId: String(site.accountId ?? r.viewer?.accountId ?? '')
    }
  } catch (err) {
    onError?.((err as Error).message)
    return null
  }
}

/** Issues matching a JQL query, through Orca's connection. */
export async function orcaJiraSearch(jql: string, limit: number, run: Run = runOrca): Promise<Issue[]> {
  const rows = parse(await run(['jira', 'search', jql, '--limit', String(limit), '--json']))
  return (Array.isArray(rows) ? rows : []).map((i: any) => ({
    id: String(i.id),
    key: String(i.key),
    summary: String(i.title ?? '')
  }))
}
