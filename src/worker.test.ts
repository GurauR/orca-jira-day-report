// Runs src/worker.ts's activate(orca) over a mock host, with fetch and Orca's Jira CLI stubbed.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { localDate, quarterClock, weekStart } from './core'
import * as main from './worker'

const now = Date.now()
const today = localDate(now)
// ponytail: fails if run in the first 40 minutes after midnight (the commit would be yesterday).
const earlier = now - 40 * 60_000

function day(commits: { hash: string; ts: number; key: string; subject: string; repo: string }[]) {
  return { date: today, commits, focus: [], agents: [], edits: {}, assigned: {}, pushed: {} }
}

const w2 = {
  id: 'w2', kind: 'worktree', name: 'b', path: '/nowhere', branch: 'BB-2-agent', hostId: 'remote:x',
  status: { state: 'inactive', unread: false, terminalCount: 1, lastActivityAt: now - 10 * 60_000 }
}

function stubFetch(handler: (url: string, init: any) => unknown) {
  const real = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (url: string, init: any) => {
    urls.push(`${init?.method ?? 'GET'} ${url}`)
    return new Response(JSON.stringify(handler(String(url), init)), { status: 200 })
  }) as typeof fetch
  return { urls, restore: () => (globalThis.fetch = real) }
}

test('Jira settings: edits survive a recollect, a push happens once, agent work is counted', async () => {
  main.deps.orcaJiraConnection = async () => null
  const net = stubFetch((url) => (url.includes('/worklog') ? { id: '1' } : {}))
  const worker = await mountWorker(main, {
    host: mockHost({
      results: { 'workspace.list': { workspaces: [w2], truncated: false } },
      storage: {
        [`day:${today}`]: day([{ hash: 'h1', ts: earlier, key: 'AA-1', subject: 'AA-1 do it', repo: 'r' }]),
        titles: { 'AA-1': { id: '100', summary: 'Do it' }, 'BB-2': { id: '200', summary: 'Agent' } }
      },
      settings: { jiraBaseUrl: 'https://x.atlassian.net', jiraEmail: 'me@x.io', destination: 'jira' },
      secrets: { jiraToken: 'tok' }
    })
  })
  try {
    let week = await worker.request('week.get')
    assert.equal(week.start, weekStart(today))
    assert.equal(week.days.length, 7)
    assert.equal(week.jiraSource, 'settings')
    assert.equal(week.logged, null)
    let d = week.days.find((x) => x.date === today)!
    assert.deepEqual(d.entries.map((e) => [e.key, e.title, e.minutes]), [['AA-1', 'Do it', 60]])

    await worker.request('day.update', { date: today, id: 'aa-1', minutes: 90, description: 'mine' })
    week = await worker.request('week.get', { refresh: true })
    d = week.days.find((x) => x.date === today)!
    assert.equal(d.entries[0].minutes, 90)
    assert.equal(d.entries[0].description, 'mine')

    await assert.rejects(worker.request('day.update', { date: today, id: 'nope', minutes: 1 }))
    await assert.rejects(worker.request('day.update', { date: '2999-01-01', id: 'AA-1', minutes: 1 }))

    const preview = await worker.request('push.preview', { date: today })
    assert.equal(preview.worklogs.length, 1)
    assert.equal((preview.worklogs[0].body as any).timeSpentSeconds, 5400)
    assert.equal(net.urls.length, 0, 'preview sends nothing')

    const first = await worker.request('push.commit', { date: today })
    assert.deepEqual(first.results, [{ key: 'AA-1', ok: true, id: '1' }])
    assert.deepEqual(net.urls, ['POST https://x.atlassian.net/rest/api/3/issue/AA-1/worklog'])
    const second = await worker.request('push.commit', { date: today })
    assert.deepEqual(second.results, [])
    assert.equal(net.urls.length, 1, 'never pushed twice')

    // The same ticket can have several worklogs in a day, each pushed once.
    await worker.request('day.add', { date: today, key: 'aa-1', startTime: '09:00', minutes: 30 })
    await worker.request('day.add', { date: today, key: 'AA-1', startTime: '14:00', minutes: 45 })
    d = (await worker.request('week.get')).days.find((x) => x.date === today)!
    assert.deepEqual(d.entries.map((e) => e.id), ['AA-1', 'AA-1#1', 'AA-1#2'])
    const third = await worker.request('push.commit', { date: today })
    assert.deepEqual(third.results.map((r) => r.ok), [true, true])
    assert.equal(net.urls.length, 3)
    await assert.rejects(worker.request('day.remove', { date: today, id: 'AA-1#1' }), /already pushed/)

    await worker.emit('agent.status.changed', {
      workspaceId: null, workspaceListId: 'w2', paneKey: 'p1', state: 'working', receivedAt: now - 120 * 60_000
    })
    await worker.emit('agent.status.changed', {
      workspaceId: null, workspaceListId: 'w2', paneKey: 'p1', state: 'done', receivedAt: now - 105 * 60_000
    })
    // An agent whose "done" never arrives is closed at its workspace's last activity.
    await worker.emit('agent.status.changed', {
      workspaceId: null, workspaceListId: 'w2', paneKey: 'p2', state: 'working', receivedAt: now - 15 * 60_000
    })
    week = await worker.request('week.get', { refresh: true })
    const spans = (worker.host.data().storage as any)[`day:${today}`].agents
    assert.equal(spans.find((a: any) => a.pane === 'p2').end, now - 10 * 60_000)
    d = week.days.find((x) => x.date === today)!
    // p1's 15 min run, before you showed up; p2 ran while you were on AA-1, so it adds nothing.
    assert.equal(d.entries.find((e) => e.key === 'BB-2')?.estimatedMinutes, 15)
    // A pushed entry keeps showing what was sent, however the estimate grows.
    assert.equal(d.entries.find((e) => e.key === 'AA-1')?.minutes, 90)

    assert.ok(worker.posts.some((p) => p.event === 'day.changed'))
    assert.deepEqual(worker.refusals, [])
    assert.ok(!worker.logs.some((l) => l.includes('tok')), 'no token in logs')
  } finally {
    net.restore()
    await worker.deactivate()
  }
})

