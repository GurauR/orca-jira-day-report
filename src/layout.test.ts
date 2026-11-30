import { assert, test } from 'orca/testing'
import { fromMin, hourRange, lanes, snap, toMin } from './layout'

test('minutes, clock and snapping', () => {
  assert.equal(toMin('09:45'), 585)
  assert.equal(fromMin(585), '09:45')
  assert.equal(fromMin(-10), '00:00')
  assert.equal(fromMin(2000), '23:59')
  assert.equal(snap(52), 45)
  assert.equal(snap(53), 60)
})

test('overlapping blocks share lanes, separate ones get the full width', () => {
  const l = lanes([
    { id: 'a', start: 540, end: 600 },
    { id: 'b', start: 570, end: 630 },
    { id: 'c', start: 600, end: 660 },
    { id: 'd', start: 700, end: 760 }
  ])
  assert.deepEqual(l.get('a'), { lane: 0, of: 2 })
  assert.deepEqual(l.get('b'), { lane: 1, of: 2 })
  assert.deepEqual(l.get('c'), { lane: 0, of: 2 }, 'reuses the lane a freed')
  assert.deepEqual(l.get('d'), { lane: 0, of: 1 })
})

test('the hour range widens to fit early and late blocks', () => {
  assert.deepEqual(hourRange([]), [7, 20])
  assert.deepEqual(hourRange([{ id: 'x', start: 6 * 60 + 30, end: 21 * 60 + 15 }]), [6, 22])
})
