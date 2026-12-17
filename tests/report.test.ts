// The report rules agreed with Jay on 17 Dec 2026.
import { describe, expect, it } from 'vitest'
import { bySize, cancelCode, fillJobs, flowsOf, lossOf, madeOf, packing, planOf, type FillOut, type RBatch } from '../src/lib/report'

const T = '2026-12-17'
const B = (x: Partial<RBatch>): RBatch => ({
  id: '1', batch_no: 'X', planned_date: '2026-12-16', units_planned: 100, grammage_g: 30, stage: 'moved', made_kg: 3, made_on: '2026-12-16', from_lot: null,
  kept_in_bulk: false, cancel_reason: null, cancel_code: null, maker: null, product: { name: 'P', sku: 'P' }, outputs: [], lots: [], ...x,
})
const O = (made_on: string, units: number, g = 30) => ({ made_on, units, output_kg: (units * g) / 1000, input_kg: null, grammage_g: g })

describe('plan', () => {
  it('splits on time, late and missed', () => {
    const { fill } = planOf(B({ outputs: [O('2026-12-16', 60), O('2026-12-17', 30)] }), T)
    expect(fill).toMatchObject({ planned: 100, onTime: 60, late: 30, missed: 10, todo: 0, cancelled: 0 })
  })
  it('kept in bulk is a making job only, filled from bulk a filling job only', () => {
    const kept = planOf(B({ kept_in_bulk: true, lots: [{ moves: [{ kg: 3, kind: 'in' }] }] }), T)
    expect(kept.fill).toBeNull()
    expect(kept.make!.onTime).toBeCloseTo(100)
    const from = planOf(B({ from_lot: 'l', outputs: [O('2026-12-16', 100)] }), T)
    expect(from.make).toBeNull()
    expect(from.fill!.onTime).toBe(100)
  })
  it('another pack size counts by weight, and kg put aside is not missed', () => {
    expect(planOf(B({ outputs: [O('2026-12-16', 6, 500)] }), T).fill!.missed).toBeCloseTo(0)
    expect(planOf(B({ outputs: [O('2026-12-16', 50)], lots: [{ moves: [{ kg: 1.5, kind: 'in' }, { kg: -1, kind: 'take' }] }] }), T).fill).toMatchObject({ planned: 50, onTime: 50, missed: 0 })
  })
  it('open: to do until the day has passed, then missed. Made but not filled only misses filling', () => {
    expect(planOf(B({ stage: 'planned', made_kg: null, made_on: null, planned_date: T }), T).fill!.todo).toBe(100)
    const late = planOf(B({ stage: 'made' }), T)
    expect(late.fill!.missed).toBe(100)
    expect(late.make!.missed).toBeCloseTo(0)
  })
  it('entry mistakes count for nothing, real cancellations do', () => {
    expect(planOf(B({ stage: 'cancelled', made_kg: null, cancel_reason: 'Error' }), T).fill).toBeNull()
    expect(planOf(B({ stage: 'cancelled', made_kg: null, cancel_reason: 'Stock issue' }), T).fill!.cancelled).toBe(100)
    expect(['errors', 'double entry', 'test batch', 'Stock issue', 'production with held'].map((r) => cancelCode({ cancel_code: null, cancel_reason: r })))
      .toEqual(['mistake', 'mistake', 'mistake', 'stock', 'other'])
  })
  it('made: skipped making uses what went into filling', () => {
    expect(madeOf(B({ made_kg: null, outputs: [{ ...O('2026-12-16', 100), input_kg: 3.2 }] }))).toEqual([{ kg: 3.2, on: '2026-12-16' }])
  })
})

const F = (batch_id: string, made_on: string, units: number, packed_by: string | null, x: Partial<FillOut> = {}): FillOut => ({
  ...O(made_on, units), batch_id, created_at: `${made_on}${batch_id}`, packed_by, start_time: null, end_time: null, break_min: null,
  batch: { grammage_g: 30, made_kg: 3, maker: null }, ...x,
})

describe('packing', () => {
  it('one person on two batches counts once a day; packed at a manufacturer is left out', () => {
    const p = packing(fillJobs([
      F('a', '2026-12-16', 300, 'Sunil, Sujal'), F('b', '2026-12-16', 100, 'Sunil'), F('c', '2026-12-15', 200, 'Sunil'),
      F('d', '2026-12-16', 900, null, { batch: { grammage_g: 30, made_kg: null, maker: { name: 'M' } } }),
    ]))
    expect(p.days.map((d) => [d.people, d.perPerson])).toEqual([[1, 200], [2, 200]])
    expect(p.perPerson).toBe(200)
  })
  it('time is counted once for a job with two sizes, minus the break', () => {
    const t = { start_time: '10:00:00', end_time: '11:30:00', break_min: 30 }
    const jobs = fillJobs([F('a', '2026-12-16', 150, 'Sunil, Sujal', t), F('a', '2026-12-16', 50, 'Sunil, Sujal', { ...t, grammage_g: 500 })])
    expect(jobs).toHaveLength(1)
    expect(packing(jobs).perHour).toBe(100)
    expect(bySize(jobs).map((s) => [s.size, s.perPerson, s.perHour])).toEqual([[30, 100, 100], [500, 100, 100]])
  })
  it('jobs without names do not change units per person', () => {
    const p = packing(fillJobs([F('a', '2026-12-16', 100, 'Sunil'), F('b', '2026-12-16', 500, null)]))
    expect([p.perPerson, p.noNames, p.days[0].all]).toEqual([100, 1, 600])
  })
})

it('loss: made minus filled minus bulk', () => {
  const l = lossOf(B({ outputs: [O('2026-12-16', 80)], lots: [{ moves: [{ kg: 0.3, kind: 'in' }] }] }))!
  expect(l.in - l.out).toBeCloseTo(0.3)
  expect(lossOf(B({ maker: { name: 'M' }, made_kg: null, outputs: [O('2026-12-16', 80)] }))).toBeNull()
})

it('four groups: made and packed, at Atom and at a manufacturer', () => {
  const M = { name: 'M' }, product = { name: 'P', sku: 'P' }
  const out = (units: number, batch: object, x = {}) => ({ ...O('2026-12-16', units), ...x, batch: { grammage_g: 30, made_kg: null, maker: null, product, ...batch } })
  const lines = flowsOf(
    [B({}), B({ maker: M, made_kg: 6 }), B({ from_lot: 'l', made_kg: 3 }), B({ stage: 'cancelled', made_kg: 9 })],
    [out(90, { made_kg: 3 }), out(150, { made_kg: 6, maker: M }), out(70, { made_kg: 3, lot: { maker: M } }), out(500, { maker: M }), out(10, {}, { input_kg: 0.6 })],
  )
  const tot = (f: string) => Math.round(lines.filter((l) => l.flow === f).reduce((s, l) => s + l.units, 0))
  expect([tot('packedAtom'), tot('madeAtom'), tot('madeMaker'), tot('packedMaker')]).toEqual([320, 120, 700, 500])
})