test("Tempo with Orca's Jira connection: no Jira token, logged worklogs, push after them", async () => {
  const jql: string[] = []
  main.deps.orcaJiraConnection = async () => ({ siteUrl: 'https://o.atlassian.net', email: 'me@o.io', accountId: 'acc-1' })
  main.deps.orcaJiraSearch = async (q) => {
    jql.push(q)
    return [
      { id: '100', key: 'AA-1', summary: 'Do it' },
      { id: '300', key: 'CC-3', summary: 'By hand' }
    ]
  }
  const posted: any[] = []
  const net = stubFetch((url, init) => {
    if (init?.method === 'POST') {
      posted.push(JSON.parse(init.body))
      return { tempoWorklogId: 77 }
    }
    return {
      results: [
        { tempoWorklogId: 5, issue: { id: '300' }, startDate: today, startTime: '09:00:00', timeSpentSeconds: 7200, description: 'meeting' }
      ]
    }
  })
  const worker = await mountWorker(main, {
    host: mockHost({
      results: { 'workspace.list': { workspaces: [], truncated: false } },
      storage: { [`day:${today}`]: day([{ hash: 'h1', ts: earlier, key: 'AA-1', subject: 'AA-1 do it', repo: 'r' }]) },
      settings: { destination: 'tempo' },
      secrets: { tempoToken: 'tt' }
    })
  })
  try {
    const week = await worker.request('week.get')
    assert.equal(week.jiraSource, 'orca')
    assert.equal(week.configured, true)
    assert.equal(week.jiraBaseUrl, 'https://o.atlassian.net')
    assert.deepEqual(week.logged?.map((l) => [l.key, l.minutes, l.startTime]), [['CC-3', 120, '09:00']])
    assert.ok(net.urls.some((u) => u.includes('/4/worklogs/user/acc-1?from=')))

    const r = await worker.request('push.commit', { date: today })
    assert.deepEqual(r.results, [{ key: 'AA-1', ok: true, id: '77' }])
    // 15 min lead + 40 min until the focus switch Orca sends on subscribe, rounded to 1h.
    assert.deepEqual(posted, [
      { issueId: 100, startDate: today, startTime: `${quarterClock(earlier - 15 * 60_000)}:00`, timeSpentSeconds: 3600, authorAccountId: 'acc-1', description: 'do it' }
    ])
    assert.ok(jql.some((q) => q.startsWith('id in (300')), 'Tempo issue ids are turned into keys')

    const status = await worker.request('settings.status')
    assert.deepEqual(status.orcaJira, { siteUrl: 'https://o.atlassian.net', email: 'me@o.io' })
    const auth = await worker.request('auth.test')
    assert.equal(auth.ok, true)
  } finally {
    net.restore()
    await worker.deactivate()
  }
})

test('ticket suggestions: by words, by exact key, and yours when empty', async () => {
  main.deps.orcaJiraConnection = async () => ({ siteUrl: 'https://o.atlassian.net', email: 'me@o.io', accountId: 'acc-1' })
  const jql: string[] = []
  main.deps.orcaJiraSearch = async (q) => {
    jql.push(q)
    return q.startsWith('key =') ? [{ id: '1', key: 'AA-1', summary: 'Exact' }] : [{ id: '1', key: 'AA-1', summary: 'Exact' }, { id: '2', key: 'AA-2', summary: 'Other' }]
  }
  const worker = await mountWorker(main, { host: mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } }) })
  try {
    assert.deepEqual(await worker.request('tickets.search', { query: 'aa-1' }), [{ key: 'AA-1', title: 'Exact' }, { key: 'AA-2', title: 'Other' }])
    assert.ok(jql.includes('key = "AA-1"'))
    await worker.request('tickets.search', { query: 'fix "login' })
    assert.ok(jql.includes('summary ~ "fix*" AND summary ~ "login*" ORDER BY updated DESC'), 'quotes are stripped, every word is a prefix')
    jql.length = 0
    await worker.request('tickets.search', { query: 'aa-' })
    assert.ok(jql.includes('project = "AA" ORDER BY updated DESC'), 'a partial key scans its project')
    await worker.request('tickets.search', { query: '' })
    assert.ok(jql.includes('assignee = currentUser() ORDER BY updated DESC'))
  } finally {
    await worker.deactivate()
  }
})

