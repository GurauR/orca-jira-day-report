import { assert, test } from 'orca/testing'
import { orcaJiraConnection, orcaJiraSearch } from './orca-jira'

test("reads Orca's Jira connection and searches through the CLI", async () => {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'connection') {
      return JSON.stringify({
        ok: true,
        result: {
          connected: true, activeSiteId: 's2',
          sites: [
            { id: 's1', siteUrl: 'https://a.atlassian.net', email: 'a@a', accountId: 'x' },
            { id: 's2', siteUrl: 'https://b.atlassian.net/', email: 'b@b', accountId: 'y' }
          ]
        }
      })
    }
    return JSON.stringify({ ok: true, result: [{ id: '7', key: 'AB-1', title: 'T' }] })
  }
  assert.deepEqual(await orcaJiraConnection(run), { siteUrl: 'https://b.atlassian.net', email: 'b@b', accountId: 'y' })
  assert.deepEqual(await orcaJiraSearch('key in (AB-1)', 3, run), [{ id: '7', key: 'AB-1', summary: 'T' }])
  assert.deepEqual(calls[1], ['jira', 'search', 'key in (AB-1)', '--limit', '3', '--json'])
  assert.equal(await orcaJiraConnection(async () => JSON.stringify({ ok: true, result: { connected: false, sites: [] } })), null)
  assert.equal(await orcaJiraConnection(async () => { throw new Error('ENOENT') }), null)
})
