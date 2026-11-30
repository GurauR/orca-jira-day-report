import { assert, test } from 'orca/testing'
import { describeFailure, jiraClient, jiraWorklogBody, tempoClient, tempoWorklogBody } from './remote'

const w = { key: 'ABC-1', date: '2026-11-30', startTime: '09:15', seconds: 5400, description: ' fix it ' }

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: any }[] = []
  const f = (async (url: string, init: any) => {
    calls.push({ url, init })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { f, calls }
}

test('Jira body: started without a colon in the offset, ADF comment, none when blank', () => {
  const body = jiraWorklogBody(w) as any
  assert.equal(body.timeSpentSeconds, 5400)
  assert.match(body.started, /^2026-11-30T09:15:00\.000[+-]\d{4}$/)
  assert.deepEqual(body.comment.content[0].content[0], { type: 'text', text: 'fix it' })
  assert.equal('comment' in jiraWorklogBody({ ...w, description: '  ' }), false)
})

test('Tempo body uses the numeric issue id and account id', () => {
  assert.deepEqual(tempoWorklogBody(w, '10042', '712020:abc'), {
    issueId: 10042,
    startDate: '2026-11-30',
    startTime: '09:15:00',
    timeSpentSeconds: 5400,
    authorAccountId: '712020:abc',
    description: 'fix it'
  })
})

test('Jira client posts to the issue worklog with Basic auth', async () => {
  const { f, calls } = fakeFetch(201, { id: '777' })
  const id = await jiraClient({ baseUrl: 'https://x.atlassian.net/', email: 'a@b.c', token: 't' }, f).addWorklog(w)
  assert.equal(id, '777')
  assert.equal(calls[0].url, 'https://x.atlassian.net/rest/api/3/issue/ABC-1/worklog')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, `Basic ${Buffer.from('a@b.c:t').toString('base64')}`)
})

test('Tempo client appends /4 once and returns the Tempo id', async () => {
  const { f, calls } = fakeFetch(200, { tempoWorklogId: 55 })
  assert.equal(await tempoClient({ baseUrl: 'https://api.tempo.io/4', token: 'k' }, f).addWorklog({}), '55')
  assert.equal(calls[0].url, 'https://api.tempo.io/4/worklogs')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k')
})

test('failures read well and carry the server message, never the token', async () => {
  const { f } = fakeFetch(400, { errors: [{ message: 'Period is closed' }] })
  await assert.rejects(
    tempoClient({ baseUrl: 'https://api.tempo.io', token: 'secret-token' }, f).addWorklog({}),
    (err: unknown) => /Tempo 400.*Period is closed/.test((err as Error).message) && !/secret-token/.test((err as Error).message)
  )
  assert.match(describeFailure('Jira', 401, ''), /credentials were rejected/)
  assert.match(describeFailure('Jira', 404, '{"errorMessages":["Issue does not exist"]}'), /Issue does not exist/)
})

test('Jira search and the Tempo week read', async () => {
  const j = fakeFetch(200, { issues: [{ id: '1', key: 'AB-1', fields: { summary: 'S' } }] })
  assert.deepEqual(await jiraClient({ baseUrl: 'https://x', email: 'e', token: 't' }, j.f).search('key in (AB-1)', 5), [
    { id: '1', key: 'AB-1', summary: 'S' }
  ])
  assert.equal(j.calls[0].url, 'https://x/rest/api/3/search/jql')
  const t = fakeFetch(200, {
    results: [{ tempoWorklogId: 9, issue: { id: '1' }, startDate: '2026-11-30', startTime: '10:15:00', timeSpentSeconds: 1800, description: 'd' }]
  })
  assert.deepEqual(await tempoClient({ baseUrl: 'https://api.tempo.io', token: 'k' }, t.f).listWorklogs('a:1', '2026-11-30', '2026-12-06'), [
    { id: '9', issueId: '1', date: '2026-11-30', startTime: '10:15', seconds: 1800, billableSeconds: 1800, attributes: [], description: 'd' }
  ])
  assert.equal(t.calls[0].url, 'https://api.tempo.io/4/worklogs/user/a%3A1?from=2026-11-30&to=2026-12-06&limit=1000')
})
