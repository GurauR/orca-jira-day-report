// Pure calendar geometry: minutes, snapping, overlap lanes, the visible hour range.

export const SNAP = 15

export const toMin = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

export const fromMin = (minutes: number): string => {
  const t = Math.max(0, Math.min(minutes, 23 * 60 + 59))
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

export const snap = (minutes: number, step = SNAP): number => Math.round(minutes / step) * step

export type Span = { id: string; start: number; end: number }

/**
 * Side-by-side lanes for overlapping blocks of one day, as calendars draw them: each block gets
 * a lane, and every block of an overlapping cluster shares that cluster's lane count.
 */
export function lanes(spans: Span[]): Map<string, { lane: number; of: number }> {
  const out = new Map<string, { lane: number; of: number }>()
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end)
  let cluster: Span[] = []
  let laneEnds: number[] = []
  let clusterEnd = -Infinity
  const close = (): void => {
    for (const s of cluster) out.get(s.id)!.of = laneEnds.length
    cluster = []
    laneEnds = []
  }
  for (const s of sorted) {
    if (s.start >= clusterEnd) close()
    let lane = laneEnds.findIndex((end) => end <= s.start)
    if (lane < 0) lane = laneEnds.push(0) - 1
    laneEnds[lane] = s.end
    out.set(s.id, { lane, of: 1 })
    cluster.push(s)
    clusterEnd = Math.max(clusterEnd === -Infinity ? s.end : clusterEnd, s.end)
  }
  close()
  return out
}

/** Whole hours to show: 07 to 20, widened to fit every block. */
export function hourRange(spans: Span[], from = 7, to = 20): [number, number] {
  let lo = from * 60
  let hi = to * 60
  for (const s of spans) {
    lo = Math.min(lo, s.start)
    hi = Math.max(hi, s.end)
  }
  return [Math.floor(lo / 60), Math.min(24, Math.ceil(hi / 60))]
}
