# Changelog

## 0.6.0

- Delete suggested (yellow) and left-out or no-ticket (gray) blocks from the right-click menu, not
  only leave them out of the push.
- Adds a cover image for the marketplace listing.

## 0.5.0

- Removes the full-width tab: it needed a `Jira Day Report.jdr-week` file in the workspace and
  never felt part of Orca. Widen the sidebar to see the whole week. Drops the `workspace:write`
  permission it required.

## 0.4.0

- Narrow calendar: each day tab shows its logged hours, and the day header no longer repeats
  the date. The help line moves to a tooltip on the legend.
- Blocks shorter than 45 minutes use one line, so 30 minute blocks are no longer clipped; tall
  blocks wrap their description.
- The Push button shows the suggested hours (`Push 2h`) instead of a separate pill.
- Blocks stay clear of the scrollbar, and day headers stay aligned with their columns.

## 0.3.0

- Adds worklogs by hand: hover an empty slot of the calendar to see a ghost block, click it or
  drag over a period, and fill in ticket, start, hours and description in a sheet from the
  bottom. Review and push it like any suggestion.
- A ticket can have several worklogs in a day; added ones can be removed before they are pushed.
- A button in the sidebar opens the full-width calendar tab. It creates `Jira Day Report.jdr-week`
  in the focused workspace and needs the new `workspace:write` permission.

## 0.1.0 (unreleased)

- Collects today's own commits in local Orca worktrees, the focused workspace and agent activity.
- Gets the ticket key from the commit subject, or else from the branch name. The pattern and
  project allowlist are settings.
- Estimates time on one timeline, so tickets never overlap and long gaps count as breaks. The
  result is rounded.
- The time you are present on a worktree (your last commit or focus switch) comes before
  agents. Agents get only the time nobody else claims, shared evenly when several run at once. A
  focus past the idle threshold keeps 15 minutes instead of none, and worktrees you only click
  through don't count.
- Time in a workspace without a ticket key (such as a chat on `master`) shows as a grey
  "project · branch" block. Assign it a ticket to add its time to that ticket's suggestion.
- Adds an editable panel to change hours, untick an entry, edit the description, assign commits
  without a key and copy the report. Edits are kept when the plugin collects again.
- Pushes to Jira native worklogs or Tempo after a review of the exact request bodies. An entry is
  never pushed twice.
- Shows today's total in the status bar, with a warning when commits have no ticket.
- Adds a week calendar laid out by hour like Tempo's, in the sidebar and as a full-width tab
  (tab bar **+** menu). Tempo worklogs are filled blocks and suggestions are dashed, each placed
  when the work began. Drag to move, drag the edge to resize, click to edit.
- Lets you change and delete Tempo worklogs from the calendar, after a confirmation.
- You can move between weeks, and past weeks are rebuilt from git.
- Adds reminders shown inside Orca (status bar and calendar banner; desktop notifications are
  optional): a daily one at a time you choose (weekdays), repeated every 30 minutes while hours
  wait to be pushed, and one once your first
  tracked work of the day began a set number of hours ago (9 by default: 8 hours of work plus a
  1-hour break).
- Uses Orca's own Jira connection when it has one, so Tempo needs only a Tempo token.
