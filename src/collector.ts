// Reads today's own commits from every local Orca worktree with git (no shell string).
import { execFile } from 'node:child_process'
import { extractKey, type Commit, type KeyRules } from './core'

export type Worktree = { path: string; branch: string | null; name: string }
export type Exec = (args: string[], cwd: string) => Promise<string>

export const gitExec: Exec = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 15_000, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(stdout)
    )
  })

const emails = new Map<string, string>()

/**
 * Commits authored by the repo's `user.email` in [since, until), from HEAD of each
 * worktree. Worktrees of one repo share history, so a hash seen twice keeps the copy that has a
 * key. ponytail: two keyed branches holding the same commit -> first worktree wins.
 */
export async function collectCommits(
  worktrees: Worktree[],
  since: number,
  rules: KeyRules,
  exec: Exec = gitExec,
  until = Infinity
): Promise<Commit[]> {
  const byHash = new Map<string, Commit>()
  for (const wt of worktrees) {
    try {
      let email = emails.get(wt.path)
      if (email === undefined) {
        email = (await exec(['config', 'user.email'], wt.path)).trim()
        emails.set(wt.path, email)
      }
      if (!email) continue
      const out = await exec(
        [
          'log',
          'HEAD',
          `--since=${new Date(since).toISOString()}`,
          `--author=${email}`,
          '--fixed-strings',
          '-n',
          '1000',
          '--format=%H%x09%aI%x09%s'
        ],
        wt.path
      )
      for (const line of out.split('\n')) {
        const [hash, iso, ...rest] = line.split('\t')
        if (!hash || !iso) continue
        const ts = Date.parse(iso)
        // --since filters on committer date; a rebased old commit is not today's work.
        if (!(ts >= since && ts < until)) continue
        const subject = rest.join('\t').trim()
        const commit = { hash, ts, subject, repo: wt.name, key: extractKey(rules, subject, wt.branch) }
        const seen = byHash.get(hash)
        if (!seen || (!seen.key && commit.key)) byHash.set(hash, commit)
      }
    } catch {
      // Not a git repo, git missing or the folder is gone: skip it, keep the others.
    }
  }
  return [...byHash.values()]
}
