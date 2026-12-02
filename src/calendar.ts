// The week calendar, drawn with plain DOM so blocks can sit on an hour grid and be dragged.
// Used by the sidebar panel (src/sidebar.ts); narrow widths show one day at a time. Every change goes through the worker (plugin.request).
import { contextSentence, formatMinutes, parseHours, reportText } from './core'
import { fromMin, hourRange, lanes, snap, toMin } from './layout'
import type { DayView, EntryView, LoggedWorklog, PlannedWorklog, SetupStatus, WeekView } from './protocol'

type Block = {
  id: string
  kind: 'logged' | 'sugg' | 'off' | 'ctx'
  editable: boolean
  date: string
  key: string | null
  title: string | null
  start: number
  minutes: number
  entry?: EntryView
  logged?: LoggedWorklog
  /** Time in a workspace with no ticket: its `project · branch` label. */
  context?: string
  ctxFrom?: number
}

type Drawer =
  | { kind: 'entry'; date: string; id: string }
  | { kind: 'logged'; id: string }
  | { kind: 'context'; date: string; label: string; from: number }
  | { kind: 'day'; date: string }
  | { kind: 'new'; date: string; start: number; minutes: number }
  | { kind: 'push'; date: string; id?: string; destination: string; worklogs: PlannedWorklog[] }
  | { kind: 'setup' }

const PPM = 1 // pixels per minute: an hour is 60px
const NARROW = 620
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const CSS = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; font: 12px/1.4 system-ui, sans-serif; color: var(--orca-foreground); background: var(--orca-background); overflow: hidden; }
.app { --fg: var(--orca-foreground); --bg: var(--orca-background);
  --line: var(--orca-border, color-mix(in srgb, var(--fg) 14%, transparent));
  --soft: var(--orca-muted, color-mix(in srgb, var(--fg) 6%, transparent));
  --dim: var(--orca-muted-foreground, color-mix(in srgb, var(--fg) 60%, transparent));
  --blue: #3b82f6; --amber: #f59e0b; --green: #22c55e; --red: #ef4444;
  display: flex; flex-direction: column; height: 100vh; }
