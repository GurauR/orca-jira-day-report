# Jira Day Report

An Orca plugin that works out, during the day, which tickets you worked on and how long, then
posts an editable report as worklogs, to Jira or Tempo. You don't track anything by hand.

## How it works

The worker collects three signals for today. Every 5 minutes it also re-reads git.

- **Commits.** It reads your own commits in every local Orca worktree, using
  `git log HEAD --author=<user.email> --since=<local midnight>`.
- **Focus.** It notes which worktree you focus in Orca.
- **Agents.** It records when an agent in a worktree is working.

### Ticket keys

The key comes from the commit subject, or else from the branch name (`ABC-123-some-feature`).
You can change the pattern and the project allowlist in Orca Settings.

### How time is estimated

Every signal of the day goes on one timeline, and each moment belongs to at most one ticket, in
this order:

1. **Commits** claim the time since your previous commit or focus switch.
2. **You** are on the ticket of your last commit or focus switch until the next one. A worktree you
   leave within 2 minutes doesn't count.
3. **Agents** get only the time you aren't present for. Agents running at the same time share it
   evenly.

**Long gaps** count as breaks. After a silence longer than the idle threshold (90 min by default),
only 15 minutes are counted: before the next commit, or after the last focus switch.
- **Rounding** happens at the end. Totals round to 15 minutes by default.

The result is a draft.

### The week calendar

A calendar laid out like Tempo's, by hour. It opens in two places:

- **Sidebar panel:** the **Jira Day Report** panel shows one day at a time while the sidebar is
  narrow, and the whole week once it is wide.
- **Full-width tab:** in the tab bar's **+** menu, choose **Jira Day Report: week calendar**.
  The tab's file content is not used.

How it reads:

- **Filled blue blocks** are worklogs already in Tempo, including ones you made by hand. With
  Jira as the destination, they are the worklogs this plugin pushed.
- **Dashed amber blocks** are suggestions. Each one starts when the work on that ticket began
  that day.
- **Faint blocks** are suggestions you left out of the push.
- **Grey dashed blocks** are time in a workspace with no ticket key, for example a chat on
  `master` ("Worked on fairmatserver in branch master"). They aren't pushed. Click one and give it
  a ticket: its time joins that ticket's suggestion for the day, which you can undo from the
  ticket.
- **Day totals** turn green at your hours per day (8 by default). The red line is the current
  time.

What you can do:

- **Move and resize:** drag a block to move it, or drag its bottom edge to resize it. Both snap to
  15 minutes.
- **Edit a suggestion:** click it to change its start, hours or description, or to leave it out.
- **Edit a Tempo worklog:** click it to change it or delete it. Moving or resizing one asks
  **Save to Tempo** first, and deleting needs a second click. Nothing in Tempo changes without
  that confirmation.
- **Work with a day:** click a day's header to see its commits without a ticket, copy its report,
  or **Review and push** its suggestions.
- **Change week:** use ◀ and ▶. Past weeks are rebuilt from git. Focus and agent signals exist
  only from the day the plugin was installed.

**Review and push** shows the exact request bodies first and sends nothing until you confirm. An
entry that has been pushed is never pushed again.

## Reminders

Reminders show inside Orca:

- **Status bar:** the item turns amber with a bell ("Log your hours"). Hover over it for the
  details, and click it to dismiss.
- **Calendar:** a banner appears at the top, with a Dismiss button.
- **Desktop:** you can also get a Windows or macOS notification. Turn on "Also show desktop
  notifications".

Set these in the calendar's ⚙ Setup or in Orca Settings:

- **Remind me to log hours at:** on weekdays at this time (for example `18:00`), one
  notification tells you how much is waiting to be pushed. Leave it empty to turn it off. If Orca
  starts after that time, the reminder comes when it starts. Changing the time sets a new
  reminder for today.
- **Remind again every (minutes):** after the first reminder, it comes back this often (30 by
  default) while today still has hours waiting to be pushed. It stops once everything is pushed
  or left out. Dismissing it only clears it until the next repeat. Set `0` for a single reminder.