test('a Tempo worklog can be moved, resized and deleted', async () => {
  main.deps.orcaJiraConnection = async () => ({ siteUrl: 'https://o.atlassian.net', email: 'me@o.io', accountId: 'acc-1' })
  main.deps.orcaJiraSearch = async () => [{ id: '300', key: 'CC-3', summary: 'By hand' }]
  const sent: string[] = []
  const bodies: any[] = []
  const net = stubFetch((url, init) => {
    if (init?.method && init.method !== 'GET') {
      sent.push(`${init.method} ${url}`)
      if (init.body) bodies.push(JSON.parse(init.body))
      return {}
    }
    return {
      results: [
        {
          tempoWorklogId: 5, issue: { id: '300' }, startDate: today, startTime: '09:00:00', timeSpentSeconds: 7200,
          billableSeconds: 7200, description: 'meeting', attributes: { values: [{ key: '_Account_', value: 'X1' }] }
        },
        { tempoWorklogId: 6, issue: { id: '300' }, startDate: today, startTime: '12:00:00', timeSpentSeconds: 3600, billableSeconds: 0, description: 'internal' }
      ]
    }
  })
  const worker = await mountWorker(main, {
    host: mockHost({
      results: { 'workspace.list': { workspaces: [], truncated: false } },
      storage: {
        [`day:${today}`]: {
          ...day([{ hash: 'h1', ts: earlier, key: 'CC-3', subject: 'CC-3 x', repo: 'r' }]),
          pushed: { 'CC-3': { id: '5', at: 1, destination: 'tempo', seconds: 7200 } }
        }
      },
      settings: { destination: 'tempo' },
      secrets: { tempoToken: 'tt' }
    })
  })
  try {
    await worker.request('week.get')
    await worker.request('logged.update', { id: '5', startTime: '10:15', minutes: 90 })
    assert.deepEqual(bodies[0], {
      issueId: 300, startDate: today, startTime: '10:15:00', timeSpentSeconds: 5400, authorAccountId: 'acc-1', description: 'meeting',
      billableSeconds: 5400, attributes: [{ key: '_Account_', value: 'X1' }]
    }, 'fully billable follows the new length; attributes are sent back')
    await worker.request('week.get') // the panel reloads after each change
    await worker.request('logged.update', { id: '6', minutes: 30 })
    assert.equal(bodies[1].billableSeconds, 0, 'a non-billable worklog stays non-billable')
    assert.equal('attributes' in bodies[1], false)
    await assert.rejects(worker.request('logged.update', { id: '5', startTime: '25:00' }))
    await worker.request('week.get')
    await worker.request('logged.delete', { id: '5' })
    assert.deepEqual(sent, [
      'PUT https://api.tempo.io/4/worklogs/5',
      'PUT https://api.tempo.io/4/worklogs/6',
      'DELETE https://api.tempo.io/4/worklogs/5'
    ])
    const after = await worker.request('week.get')
    const cc = after.days.find((x) => x.date === today)!.entries.find((e) => e.key === 'CC-3')
    assert.equal(cc?.pushed, null, 'deleting a pushed worklog makes it a suggestion again')
    await assert.rejects(worker.request('logged.delete', { id: 'nope' }))
  } finally {
    net.restore()
    await worker.deactivate()
  }
})

test('a due reminder shows in the status bar and the calendar until dismissed', async () => {
  main.deps.orcaJiraConnection = async () => null
  const isWeekday = new Date().getDay() >= 1 && new Date().getDay() <= 5
  const host = mockHost({
    results: { 'workspace.list': { workspaces: [], truncated: false }, 'notifications.show': { delivered: true } },
    settings: { reminderTime: '00:00' }
  })
  const worker = await mountWorker(main, { host })
  try {
    await new Promise((r) => setTimeout(r, 100)) // the check that runs on start
    const week = await worker.request('week.get')
    if (isWeekday) {
      assert.equal(week.alert?.title, 'Log your hours')
      const bar = host.callsOf('statusBar.update').at(-1) as any
      assert.deepEqual([bar.text, bar.tone, bar.icon], ['Log your hours', 'warning', 'bell'])
      assert.equal(host.callsOf('notifications.show').length, 0, 'no desktop notification unless asked')
      assert.equal(await worker.command('dismissReminder'), 'Reminder dismissed.')
      assert.equal((await worker.request('week.get')).alert, null)
      assert.equal((host.callsOf('statusBar.update').at(-1) as any).icon, 'calendar')
    } else {
      assert.equal(week.alert, null, 'no reminder at the weekend')
    }
  } finally {
    await worker.deactivate()
  }
})