button, input, select, textarea { font: inherit; color: inherit; }
button { background: var(--soft); border: 1px solid var(--line); border-radius: 6px; padding: 3px 9px; cursor: pointer; }
button:hover { border-color: var(--dim); }
button.primary { background: var(--blue); border-color: var(--blue); color: #fff; }
button.danger { background: var(--red); border-color: var(--red); color: #fff; }
button.ghost { background: none; border-color: transparent; }
button:disabled { opacity: .5; cursor: default; }
input, select, textarea { background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 4px 6px; width: 100%; }
label { display: block; color: var(--dim); margin: 8px 0 2px; }
.bar { display: flex; align-items: center; gap: 4px; padding: 5px 6px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.bar button { padding: 3px 7px; }
.bar .title { font-weight: 600; }
.grow { flex: 1; }
.pill { border-radius: 99px; padding: 1px 8px; background: var(--soft); white-space: nowrap; }
.pill.ok { background: color-mix(in srgb, var(--green) 25%, transparent); }
.toasts { position: fixed; top: 40px; right: 8px; z-index: 30; display: flex; flex-direction: column; gap: 6px; max-width: min(380px, calc(100% - 16px)); }
.note { padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); box-shadow: 0 4px 14px rgba(0,0,0,.25); white-space: pre-wrap; }
.note.danger { background: color-mix(in srgb, var(--red) 16%, var(--bg)); }
.note.success { background: color-mix(in srgb, var(--green) 16%, var(--bg)); }
.note.warning { background: color-mix(in srgb, var(--amber) 18%, var(--bg)); }
.note button { margin-left: 6px; }
.days { display: grid; border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 4; background: var(--bg); }
.dayhead { padding: 4px 6px; border-left: 1px solid var(--line); cursor: pointer; min-width: 0; }
.dayhead:hover { background: var(--soft); }
.dayhead.today .d { color: var(--blue); }
.dayhead .d { font-weight: 600; }
.dayhead .t { color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dayhead .t.ok { color: var(--green); }
.dayhead .warn { color: var(--amber); }
.scroll { flex: 1; overflow: auto; position: relative; scrollbar-gutter: stable; padding-right: 6px; scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--orca-foreground) 25%, transparent) transparent; } /* blocks and headers clear the scrollbar, even an overlay one */
.grid { display: grid; position: relative; margin: 8px 0 12px; }
.gutter { position: relative; }
.hour { position: absolute; right: 4px; color: var(--dim); font-size: 10px; transform: translateY(-6px); }
.col { position: relative; border-left: 1px solid var(--line); min-width: 0; }
.hline { position: absolute; left: 0; right: 0; border-top: 1px solid var(--line); }
.hline.half { border-top-style: dotted; opacity: .5; }
.now { position: absolute; left: 0; right: 0; border-top: 2px solid var(--red); z-index: 3; pointer-events: none; }
.block { position: absolute; border-radius: 5px; padding: 2px 5px; overflow: hidden; cursor: pointer; z-index: 2; touch-action: none; user-select: none; }
.block.logged { background: color-mix(in srgb, var(--blue) 30%, var(--bg)); border-left: 3px solid var(--blue); }
.block.sugg { background: color-mix(in srgb, var(--amber) 10%, var(--bg)); border: 1.5px dashed var(--amber); }
.block.off { background: transparent; border: 1px dashed var(--line); opacity: .55; }
.block.ctx { background: color-mix(in srgb, var(--dim) 8%, var(--bg)); border: 1px dashed var(--dim); }
.block.ghost { background: color-mix(in srgb, var(--blue) 12%, transparent); border: 1.5px dashed var(--blue); color: var(--blue); pointer-events: none; z-index: 1; cursor: default; }
.col { cursor: cell; }
.block.pending { outline: 2px solid var(--amber); }
.block.editable { cursor: grab; }
.block .k { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.block .s { color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.block .desc { color: var(--dim); overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; }
.block.tiny { padding: 0 5px; font-size: 10px; display: flex; align-items: center; gap: 4px; }
.block.tiny .k, .block.tiny .s { line-height: 1; }
.block .grip { position: absolute; left: 0; right: 0; bottom: 0; height: 6px; cursor: ns-resize; }
.empty { position: absolute; left: 50%; top: 120px; transform: translateX(-50%); color: var(--dim); text-align: center; z-index: 1; pointer-events: none; }
.legend { padding: 4px 8px; color: var(--dim); border-top: 1px solid var(--line); display: flex; gap: 12px; flex-wrap: wrap; }
.sw { display: inline-block; width: 10px; height: 10px; border-radius: 3px; vertical-align: -1px; margin-right: 4px; }
.drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(380px, 100%); background: var(--bg); border-left: 1px solid var(--line);
  box-shadow: -8px 0 24px rgba(0,0,0,.25); z-index: 10; display: flex; flex-direction: column; }
.drawer.sheet { top: auto; left: 0; width: auto; max-height: 60%; border-left: 0; border-top: 1px solid var(--line); box-shadow: 0 -8px 24px rgba(0,0,0,.25); }
.drawer .head { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--line); font-weight: 600; }
.drawer .body { padding: 6px 12px 16px; overflow: auto; flex: 1; }
.drawer h3 { margin: 14px 0 4px; font-size: 12px; }
.row { display: flex; gap: 8px; align-items: end; }
.row > * { flex: 1; }
.actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 12px; }
.muted { color: var(--dim); }
.link { color: var(--blue); cursor: pointer; text-decoration: underline; }
pre { background: var(--soft); padding: 6px; border-radius: 6px; overflow: auto; max-height: 240px; font-size: 11px; }
.item { padding: 6px 0; border-bottom: 1px solid var(--line); }
.check { display: flex; align-items: center; gap: 6px; margin-top: 10px; color: var(--fg); }
.check input { width: auto; }
.menu { position: fixed; z-index: 20; min-width: 170px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 4px; box-shadow: 0 6px 20px rgba(0,0,0,.3); display: flex; flex-direction: column; }
.suggest { position: fixed; z-index: 30; overflow: auto; background: var(--orca-background); color: var(--orca-foreground); border: 1px solid var(--orca-border, rgba(128,128,128,.35)); border-radius: 8px; padding: 3px; box-shadow: 0 6px 20px rgba(0,0,0,.35); font: 12px/1.35 system-ui, sans-serif; }
.suggest[hidden] { display: none; }
.suggest .opt { padding: 5px 8px; border-radius: 5px; cursor: pointer; display: flex; flex-direction: column; min-width: 0; }
.suggest .opt span { color: var(--orca-muted-foreground, rgba(128,128,128,.9)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.suggest.busy .opt { opacity: .5; }
.suggest .hint { padding: 6px 8px; color: var(--orca-muted-foreground, rgba(128,128,128,.9)); }
.suggest .opt:hover, .suggest .opt.on { background: color-mix(in srgb, var(--orca-foreground) 10%, transparent); }
.menu button { text-align: left; }
.menu button:hover:not(:disabled) { background: var(--soft); }
.menu .danger-text { color: var(--red); }
.daytab { display: flex; flex-direction: column; align-items: center; line-height: 1.25; padding: 2px 8px; }
.daytab .t { font-size: 10px; opacity: .75; }
.daytab .t.ok { color: var(--green); opacity: 1; }
.daytab.primary .t.ok { color: #fff; }
`

type Props = Record<string, unknown>
type Kid = Node | string | null | false | undefined

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v as EventListener)
    else if (k === 'class') el.className = String(v)
    else if (k === 'style') el.setAttribute('style', String(v))
    else if (k in el) (el as any)[k] = v
    else el.setAttribute(k, String(v))
  }
  for (const c of kids) if (c !== null && c !== undefined && c !== false) el.append(c)
  return el
}

const parts = (date: string) => {
  const [y, m, d] = date.split('-').map(Number)
  return { y, m, d, dow: new Date(y, m - 1, d).getDay() }
}
const shortDay = (date: string): string => `${DOW[parts(date).dow]} ${parts(date).d}`
const longDay = (date: string): string => `${DOW[parts(date).dow]} ${parts(date).d} ${MON[parts(date).m - 1]}`
const shiftWeek = (start: string, weeks: number): string => {
  const { y, m, d } = parts(start)
  const t = new Date(y, m - 1, d + 7 * weeks)
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
}
const hrs = (minutes: number): string => `${Math.round((minutes / 60) * 100) / 100}h`
const clock = (ts: number): string => fromMin(new Date(ts).getHours() * 60 + new Date(ts).getMinutes())
const sum = (xs: { minutes: number }[]): number => xs.reduce((n, x) => n + x.minutes, 0)
const errText = (err: unknown): string => (err as Error)?.message ?? String(err)

/** Blocks of one day: Tempo's worklogs (or, for Jira, what this plugin pushed) and suggestions. */
function blocksOf(w: WeekView, day: DayView): Block[] {
  const out: Block[] = []
  if (w.logged) {
    for (const l of w.logged.filter((x) => x.date === day.date)) {
      out.push({ id: `l:${l.id}`, kind: 'logged', editable: true, date: day.date, key: l.key, title: l.title, start: toMin(l.startTime), minutes: Math.max(l.minutes, 1), logged: l })
    }
  }
  for (const e of day.entries) {
    if (e.pushed && w.logged) continue // already in Tempo, drawn above
    const kind = e.pushed ? 'logged' : e.include && e.minutes > 0 ? 'sugg' : 'off'
    out.push({ id: `e:${e.id}`, kind, editable: !e.pushed, date: day.date, key: e.key, title: e.title, start: toMin(e.startTime), minutes: Math.max(e.minutes, 15), entry: e })
  }
  for (const c of day.contexts) {
    out.push({ id: `c:${c.label}@${c.from}`, kind: 'ctx', editable: false, date: day.date, key: c.label, title: 'No ticket: click to assign one', start: toMin(c.startTime), minutes: Math.max(c.minutes, 15), context: c.label, ctxFrom: c.from })
  }
  return out
}

/** Resolves once the first week is drawn. */
export function mountCalendar(root: HTMLElement): Promise<void> {
  document.head.append(h('style', {}, CSS))
  const plugin = orca.plugin

  let week: WeekView | null = null
  let status: SetupStatus | null = null
  let shown: string | null = null
  let selected: string | null = null
  let drawer: Drawer | null = null
  // The blue block of the "New worklog" drawer, moved live as its fields change.
  let slot: HTMLElement | null = null
  let slotFirst = 0
  const placeSlot = (s: number, len: number): void => {
    if (!slot) return
    slot.style.cssText = `top: ${(s - slotFirst) * PPM}px; height: ${len * PPM - 2}px; left: 2px; right: 2px`
    slot.textContent = `${fromMin(s)}–${fromMin(s + len)} · ${hrs(len)}`
  }
  let message: { tone: 'danger' | 'success' | 'warning' | 'info'; text: string } | null = null
  let pending: { id: string; date: string; key: string | null; startTime: string; minutes: number } | null = null
  let menu: { x: number; y: number; b: Block } | null = null
  let confirmDelete = false
  let confirmAll = false
  let weekend = false
  let busy = false
  let loadingTempo = false
  const visited = new Set<string>()
  let scrollTop: number | null = null

  const say = (tone: 'danger' | 'success' | 'warning' | 'info', text: string): void => {
    message = { tone, text }
    render()
  }

  let seq = 0
  let inFlight = false
  let dirty = false

  /** Draws the stored week at once, then catches up in the background: git first, Tempo after. */
  async function load(refresh = false, announce = false): Promise<void> {
    const me = ++seq
    inFlight = true
    dirty = false
    try {
      await loadWeek(me, refresh, announce)
    } finally {
      if (me === seq) {
        inFlight = false
        if (dirty) void load() // something changed meanwhile: catch up once, silently
      }
    }
  }

  async function loadWeek(me: number, refresh: boolean, announce: boolean): Promise<void> {
    const ask = (fresh: boolean) =>
      plugin.request('week.get', { ...(shown ? { start: shown } : {}), refresh: fresh, skipLogged: true }, { timeoutMs: 120_000 })
    const keep = week?.logged ? week : null // kept below when the same week comes back
    try {
      week = await ask(false)
      if (keep && week.start === keep.start) week = { ...week, logged: keep.logged, loggedError: keep.loggedError }
      if (!selected || selected < week.start || selected > week.days[6].date) {
        selected = week.today >= week.start && week.today <= week.days[6].date ? week.today : week.start
      }
      if (!week.configured && !drawer) drawer = { kind: 'setup' }
      render()
      status = await plugin.request('settings.status')
      if (refresh) {
        const fresh = await ask(true)
        if (me !== seq) return
        if (JSON.stringify(fresh.days) !== JSON.stringify(week.days)) week = { ...fresh, logged: week.logged, loggedError: week.loggedError }
      }
    } catch (err) {
      message = { tone: 'danger', text: errText(err) }
    }
    if (me !== seq) return
    render()
    if (week && week.destination === 'tempo') {
      const start = week.start
      loadingTempo = announce // only when opening or changing week; everything else is silent
      render()
      try {
        const r = await plugin.request('week.logged', { start, refresh }, { timeoutMs: 120_000 })
        if (me === seq) week = { ...week!, ...r }
      } catch (err) {
        if (me === seq) week = { ...week!, loggedError: errText(err) }
      }
    }
    if (me !== seq) return
    loadingTempo = false
    render()
  }

  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  plugin.on('day.changed', () => {
    if (inFlight) { dirty = true; return } // our own git re-scan posts these; one catch-up after the load
    clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => void load(), 300)
  })

  /** Runs a worker call, shows its error, then reloads the week. */
  async function act(fn: () => Promise<unknown>, done?: string): Promise<boolean> {
    busy = true
    render()
    try {
      await fn()
      if (done) message = { tone: 'success', text: done }
      return true
    } catch (err) {
      message = { tone: 'danger', text: errText(err) }
      return false
    } finally {
      busy = false
      await load()
    }
  }

  /** A ticket input suggesting Jira issues by key or words from the title. */
  // The popup lives on <html>: the root is document.body and every render replaces its children.
  const popup = h('div', { class: 'suggest' })
  popup.hidden = true
  popup.addEventListener('mousedown', (ev) => ev.preventDefault()) // keep focus in the input
  document.documentElement.append(popup)
  function ticketInput(): HTMLInputElement {
    const input = h('input', { placeholder: 'ABC-123 or words from the title' })
    let timer: ReturnType<typeof setTimeout> | undefined
    let latest = 0
    let active = -1
    const close = (): void => {
      latest++
      popup.hidden = true
    }
    const choose = (key: string): void => {
      input.value = key
      close()
    }
    const mark = (i: number): void => {
      const rows = Array.from(popup.children) as HTMLElement[]
      active = rows.length ? (i + rows.length) % rows.length : -1
      rows.forEach((r, n) => r.classList.toggle('on', n === active))
      rows[active]?.scrollIntoView({ block: 'nearest' })
    }
    const place = (): void => {
      const r = input.getBoundingClientRect()
      const room = innerHeight - r.bottom - 8
      const above = r.top - 8 > room // open on whichever side has more space
      popup.style.left = `${Math.max(4, r.left)}px`
      popup.style.width = `${Math.min(r.width, innerWidth - 8)}px`
      popup.style.maxHeight = `${Math.max(100, Math.min(480, above ? r.top - 8 : room))}px`
      popup.style.top = above ? '' : `${r.bottom + 2}px`
      popup.style.bottom = above ? `${innerHeight - r.top + 2}px` : ''
      popup.hidden = false
    }
    const show = (found: { key: string; title: string }[]): void => {
      popup.classList.remove('busy')
      popup.replaceChildren(
        ...(found.length
          ? found.map((t) => h('div', { class: 'opt', onClick: () => choose(t.key) }, h('b', {}, t.key), h('span', {}, t.title)))
          : [h('div', { class: 'hint' }, 'No matching tickets')])
      )
      place()
      mark(-1)
    }
    const search = (): void => {
      clearTimeout(timer)
      // Say so right away: old results stay, dimmed, while the new ones load.
      if (popup.hidden || popup.querySelector('.hint')) {
        popup.replaceChildren(h('div', { class: 'hint' }, 'Searching Jira…'))
        mark(-1)
      }
      popup.classList.add('busy')
      place()
      timer = setTimeout(async () => {
        const mine = ++latest
        try {
          const found = await plugin.request('tickets.search', { query: input.value })
          if (mine === latest && document.activeElement === input) show(found)
        } catch {
          if (mine === latest) close() // Suggestions are a convenience: typing a key by hand still works.
        }
      }, 250)
    }
    input.addEventListener('input', search)
    input.addEventListener('focus', search)
    input.addEventListener('blur', close)
    input.addEventListener('keydown', (ev) => {
      if (popup.hidden) return
      const row = popup.children[active] as HTMLElement | undefined
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') mark(active + (ev.key === 'ArrowDown' ? 1 : -1))
      else if (ev.key === 'Escape' || (ev.key === 'Enter' && row)) {
        if (row) choose(row.querySelector('b')!.textContent!)
        else close()
      } else return
      ev.preventDefault()
      ev.stopImmediatePropagation() // not the caller's Enter-to-assign, nor the global Escape
    })
    return input
  }

  const open = (url: string): void => void orca.shell?.openExternal(url)

  // ---- drag and resize -------------------------------------------------------------------

  function onPointerDown(ev: PointerEvent, b: Block, el: HTMLElement, first: number): void {
    if (ev.button !== 0) return
    const resize = (ev.target as HTMLElement).classList.contains('grip')
    const y0 = ev.clientY
    let start = b.start
    let minutes = b.minutes
    let moved = false
    el.setPointerCapture(ev.pointerId)
    const label = el.querySelector('.s') as HTMLElement | null
    const move = (e: PointerEvent): void => {
      const dy = (e.clientY - y0) / PPM
      if (Math.abs(e.clientY - y0) > 4) moved = true
      if (!moved || !b.editable) return
      if (resize) minutes = Math.max(15, snap(b.minutes + dy))
      else start = Math.max(0, Math.min(24 * 60 - minutes, snap(b.start + dy)))
      el.style.top = `${(start - first) * PPM}px`
      el.style.height = `${minutes * PPM - 2}px`
      if (label) label.textContent = `${fromMin(start)}–${fromMin(start + minutes)} · ${hrs(minutes)}`
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      if (!moved) {
        drawer = b.logged
          ? { kind: 'logged', id: b.logged.id }
          : b.context
            ? { kind: 'context', date: b.date, label: b.context, from: b.ctxFrom! }
            : { kind: 'entry', date: b.date, id: b.entry!.id }
        confirmDelete = false
        render()
        return
      }
      if (!b.editable || (start === b.start && minutes === b.minutes)) return render()
      if (b.entry) {
        void act(() => plugin.request('day.update', { date: b.date, id: b.entry!.id, startTime: fromMin(start), minutes }))
      } else if (b.logged) {
        // Tempo is real data: the move waits for a confirmation.
        pending = { id: b.logged.id, date: b.date, key: b.key, startTime: fromMin(start), minutes }
        render()
      }
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }

  // ---- views -----------------------------------------------------------------------------

  function toolbar(w: WeekView): HTMLElement {
    const end = parts(w.days[6].date)
    const isCurrent = w.today >= w.start && w.today <= w.days[6].date
    const logged = w.days.reduce((n, d) => n + sum(blocksOf(w, d).filter((b) => b.kind === 'logged')), 0)
    const sugg = w.days.reduce((n, d) => n + sum(blocksOf(w, d).filter((b) => b.kind === 'sugg')), 0)
    const goal = w.targetMinutes * 5
    const go = (s: string | null): void => {
      shown = s
      selected = null
      pending = null
      // Git re-scan + Tempo fetch only the first time a week is opened; revisits use the worker cache.
      const first = !visited.has(s ?? '')
      visited.add(s ?? '')
      void load(first, true)
    }
    return h('div', { class: 'bar' },
      h('button', { class: 'ghost', title: 'Previous week', onClick: () => go(shiftWeek(w.start, -1)) }, '◀'),
      h('span', { class: 'title' }, `${parts(w.start).d} ${MON[parts(w.start).m - 1]} – ${end.d} ${MON[end.m - 1]}`),
      h('button', { class: 'ghost', title: 'Next week', disabled: isCurrent, onClick: () => go(shiftWeek(w.start, 1)) }, '▶'),
      isCurrent ? null : h('button', { onClick: () => go(null) }, 'Today'),
      h('span', { class: 'grow' }),
      h('span', { class: `pill ${goal && logged >= goal ? 'ok' : ''}`, title: 'Logged this week' }, `${hrs(logged)} / ${hrs(goal)}`),
      sugg ? pushAll(w, sugg) : null,
      h('button', { class: 'ghost', title: weekend ? 'Hide the weekend' : 'Show the weekend', onClick: () => { weekend = !weekend; render() } }, weekend ? '7d' : '5d'),
      h('button', { class: 'ghost', title: 'Re-read git and Tempo', disabled: busy, onClick: () => void load(true) }, '↻'),
      h('button', { class: 'ghost', title: 'Setup', onClick: () => { drawer = { kind: 'setup' }; render() } }, '⚙')
    )
  }

  /** Pushes every suggestion of the shown week; the second click confirms. */
  function pushAll(w: WeekView, sugg: number): HTMLElement {
    const days = w.days.filter((d) => blocksOf(w, d).some((b) => b.kind === 'sugg')).map((d) => d.date)
    if (!confirmAll) {
      return h('button', { disabled: busy || !w.configured, title: `Push all suggested worklogs of this week (${days.length} day(s))`, onClick: () => { confirmAll = true; render() } }, `Push ${hrs(sugg)}`)
    }
    return h('button', {
      class: 'primary', disabled: busy, title: 'Click to push without a review', onClick: () => {
        confirmAll = false
        void act(async () => {
          let ok = 0
          const bad: string[] = []
          for (const date of days) {
            const { results } = await plugin.request('push.commit', { date }, { timeoutMs: 120_000 })
            for (const r of results) r.ok ? ok++ : bad.push(`${date} ${r.key}: ${r.error}`)
          }
          if (bad.length) throw new Error(`${ok} pushed, ${bad.length} failed:\n${bad.join('\n')}`)
        }, `Everything pushed (${days.length} day(s)).`)
      }
    }, 'Confirm push')
  }

  function notes(w: WeekView): Kid[] {
    const out: Kid[] = []
    if (message) {
      out.push(h('div', { class: `note ${message.tone}` }, message.text, h('button', { class: 'ghost', onClick: () => { message = null; render() } }, '✕')))
    }
    if (w.alert) {
      out.push(h('div', { class: 'note warning' }, h('b', {}, `${w.alert.title}. `), w.alert.body,
        h('button', { onClick: () => void act(() => plugin.request('alert.dismiss')) }, 'Dismiss')))
    }
    if (loadingTempo) out.push(h('div', { class: 'note info' }, 'Loading Tempo…'))
    if (w.loggedError) out.push(h('div', { class: 'note warning' }, `Could not read Tempo: ${w.loggedError}`))
    if (pending) {
      const p = pending
      out.push(h('div', { class: 'note warning' },
        `Change ${p.key ?? 'worklog'} in Tempo to ${p.startTime}–${fromMin(toMin(p.startTime) + p.minutes)} (${hrs(p.minutes)})?`,
        h('button', { class: 'primary', disabled: busy, onClick: () => { pending = null; void act(() => plugin.request('logged.update', { id: p.id, startTime: p.startTime, minutes: p.minutes }), 'Saved to Tempo.') } }, 'Save to Tempo'),
        h('button', { onClick: () => { pending = null; render() } }, 'Undo')
      ))
    }
    return out
  }

  function calendar(w: WeekView, narrow: boolean): HTMLElement {
    const visible = narrow
      ? w.days.filter((d) => d.date === selected)
      : w.days.filter((d, i) => i < 5 || weekend || blocksOf(w, d).length)
    const perDay = new Map(visible.map((d) => [d.date, blocksOf(w, d)]))
    const all = [...perDay.values()].flat()
    const [h0, h1] = hourRange(all.map((b) => ({ id: b.id, start: b.start, end: b.start + b.minutes })))
    const first = h0 * 60
    const height = (h1 - h0) * 60 * PPM
    const cols = `44px repeat(${visible.length}, minmax(0, 1fr))`

    const heads = h('div', { class: 'days', style: `grid-template-columns: ${cols}` }, h('div'))
    for (const d of visible) {
      const bl = perDay.get(d.date)!
      const logged = sum(bl.filter((b) => b.kind === 'logged'))
      const sugg = sum(bl.filter((b) => b.kind === 'sugg'))
      heads.append(h('div', { class: `dayhead ${d.date === w.today ? 'today' : ''}`, title: 'Day details, push, commits without a ticket', onClick: () => { drawer = { kind: 'day', date: d.date }; render() } },
        narrow ? null : h('div', { class: 'd' }, shortDay(d.date)),
        h('div', { class: `t ${w.targetMinutes && logged >= w.targetMinutes ? 'ok' : ''}` }, `${hrs(logged)}${sugg ? ` +${hrs(sugg)} suggested` : ''}`,
          narrow && d.unassigned.length ? h('span', { class: 'warn' }, ` · ${d.unassigned.length} without ticket`) : null,
          narrow ? h('span', { class: 'muted' }, ' · details ›') : null),
        !narrow && d.unassigned.length ? h('div', { class: 'warn' }, `${d.unassigned.length} without ticket`) : null
      ))
    }

    const grid = h('div', { class: 'grid', style: `grid-template-columns: ${cols}; height: ${height}px` })
    const gutter = h('div', { class: 'gutter' })
    for (let hr = h0; hr < h1; hr++) gutter.append(h('div', { class: 'hour', style: `top: ${(hr - h0) * 60 * PPM}px` }, `${String(hr).padStart(2, '0')}:00`))
    grid.append(gutter)
    for (const d of visible) {
      const col = h('div', { class: 'col' })
      for (let hr = h0; hr < h1; hr++) {
        col.append(h('div', { class: 'hline', style: `top: ${(hr - h0) * 60 * PPM}px` }))
        col.append(h('div', { class: 'hline half', style: `top: ${((hr - h0) * 60 + 30) * PPM}px` }))
      }
      if (d.date === w.today) {
        const now = new Date()
        const m = now.getHours() * 60 + now.getMinutes()
        if (m >= first && m <= h1 * 60) col.append(h('div', { class: 'now', style: `top: ${(m - first) * PPM}px` }))
      }
      const bl = perDay.get(d.date)!.map((b) =>
        pending && b.logged?.id === pending.id ? { ...b, start: toMin(pending.startTime), minutes: pending.minutes } : b
      )
      const ln = lanes(bl.map((b) => ({ id: b.id, start: b.start, end: b.start + b.minutes })))
      for (const b of bl) {
        const { lane, of } = ln.get(b.id)!
        const tiny = b.minutes * PPM < 45 // two lines need ~38px
        const el = h('div', {
          class: `block ${b.kind} ${tiny ? 'tiny' : ''} ${b.editable ? 'editable' : ''} ${pending && b.logged?.id === pending.id ? 'pending' : ''}`,
          style: `top: ${(b.start - first) * PPM}px; height: ${b.minutes * PPM - 2}px; left: calc(${(lane / of) * 100}% + 2px); width: calc(${100 / of}% - 4px)`,
          title: `${b.key ?? 'Unknown issue'}${b.title ? ` · ${b.title}` : ''}\n${fromMin(b.start)}–${fromMin(b.start + b.minutes)} (${hrs(b.minutes)})\n${b.kind === 'logged' ? (w.logged ? 'In Tempo' : 'Pushed') : b.kind === 'sugg' ? 'Suggested, not pushed yet' : b.kind === 'ctx' ? 'No ticket: click to assign one' : 'Left out of the push'}`
        },
          h('div', { class: 'k' }, b.key ?? '?'),
          h('div', { class: 's' }, tiny ? hrs(b.minutes) : `${fromMin(b.start)}–${fromMin(b.start + b.minutes)} · ${hrs(b.minutes)}`),
          b.minutes >= 60 && b.title ? h('div', { class: 'desc', style: `-webkit-line-clamp: ${Math.max(1, Math.floor((b.minutes * PPM - 40) / 17))}` }, b.title) : null,
          b.editable ? h('div', { class: 'grip' }) : null
        )
        el.addEventListener('pointerdown', (ev) => onPointerDown(ev, b, el, first))
        el.addEventListener('contextmenu', (ev) => {
          ev.preventDefault()
          pointerDown = false
          menu = { x: ev.clientX, y: ev.clientY, b }
          render()
        })
        col.append(el)
      }
      // Empty slot: hover shows a ghost, click adds a 30 min worklog there, drag picks the period.
      // While the "New worklog" drawer is open, its period stays drawn in blue, like the hover.
      if (drawer?.kind === 'new' && drawer.date === d.date) {
        slot = h('div', { class: 'block ghost' })
        slotFirst = first
        placeSlot(drawer.start, drawer.minutes)
        col.append(slot)
      }
      const ghost = h('div', { class: 'block ghost', style: 'display: none' })
      col.append(ghost)
      const at = (ev: PointerEvent): number => Math.max(0, Math.min(24 * 60, first + (ev.clientY - col.getBoundingClientRect().top) / PPM))
      const floor = (m: number): number => Math.floor(m / 15) * 15
      const show = (s: number, e: number): void => {
        ghost.style.cssText = `top: ${(s - first) * PPM}px; height: ${(e - s) * PPM - 2}px; left: 2px; right: 2px`
        ghost.textContent = `${fromMin(s)}–${fromMin(e)} · ${hrs(e - s)}`
      }
      let from: number | null = null
      col.addEventListener('pointermove', (ev) => {
        if ((ev.target as HTMLElement).closest('.block:not(.ghost)') && from === null) return void (ghost.style.display = 'none')
        const m = at(ev)
        if (from === null) show(floor(m), floor(m) + 30)
        else show(Math.min(floor(from), floor(m)), Math.max(floor(from) + 15, floor(m) + 15))
      })
      col.addEventListener('pointerleave', () => { if (from === null) ghost.style.display = 'none' })
      col.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || (ev.target as HTMLElement).closest('.block:not(.ghost)')) return
        from = at(ev)
        col.setPointerCapture(ev.pointerId)
      })
      col.addEventListener('pointerup', (ev) => {
        if (from === null) return
        const a = floor(from)
        const b = floor(at(ev))
        from = null
        const s = Math.min(a, b)
        const len = a === b ? 30 : Math.abs(b - a) + 15
        drawer = { kind: 'new', date: d.date, start: Math.min(s, 23 * 60), minutes: len }
        render()
      })
      col.addEventListener('pointercancel', () => { from = null; ghost.style.display = 'none' })
      grid.append(col)
    }
    if (!all.length) {
      grid.append(h('div', { class: 'empty' }, narrow ? 'Nothing logged or tracked this day.' : 'Nothing logged in Tempo or tracked this week.', h('br'), 'Go back a week with ◀.'))
    }

    // Headers scroll horizontally with the grid and stay on top: their columns line up with it.
    const scroll = h('div', { class: 'scroll' }, heads, grid)
    scroll.dataset.top = String(scrollTop ?? Math.max(0, (8 * 60 - first) * PPM)) // applied by render() once attached
    scroll.addEventListener('scroll', () => (scrollTop = scroll.scrollTop))

    const box = h('div', { style: 'display: flex; flex-direction: column; flex: 1; min-height: 0' })
    if (narrow) {
      const tabs = h('div', { class: 'bar' })
      for (const d of w.days.filter((x, i) => i < 5 || weekend || blocksOf(w, x).length)) {
        const logged = sum(blocksOf(w, d).filter((b) => b.kind === 'logged'))
        tabs.append(h('button', { class: `daytab ${d.date === selected ? 'primary' : 'ghost'}`, onClick: () => { selected = d.date; render() } },
          shortDay(d.date),
          h('span', { class: `t ${w.targetMinutes && logged >= w.targetMinutes ? 'ok' : ''}` }, logged ? hrs(logged) : '–')))
      }
      box.append(tabs)
    }
    box.append(scroll)
    return box
  }

  function legend(w: WeekView, narrow: boolean): HTMLElement {
    const help = 'Click or drag over an empty slot to add a worklog, drag a block to move, drag the bottom edge to resize, click to edit.'
    return h('div', { class: 'legend', title: help },
      h('span', {}, h('span', { class: 'sw', style: 'background: color-mix(in srgb, #3b82f6 45%, transparent)' }), w.logged ? 'In Tempo' : 'Pushed'),
      h('span', {}, h('span', { class: 'sw', style: 'border: 1.5px dashed #f59e0b' }), 'Suggested'),
      h('span', {}, h('span', { class: 'sw', style: 'border: 1px dashed currentColor; opacity: .5' }), 'Left out'),
      narrow ? null : h('span', { class: 'muted' }, help)
    )
  }

  /** Right-click menu of a block: duplicate it, or delete it (Tempo), remove it (manual) or leave it out (detected). */
  function menuView(m: { x: number; y: number; b: Block }): HTMLElement {
    const { b } = m
    const close = (): void => { menu = null }
    const item = (label: string, fn: () => void, disabled = false, danger = false): HTMLElement =>
      h('button', { class: `ghost ${danger ? 'danger-text' : ''}`, disabled, onClick: () => { close(); fn() } }, label)
    // A copy is a new entry right after the block, to review and push like any other.
    const dup = (): void => void act(() => plugin.request('day.add', {
      date: b.date, key: b.key!, startTime: fromMin(Math.min(b.start + b.minutes, 23 * 60 + 45)), minutes: b.minutes,
      description: b.logged?.description ?? b.entry?.description ?? ''
    }), 'Duplicated as a new entry: review and push it.')
    const e = b.entry
    const del: Kid[] = b.logged
      ? [item('Delete from Tempo', () => void act(() => plugin.request('logged.delete', { id: b.logged!.id }), 'Deleted from Tempo.'), busy, true)]
      : b.kind === 'ctx'
        ? [item('Delete', () => void act(() => plugin.request('day.delete', { date: b.date, context: b.context, from: b.ctxFrom })), busy, true)]
        : e?.pushed
          ? [item('Delete (already pushed)', () => {}, true)]
          : e && e.id.includes('#')
            ? [item('Remove', () => void act(() => plugin.request('day.remove', { date: b.date, id: e.id })), busy, true)]
            : [
                item('Leave out of the push', () => void act(() => plugin.request('day.update', { date: b.date, id: e!.id, include: false })), busy || !e?.include),
                item('Delete', () => void act(() => plugin.request('day.delete', { date: b.date, id: e!.id })), busy, true)
              ]
    const x = Math.min(m.x, window.innerWidth - 190)
    const y = Math.min(m.y, window.innerHeight - 110)
    return h('div', { class: 'menu', style: `left: ${Math.max(0, x)}px; top: ${Math.max(0, y)}px` },
      item('Duplicate', dup, busy || !b.key || b.kind === 'ctx'), ...del)
  }

  // ---- drawers ---------------------------------------------------------------------------

  function shell(title: Kid, ...body: Kid[]): HTMLElement {
    return h('div', { class: 'drawer' },
      h('div', { class: 'head' }, h('span', { class: 'grow' }, title), h('button', { class: 'ghost', title: 'Close (Esc)', onClick: () => { drawer = null; render() } }, '✕')),
      h('div', { class: 'body' }, ...body)
    )
  }

  const keyLink = (w: WeekView, key: string | null): Kid =>
    key && w.jiraBaseUrl ? h('span', { class: 'link', onClick: () => open(`${w.jiraBaseUrl}/browse/${key}`) }, key) : key ?? 'Unknown issue'

  function entryDrawer(w: WeekView, date: string, id: string): HTMLElement | null {
    const e = w.days.find((d) => d.date === date)?.entries.find((x) => x.id === id)
    if (!e) return null
    const update = (input: { startTime?: string; minutes?: number; include?: boolean; description?: string }) =>
      void act(() => plugin.request('day.update', { date, id, ...input }))
    const hours = h('input', { value: String(Math.round((e.minutes / 60) * 100) / 100), disabled: Boolean(e.pushed) })
    hours.addEventListener('change', () => {
      const m = parseHours(hours.value)
      if (m === null) say('danger', 'Hours: use 1.5, 1,5 or 1:30.')
      else update({ minutes: m })
    })
    const start = h('input', { type: 'time', step: 900, value: e.startTime, disabled: Boolean(e.pushed) })
    start.addEventListener('change', () => start.value && update({ startTime: start.value.slice(0, 5) }))
    const desc = h('textarea', { rows: 3, value: e.description, disabled: Boolean(e.pushed) })
    desc.addEventListener('change', () => update({ description: desc.value }))
    const include = h('input', { type: 'checkbox', checked: e.include, disabled: Boolean(e.pushed) })
    include.addEventListener('change', () => update({ include: include.checked }))
    return shell(
      h('span', {}, keyLink(w, e.key), ` · ${longDay(date)}`),
      e.title ? h('div', {}, e.title) : null,
      h('div', { class: 'muted' }, e.pushed ? `Pushed (${e.pushed.destination}).` : `Suggested. Estimated ${formatMinutes(e.estimatedMinutes)} from activity.`),
      h('div', { class: 'row' }, h('div', {}, h('label', {}, 'Start'), start), h('div', {}, h('label', {}, 'Hours'), hours)),
      h('label', {}, 'Description'), desc,
      h('label', { class: 'check' }, include, 'Include in the push'),
      ...e.contexts.map(({ label, from }) => h('div', { class: 'item' }, `Includes the time in ${label}`, h('div', { class: 'row' },
        h('button', { disabled: busy || Boolean(e.pushed), onClick: () => void act(() => plugin.request('day.assign', { date, context: label, from, key: '' })) }, 'Remove')
      ))),
      e.commits.length ? h('h3', {}, `${e.commits.length} commit(s)`) : null,
      ...e.commits.map((c) => h('div', { class: 'item' }, `${clock(c.ts)} ${c.subject}`, h('div', { class: 'muted' }, c.repo))),
      h('div', { class: 'actions' }, h('button', { class: 'primary', disabled: busy || !w.configured, onClick: () => void review(date, id) }, 'Review and push this entry'),
      id.includes('#') && !e.pushed ? h('button', { disabled: busy, onClick: () => { drawer = null; void act(() => plugin.request('day.remove', { date, id })) } }, 'Remove') : null)
    )
  }

  function newDrawer(date: string, startMin: number, len: number): HTMLElement {
    const key = ticketInput()
    const start = h('input', { type: 'time', step: 900, value: fromMin(startMin) })
    const hours = h('input', { value: String(Math.round((len / 60) * 100) / 100) })
    const desc = h('textarea', { rows: 2 })
    const sync = (): void => {
      const m = parseHours(hours.value)
      const [hh, mm] = start.value.split(':').map(Number)
      if (m && m > 0 && Number.isFinite(hh)) placeSlot(hh * 60 + mm, m)
    }
    start.addEventListener('input', sync)
    hours.addEventListener('input', sync)
    const add = (): void => {
      const minutes = parseHours(hours.value)
      if (minutes === null || minutes <= 0) return say('danger', 'Hours: use 1.5, 1,5 or 1:30.')
      const k = key.value.trim().toUpperCase()
      void act(async () => {
        const day = await plugin.request('day.add', { date, key: k, startTime: start.value.slice(0, 5), minutes, description: desc.value })
        // The new entry is the manual one of this ticket with the highest number.
        const mine = day.entries.filter((e) => e.key === k && e.id.includes('#')).map((e) => e.id)
        drawer = { kind: 'entry', date, id: mine.sort((x, y) => Number(x.split('#')[1]) - Number(y.split('#')[1])).at(-1) as string }
      })
    }
    key.addEventListener('keydown', (ev) => ev.key === 'Enter' && add())
    return shell(
      `New worklog · ${longDay(date)}`,
      h('div', { class: 'muted' }, 'Adds an entry to this day. Review and push it to Tempo from the next screen.'),
      h('label', {}, 'Ticket'), key,
      h('div', { class: 'row' }, h('div', {}, h('label', {}, 'Start'), start), h('div', {}, h('label', {}, 'Hours'), hours)),
      h('label', {}, 'Description'), desc,
      h('div', { class: 'actions' }, h('button', { class: 'primary', disabled: busy, onClick: add }, 'Add'))
    )
  }

  function contextDrawer(w: WeekView, date: string, label: string, from: number): HTMLElement | null {
    const c = w.days.find((d) => d.date === date)?.contexts.find((x) => x.label === label && x.from === from)
    if (!c) return null
    const key = ticketInput()
    const assign = (): void => {
      drawer = null
      void act(() => plugin.request('day.assign', { date, context: label, from: c.from, to: c.to, key: key.value }))
    }
    key.addEventListener('keydown', (ev) => ev.key === 'Enter' && assign())
    return shell(
      h('span', {}, `${label} · ${longDay(date)}`),
      h('div', {}, `${contextSentence(label)}, about ${hrs(c.minutes)} from ${c.startTime}.`),
      h('div', { class: 'muted' }, "This workspace has no ticket key, so the time can't be pushed yet. Give it a ticket: just this stretch joins that ticket's entry for this day."),
      h('label', {}, 'Ticket'),
      h('div', { class: 'row' }, key, h('button', { class: 'primary', disabled: busy, onClick: assign }, 'Assign'))
    )
  }

  function loggedDrawer(w: WeekView, id: string): HTMLElement | null {
    const l = w.logged?.find((x) => x.id === id)
    if (!l) return null
    const start = h('input', { type: 'time', step: 900, value: l.startTime })
    const hours = h('input', { value: String(Math.round((l.minutes / 60) * 100) / 100) })
    const desc = h('textarea', { rows: 3, value: l.description })
    const save = (): void => {
      const minutes = parseHours(hours.value)
      if (minutes === null || minutes <= 0) return say('danger', 'Hours: use 1.5, 1,5 or 1:30.')
      void act(() => plugin.request('logged.update', { id, startTime: start.value.slice(0, 5), minutes, description: desc.value }), 'Saved to Tempo.')
    }
    return shell(
      h('span', {}, keyLink(w, l.key), ` · ${longDay(l.date)}`),
      l.title ? h('div', {}, l.title) : null,
      h('div', { class: 'muted' }, 'In Tempo. Changes are written to Tempo when you save.'),
      h('div', { class: 'row' }, h('div', {}, h('label', {}, 'Start'), start), h('div', {}, h('label', {}, 'Hours'), hours)),
      h('label', {}, 'Description'), desc,
      h('div', { class: 'actions' },
        h('button', { class: 'primary', disabled: busy, onClick: save }, 'Save to Tempo'),
        confirmDelete
          ? h('button', { class: 'danger', disabled: busy, onClick: () => { drawer = null; confirmDelete = false; void act(() => plugin.request('logged.delete', { id }), 'Deleted from Tempo.') } }, 'Click again to delete')
          : h('button', { onClick: () => { confirmDelete = true; render() } }, 'Delete from Tempo')
      )
    )
  }

  function dayDrawer(w: WeekView, date: string): HTMLElement | null {
    const d = w.days.find((x) => x.date === date)
    if (!d) return null
    const bl = blocksOf(w, d)
    const report = h('textarea', { rows: 7, readOnly: true, value: reportText(d) })
    return shell(
      longDay(date),
      h('div', {}, `${hrs(sum(bl.filter((b) => b.kind === 'logged')))} logged, ${hrs(sum(bl.filter((b) => b.kind === 'sugg')))} suggested.`),
      h('div', { class: 'actions' },
        h('button', { class: 'primary', disabled: busy || !w.configured || !bl.some((b) => b.kind === 'sugg'), onClick: () => void review(date) }, 'Review and push suggestions')
      ),
      d.unassigned.length ? h('h3', {}, `${d.unassigned.length} commit(s) without a ticket`) : null,
      ...d.unassigned.map((c) => {
        const key = ticketInput()
        const assign = (): void => void act(() => plugin.request('day.assign', { date, hash: c.hash, key: key.value }))
        key.addEventListener('keydown', (ev) => ev.key === 'Enter' && assign())
        return h('div', { class: 'item' }, `${clock(c.ts)} ${c.subject}`, h('div', { class: 'muted' }, c.repo), h('div', { class: 'row' }, key, h('button', { onClick: assign }, 'Assign')))
      }),
      h('h3', {}, 'Report'),
      report,
      h('div', { class: 'actions' }, h('button', {
        onClick: async () => {
          report.select()
          try {
            await navigator.clipboard.writeText(report.value)
            say('success', 'Report copied.')
          } catch {
            say('warning', 'Selected: press Ctrl+C to copy.')
          }
        }
      }, 'Copy'))
    )
  }

  async function review(date: string, id?: string): Promise<void> {
    busy = true
    render()
    try {
      const p = await plugin.request('push.preview', { date, id }, { timeoutMs: 60_000 })
      if (!p.worklogs.length) message = { tone: 'warning', text: 'Nothing to push.' }
      else drawer = { kind: 'push', date, id, destination: p.destination, worklogs: p.worklogs }
    } catch (err) {
      message = { tone: 'danger', text: errText(err) }
    }
    busy = false
    render()
  }

  function pushDrawer(d: Extract<Drawer, { kind: 'push' }>): HTMLElement {
    const to = d.destination === 'tempo' ? 'Tempo' : 'Jira'
    return shell(
      `Push ${d.worklogs.length} worklog(s) to ${to}?`,
      h('div', { class: 'muted' }, longDay(d.date)),
      ...d.worklogs.map((x) => h('div', { class: 'item' }, `${x.startTime}  ${x.key}  ${formatMinutes(x.seconds / 60)}`, x.description ? h('div', { class: 'muted' }, x.description) : null)),
      h('h3', {}, 'Request bodies'),
      h('pre', {}, JSON.stringify(d.worklogs.map((x) => x.body), null, 2)),
      h('div', { class: 'actions' },
        h('button', {
          class: 'primary', disabled: busy, onClick: () => void act(async () => {
            const { results } = await plugin.request('push.commit', { date: d.date, id: d.id }, { timeoutMs: 120_000 })
            drawer = null
            const bad = results.filter((r) => !r.ok)
            if (bad.length) throw new Error(`${results.length - bad.length} pushed, ${bad.length} failed:\n${bad.map((r) => `${r.key}: ${r.error}`).join('\n')}`)
          }, `${d.worklogs.length} worklog(s) pushed to ${to}.`)
        }, 'Push now'),
        h('button', { onClick: () => { drawer = null; render() } }, 'Cancel')
      )
    )
  }

  function setupDrawer(s: SetupStatus): HTMLElement {
    const dest = h('select', {}, h('option', { value: 'tempo' }, 'Tempo'), h('option', { value: 'jira' }, 'Jira (native worklog)'))
    dest.value = s.destination
    const tempoToken = h('input', { type: 'password', placeholder: s.tempoToken ? 'Set (leave empty to keep)' : 'Not set' })
    const jiraToken = h('input', { type: 'password', placeholder: s.jiraToken ? 'Set (leave empty to keep)' : 'Not set' })
    const url = h('input', { value: s.jiraBaseUrl, placeholder: s.orcaJira ? `Empty: ${s.orcaJira.siteUrl}` : 'https://your-site.atlassian.net' })
    const email = h('input', { value: s.jiraEmail, placeholder: s.orcaJira ? `Empty: ${s.orcaJira.email}` : 'you@example.com' })
    const tempoBox = h('div', {}, h('label', {}, 'Tempo API token'), tempoToken)
    const reminder = h('input', { type: 'time', value: s.reminderTime })
    const repeat = h('input', { type: 'number', min: 0, max: 480, step: 5, value: String(s.reminderRepeatMinutes) })
    const workday = h('input', { type: 'number', min: 0, max: 24, step: 0.5, value: String(s.workdayAlertHours) })
    const desktop = h('input', { type: 'checkbox', checked: s.desktopNotify })
    const sync = (): void => {
      tempoBox.style.display = dest.value === 'tempo' ? '' : 'none'
    }
    dest.addEventListener('change', sync)
    sync()
    const save = async (): Promise<boolean> => {
      try {
        await orca.settings.set('destination', dest.value)
        await orca.settings.set('jiraBaseUrl', url.value.trim())
        await orca.settings.set('jiraEmail', email.value.trim())
        await orca.settings.set('reminderTime', reminder.value.slice(0, 5))
        await orca.settings.set('reminderRepeatMinutes', Math.max(0, Math.min(480, Math.round(Number(repeat.value) || 0))))
        await orca.settings.set('workdayAlertHours', Math.max(0, Math.min(24, Number(workday.value) || 0)))
        await orca.settings.set('desktopNotify', desktop.checked)
        if (tempoToken.value.trim()) await orca.secrets.set('tempoToken', tempoToken.value.trim())
        if (jiraToken.value.trim()) await orca.secrets.set('jiraToken', jiraToken.value.trim())
        return true
      } catch (err) {
        say('danger', errText(err))
        return false
      }
    }
    return shell(
      'Setup',
      s.protection === 'unavailable' ? h('div', { class: 'note warning' }, 'Orca cannot encrypt secrets on this system, so tokens cannot be saved here.') : null,
      s.orcaJira
        ? h('div', { class: 'note success' }, `Using Orca's Jira connection: ${s.orcaJira.siteUrl} (${s.orcaJira.email}). Titles, issue ids and your account come from there.`)
        : h('div', { class: 'note' }, 'No Jira connection in Orca: connect Jira in Orca, or fill in the Jira account below.'),
      h('label', {}, 'Post worklogs to'), dest,
      tempoBox,
      h('h3', {}, s.orcaJira ? 'Jira (optional)' : 'Jira account'),
      h('div', { class: 'muted' }, s.orcaJira ? 'Leave URL and email empty to use Orca’s connection. A Jira API token is only needed to post Jira (native) worklogs.' : 'Needed for titles and issue ids.'),
      h('label', {}, 'Jira base URL'), url,
      h('label', {}, 'Jira email'), email,
      h('label', {}, 'Jira API token'), jiraToken,
      h('h3', {}, 'Reminders'),
      h('div', { class: 'muted' }, 'Shown inside Orca: the status bar item turns amber (click it to dismiss) and the calendar shows a banner.'),
      h('label', {}, 'Remind me to log hours at (weekdays; empty = off)'), reminder,
      h('label', {}, 'Then remind again every (minutes) while hours wait to be pushed; 0 = once'), repeat,
      h('label', {}, 'Notify this many hours after my first tracked work (0 = off)'), workday,
      h('label', { class: 'check' }, desktop, 'Also show a Windows/macOS desktop notification'),
      h('div', { class: 'actions' }, h('button', {
        onClick: async () => {
          try {
            const r = await plugin.request('notify.test')
            say(r.delivered ? 'success' : 'warning', r.delivered
              ? 'Test notification sent. Nothing on screen? Check that Windows notifications are on for Orca (Settings, System, Notifications) and that Do not disturb is off.'
              : 'Orca could not show a notification here.')
          } catch (err) {
            say('danger', errText(err))
          }
        }
      }, 'Send test desktop notification')),
      h('div', { class: 'muted', style: 'margin-top: 8px' }, 'Tempo token: Tempo, Settings, API integration. Jira token: id.atlassian.com, Security, API tokens. Hours per day, rounding, idle time and ticket keys are in Orca Settings.'),
      h('div', { class: 'actions' },
        h('button', { class: 'primary', disabled: busy, onClick: async () => { if (await save()) { message = { tone: 'success', text: 'Saved.' }; await load() } } }, 'Save'),
        h('button', {
          disabled: busy, onClick: async () => {
            if (!(await save())) return
            busy = true
            render()
            try {
              const r = await plugin.request('auth.test', undefined, { timeoutMs: 60_000 })
              message = { tone: r.ok ? 'success' : 'danger', text: r.message }
            } catch (err) {
              message = { tone: 'danger', text: errText(err) }
            }
            busy = false
            await load()
          }
        }, 'Save and test connection')
      )
    )
  }

  function drawerView(w: WeekView): HTMLElement | null {
    if (!drawer) return null
    const el = ((): HTMLElement | null => {
      switch (drawer.kind) {
        case 'entry': return entryDrawer(w, drawer.date, drawer.id)
        case 'logged': return loggedDrawer(w, drawer.id)
        case 'context': return contextDrawer(w, drawer.date, drawer.label, drawer.from)
        case 'day': return dayDrawer(w, drawer.date)
        case 'new': return newDrawer(drawer.date, drawer.start, drawer.minutes)
        case 'push': return pushDrawer(drawer)
        case 'setup': return status ? setupDrawer(status) : null
      }
    })()
    // Everything but setup comes up from the bottom, so the calendar stays visible.
    if (el && drawer.kind !== 'setup') el.classList.add('sheet')
    return el
  }

  // ---- render ----------------------------------------------------------------------------

  // A rebuild between pointerdown and click would swallow the click (or cancel a drag): wait.
  let pointerDown = false
  let deferred = false
  document.addEventListener('pointerdown', (ev) => {
    pointerDown = true
    if (menu && !(ev.target as HTMLElement).closest?.('.menu')) {
      menu = null
      render()
    }
  }, true)
  document.addEventListener(
    'pointerup',
    () => {
      pointerDown = false
      if (deferred) {
        deferred = false
        setTimeout(render, 0)
      }
    },
    true
  )

  let wasNarrow: boolean | null = null
  function render(): void {
    if (pointerDown) {
      deferred = true
      return
    }
    const focused = document.activeElement
    if (focused && root.contains(focused) && (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.tagName === 'SELECT')) {
      // Never rebuild under someone typing; the next render after they leave the field catches up.
      focused.addEventListener('blur', () => setTimeout(render, 0), { once: true })
      return
    }
    const w = week
    const narrow = root.clientWidth < NARROW
    wasNarrow = narrow
    const app = h('div', { class: 'app' })
    if (!w) {
      app.append(message ? h('div', { class: `note ${message.tone}` }, message.text) : h('div', { class: 'note' }, 'Reading the week…'))
    } else {
      const toasts = notes(w).filter((n): n is Node => Boolean(n))
      app.append(toolbar(w), calendar(w, narrow), legend(w, narrow))
      if (toasts.length) app.append(h('div', { class: 'toasts' }, ...toasts))
      const dv = drawerView(w)
      if (dv) app.append(dv)
      if (menu) app.append(menuView(menu))
    }
    root.replaceChildren(app)
    // A bottom sheet covers the end of the day: pad the scroll area by its height so it can scroll past.
    const sheet = app.querySelector<HTMLElement>('.drawer.sheet')
    const scroll = app.querySelector<HTMLElement>('.scroll')
    if (sheet && scroll) scroll.style.paddingBottom = `${sheet.offsetHeight}px`
    // Restore scroll in the same frame as the rebuild; doing it in a rAF flashed the top of the day on every render.
    if (scroll) scroll.scrollTop = Number(scroll.dataset.top)
  }

  new ResizeObserver(() => {
    if ((root.clientWidth < NARROW) !== wasNarrow) render()
  }).observe(root)
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && (drawer || menu)) {
      drawer = null
      menu = null
      render()
    }
  })
  render()
  return load(true, true)
}
