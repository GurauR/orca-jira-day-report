// The full-width calendar tab: Orca opens it for a `.jdr-week` file, made from the tab bar's
// + menu ("Jira Day Report: week calendar"). The file's content is not used; the editor asks for
// it only after the first draw, which is also what tells Orca the tab is ready.
import { mountCalendar } from './calendar'

await mountCalendar(document.body, true)
void orca.document?.get()
