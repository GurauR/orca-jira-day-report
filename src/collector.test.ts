import { assert, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectCommits } from './collector'
import { dayStart, keyRules } from './core'

test('reads own commits of today from each worktree, once per hash', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jdr-'))
  const repo = join(root, 'main')
  const wt = join(root, 'wt')
  const git = (cwd: string, args: string[], date?: string, email = 'me@example.com'): void => {
    execFileSync('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Me',
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: 'Me',
        GIT_COMMITTER_EMAIL: email,
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {})
      },
      stdio: 'ignore'
    })
  }
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    git(repo, ['config', 'user.email', 'me@example.com'])
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'old work'], '2026-11-29T15:00:00')
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'ABC-1 first'], '2026-11-30T10:00:00')
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'someone else'], '2026-11-30T10:30:00', 'other@example.com')
    git(repo, ['worktree', 'add', '-q', '-b', 'XYZ-9-feature', wt])
    git(wt, ['commit', '-q', '--allow-empty', '-m', 'no key in subject'], '2026-11-30T11:00:00')

    const commits = await collectCommits(
      [
        { path: repo, branch: 'main', name: 'main' },
        { path: wt, branch: 'XYZ-9-feature', name: 'wt' },
        { path: join(root, 'gone'), branch: null, name: 'gone' }
      ],
      dayStart('2026-11-30'),
      keyRules(undefined, '')
    )
    const got = commits.map((c) => [c.subject, c.key]).sort()
    assert.deepEqual(got, [
      ['ABC-1 first', 'ABC-1'],
      ['no key in subject', 'XYZ-9']
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