- **Notify this many hours after my first work:** one notification this long after your first
  tracked work of the day began. The default is 9 (8 hours of work plus a 1-hour break). For
  example, if your first block started at 09:12, it comes at 18:12. Set it to `0` to turn it off.

The full-day notification comes at most once a day.

## Setup

1. Install the plugin and open the **Jira Day Report** panel in the right sidebar.
2. **Jira:** if Jira is connected in Orca, the plugin uses that connection for ticket titles,
   issue ids and your account id. You need no extra Jira setup. Otherwise, or to use a different
   account, open **Use a different Jira account** and enter your Jira Cloud URL, email and an API
   token. To create the token, go to
   <https://id.atlassian.com/manage-profile/security/api-tokens>.
3. Choose where worklogs go:
   - **Tempo.** In Tempo, go to **Settings → API integration → New token** and paste the token.
     With Orca's Jira connection, this is the only token you need. The Tempo API URL defaults to
     `https://api.tempo.io`, which works for every region. You can set `https://api.eu.tempo.io`
     or `https://api.us.tempo.io` in Orca Settings.
   - **Jira (native worklog).** This needs a Jira API token even with Orca's connection, because
     Orca's connection can read issues but not write worklogs. You need *Browse projects* and
     *Work on issues* permissions, and time tracking must be on.
4. Press **Test connection**.

Tokens are stored in Orca's encrypted plugin secrets, backed by the OS key store. They are never
shown again or logged. On a system without an OS key store, Orca cannot save them.

In Orca Settings → Jira Day Report you can change the rounding step, the idle threshold, the key
pattern and the project allowlist. Set the allowlist (for example `ABC, XYZ`) to drop false matches
such as `UTF-8`.

## Privacy

- The plugin contacts only your Jira and Tempo hosts, directly or through Orca's own `orca jira`
  command. It has no telemetry or analytics.
- Commit subjects stay in the plugin's local storage. They are sent only as the worklog
  description you review before pushing.
- Nothing is written to logs about your commits or tokens.
- Day data older than 90 days is deleted.

## Limits

- Supports Jira Cloud and Tempo Cloud only, not Server or Data Center.
- Reads local worktrees only, not SSH or WSL.
- Time is an estimate: review it before you push.
- Pushing into a Tempo period that is already submitted or approved fails, and the panel shows
  Tempo's message.
- After a push, an entry is locked to what was sent. Later work on that ticket the same day has to
  be logged by hand.
- If a push reaches Jira or Tempo but the answer is lost (for example, a timeout), the entry is
  not marked as pushed. Check before you retry, or you may get a duplicate.

## Develop

```sh
orca plugin types .        # writes the Orca typings to .orca/types (git-ignored), once per clone
npm install                # typescript and Node typings, for the type check only
npm run typecheck
orca plugin validate .
orca plugin test .         # node tests: estimator, key extraction, git collector, clients, worker, layout
orca plugin check .        # loads the calendar tab's files
orca plugin dev watch .    # loads the folder into Orca; Ctrl-C unloads it
orca plugin dev request . day.get --data '{"refresh":true}'
```

| File | What it holds |
| --- | --- |
| `src/core.ts` | Pure logic: dates, key extraction, the estimator, the day view, the report |
| `src/collector.ts` | `git log` per worktree |
| `src/remote.ts` | Jira and Tempo clients |
| `src/orca-jira.ts` | Orca's own Jira connection, via the `orca jira` command |
| `src/worker.ts` | Signals, storage, poll loop, status bar and panel handlers |
| `src/calendar.ts` | The hour calendar (plain DOM): drag, resize, drawers |
| `src/layout.ts` | Calendar geometry: snapping, overlap lanes, hour range |
| `src/sidebar.ts`, `src/tab.ts` | The sidebar panel and the full-width tab, both mounting the calendar |
| `src/protocol.ts` | The typed panel ↔ worker contract |

## License

MIT
