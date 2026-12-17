// The sums behind the production report. Everything is in units first (kg ÷ pack size where
// something was made in bulk). Kept apart from the page so the rules can be tested.
import type { Stage } from './batches'

export type CancelCode = 'mistake' | 'stock' | 'staff' | 'machine' | 'other'
export const CANCEL_NAMES: Record<CancelCode, string> = {
  mistake: 'Entry mistake', stock: 'No stock', staff: 'No staff', machine: 'Machine', other: 'Other',
}

export interface ROut { made_on: string; units: number; output_kg: number | null; input_kg: number | null; grammage_g: number | null }
export interface RBatch {
  id: string; batch_no: string | null; planned_date: string | null; units_planned: number | null; grammage_g: number | null; stage: Stage
  made_kg: number | null; made_on: string | null; from_lot: string | null; kept_in_bulk: boolean
  cancel_reason: string | null; cancel_code: CancelCode | null
  maker: { name: string } | null
  product: { name: string; sku: string }
  outputs: ROut[]
  lots: { moves: { kg: number; kind: string }[] }[]
}

const OPEN: Stage[] = ['planned', 'made', 'manufacturing', 'filling', 'qc', 'done']
const add = (xs: number[]) => xs.reduce((s, x) => s + x, 0)
const kgOf = (o: ROut, g: number | null) => Number(o.output_kg ?? (o.units * Number(o.grammage_g ?? g ?? 0)) / 1000)

/** Why a batch was cancelled. Older ones only have typed text ("Error", "double entry"). */
export function cancelCode(b: Pick<RBatch, 'cancel_code' | 'cancel_reason'>): CancelCode {
  if (b.cancel_code) return b.cancel_code
  const t = (b.cancel_reason ?? '').toLowerCase()
  if (/err|eror|mistake|wrong|test|double|duplicate/.test(t)) return 'mistake'
  return /stock|material/.test(t) ? 'stock' : /staff|worker|labou?r/.test(t) ? 'staff' : /machine|power/.test(t) ? 'machine' : 'other'
}

/** kg made and the day: Making done / received, or what went into filling when that step was skipped. */
export function madeOf(b: Pick<RBatch, 'made_kg' | 'made_on' | 'from_lot' | 'outputs' | 'grammage_g'>): { kg: number; on: string }[] {
  if (b.from_lot) return []
  if (b.made_kg != null) return b.made_on ? [{ kg: Number(b.made_kg), on: b.made_on }] : []
  return b.outputs.map((o) => ({ kg: Number(o.input_kg ?? kgOf(o, b.grammage_g)), on: o.made_on }))
}

/** Units of the batch's own pack size in so many kg. */
export const unitsIn = (kg: number, g: number | null) => (g ? (kg * 1000) / Number(g) : 0)
/** kg this batch put into bulk stock. */
export const toBulkKg = (b: Pick<RBatch, 'lots'>) => add((b.lots ?? []).flatMap((l) => l.moves).filter((m) => m.kind === 'in').map((m) => Number(m.kg)))

/** Planned = on time + late + missed + still to do + cancelled. */
export interface PlanSplit { planned: number; onTime: number; late: number; missed: number; todo: number; cancelled: number }
export const NO_PLAN: PlanSplit = { planned: 0, onTime: 0, late: 0, missed: 0, todo: 0, cancelled: 0 }

function split(b: RBatch, plan: number, onTimeDone: number, lateDone: number, open: boolean, today: string): PlanSplit {
  const onTime = Math.min(plan, onTimeDone)
  const late = Math.min(plan - onTime, lateDone)
  const rest = plan - onTime - late
  const cancelled = b.stage === 'cancelled' ? rest : 0
  const todo = !cancelled && open && b.planned_date! >= today ? rest : 0
  return { planned: plan, onTime, late, cancelled, todo, missed: rest - cancelled - todo }
}

/** What one planned batch counts for, for making and for filling. A batch kept in bulk was a making
 *  job only, and one filled from bulk is a filling job only, so nothing is counted twice.
 *  Entry mistakes count for nothing. */
export function planOf(b: RBatch, today: string): { make: PlanSplit | null; fill: PlanSplit | null } {
  const u = b.units_planned ?? 0
  if (!u || !b.planned_date || (b.stage === 'cancelled' && cancelCode(b) === 'mistake')) return { make: null, fill: null }
  const g = b.grammage_g
  const isOpen = OPEN.includes(b.stage)
  const day = b.planned_date
  // Anything entered on a batch that was then cancelled never happened.
  const done = b.stage !== 'cancelled'
  const made = (done ? madeOf(b) : []).map((m) => ({ on: m.on, units: unitsIn(m.kg, g) }))
  const filled = (done ? b.outputs : []).map((o) => ({ on: o.made_on, units: g ? unitsIn(kgOf(o, g), g) : o.units }))
  const tot = (xs: { on: string; units: number }[], ok: boolean) => add(xs.filter((x) => (x.on <= day) === ok).map((x) => x.units))
  const fillPlan = b.kept_in_bulk ? Math.min(u, add(filled.map((x) => x.units))) : Math.max(0, u - (done ? unitsIn(toBulkKg(b), g) : 0))
  return {
    make: b.from_lot ? null : split(b, u, tot(made, true), tot(made, false), isOpen && b.made_kg == null, today),
    fill: fillPlan > 0 ? split(b, fillPlan, tot(filled, true), tot(filled, false), isOpen, today) : null,
  }
}

export function addPlans(xs: (PlanSplit | null)[]): PlanSplit {
  const t = { ...NO_PLAN }
  for (const x of xs) if (x) for (const k of Object.keys(t) as (keyof PlanSplit)[]) t[k] += x[k]
  return t
}

// ---------- packing ----------

export interface FillOut extends ROut {
  batch_id: string; created_at: string; packed_by: string | null
  start_time: string | null; end_time: string | null; break_min: number | null
  batch: { grammage_g: number | null; made_kg: number | null; maker: { name: string } | null }
}
/** One "Filling done": its lines (one per pack size) share the team and the time. */
export interface FillJob<T extends FillOut = FillOut> { key: string; day: string; lines: T[]; units: number; names: string[]; minutes: number | null }

/** Came already packed from a manufacturer, so our team didn't fill it. */
export const cameFilled = (o: Pick<FillOut, 'batch'>) => !!o.batch.maker && o.batch.made_kg == null

export function minutesOf(o: Pick<FillOut, 'start_time' | 'end_time' | 'break_min'>): number | null {
  if (!o.start_time || !o.end_time) return null
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
  const n = m(o.end_time) - m(o.start_time) - (o.break_min ?? 0)
  return n > 0 ? n : null
}

export function fillJobs<T extends FillOut>(outs: T[]): FillJob<T>[] {
  const jobs = new Map<string, FillJob<T>>()
  for (const o of outs) {
    if (cameFilled(o)) continue
    const key = `${o.batch_id}|${o.created_at}`
    const j = jobs.get(key) ?? {
      key, day: o.made_on, lines: [], units: 0, minutes: minutesOf(o),
      names: [...new Set((o.packed_by ?? '').split(',').map((n) => n.trim()).filter(Boolean))],
    }
    j.lines.push(o)
    j.units += o.units
    jobs.set(key, j)
  }
  return [...jobs.values()].filter((j) => j.units > 0)
}

/** Units per person per hour, from jobs with a start and end time. */
export function perHour(jobs: FillJob[]): number | null {
  const t = jobs.filter((j) => j.minutes && j.names.length)
  const hours = add(t.map((j) => (j.names.length * j.minutes!) / 60))
  return hours ? add(t.map((j) => j.units)) / hours : null
}

/** Units per person per day. People = different names that day; jobs without names are left out. */
export function packing(jobs: FillJob[]) {
  const named = jobs.filter((j) => j.names.length)
  const days = [...new Set(jobs.map((j) => j.day))].sort().map((day) => {
    const js = named.filter((j) => j.day === day)
    const people = new Set(js.flatMap((j) => j.names)).size
    const units = add(js.map((j) => j.units))
    return { day, people, units, all: add(jobs.filter((j) => j.day === day).map((j) => j.units)), perPerson: people ? units / people : null, perHour: perHour(js) }
  })
  const personDays = add(days.map((d) => d.people))
  return {
    days, personDays, perPerson: personDays ? add(days.map((d) => d.units)) / personDays : null, perHour: perHour(named),
    peoplePerDay: days.filter((d) => d.people).length ? personDays / days.filter((d) => d.people).length : null,
    noNames: jobs.length - named.length, oneName: named.filter((j) => j.names.length === 1).length, jobs: jobs.length,
  }
}

/** Per pack size: units per person in one filling job, and per hour. A job with several sizes shares
 *  its people and time by units. */
export function bySize(jobs: FillJob[]) {
  const m = new Map<number, { size: number; units: number; named: number; people: number; timed: number; hours: number }>()
  for (const j of jobs) for (const l of j.lines) {
    const size = Number(l.grammage_g ?? l.batch.grammage_g ?? 0)
    const r = m.get(size) ?? { size, units: 0, named: 0, people: 0, timed: 0, hours: 0 }
    const share = l.units / j.units
    r.units += l.units
    if (j.names.length) { r.named += l.units; r.people += j.names.length * share }
    if (j.names.length && j.minutes) { r.timed += l.units; r.hours += (j.names.length * share * j.minutes) / 60 }
    m.set(size, r)
  }
  return [...m.values()].sort((a, b) => a.size - b.size)
    .map((r) => ({ size: r.size, units: r.units, perPerson: r.people ? r.named / r.people : null, perHour: r.hours ? r.timed / r.hours : null }))
}

// ---------- loss ----------

/** kg in, kg out (filled + kept in bulk) for a finished batch we filled; null when it can't be worked out. */
export function lossOf(b: RBatch): { in: number; out: number; units: number } | null {
  if (b.stage !== 'moved' || b.kept_in_bulk || !b.outputs.length || (b.maker && b.made_kg == null)) return null
  const inKg = b.made_kg != null ? Number(b.made_kg) : add(b.outputs.map((o) => Number(o.input_kg ?? 0)))
  if (!inKg) return null
  const out = add(b.outputs.map((o) => kgOf(o, b.grammage_g))) + toBulkKg(b)
  return { in: inKg, out, units: unitsIn(inKg - out, b.grammage_g) }
}

// ---------- the four groups: made / packed, at Atom / at a manufacturer ----------

export type Flow = 'packedAtom' | 'madeAtom' | 'madeMaker' | 'packedMaker'
export interface FlowLine { flow: Flow; on: string; units: number; kg: number; sku: string; name: string; size: number | null; maker: string | null }
type FlowBatch = Pick<RBatch, 'made_kg' | 'made_on' | 'from_lot' | 'outputs' | 'grammage_g' | 'stage' | 'maker' | 'product'>
type FlowOut = ROut & { batch: { grammage_g: number | null; made_kg: number | null; maker: { name: string } | null; lot?: { maker: { name: string } | null } | null; product: { name: string; sku: string } } }

/** `batches` = with a "made" entry in the period; `outs` = packs entered in the period (none cancelled).
 *  Packs that came ready from a manufacturer were made there too, so they are in both of its groups.
 *  Filling from bulk is packing only: that bulk was counted as made on the day it was made. */
export function flowsOf(batches: FlowBatch[], outs: FlowOut[]): FlowLine[] {
  const lines: FlowLine[] = []
  for (const b of batches) {
    if (b.stage === 'cancelled' || b.made_kg == null) continue
    for (const m of madeOf(b)) lines.push({
      flow: b.maker ? 'madeMaker' : 'madeAtom', on: m.on, units: unitsIn(m.kg, b.grammage_g), kg: m.kg,
      sku: b.product.sku, name: b.product.name, size: b.grammage_g, maker: b.maker?.name ?? null,
    })
  }
  for (const o of outs) {
    const size = o.grammage_g ?? o.batch.grammage_g
    const line = { on: o.made_on, units: o.units, kg: kgOf(o, size), sku: o.batch.product.sku, name: o.batch.product.name, size }
    const came = cameFilled(o)
    lines.push({ ...line, flow: came ? 'packedMaker' : 'packedAtom', maker: came ? o.batch.maker!.name : null })
    if (o.batch.made_kg != null || o.batch.lot) continue
    if (came) lines.push({ ...line, flow: 'madeMaker', maker: o.batch.maker!.name })
    else {
      const kg = Number(o.input_kg ?? line.kg)
      lines.push({ ...line, flow: 'madeAtom', kg, units: unitsIn(kg, size), maker: null })
    }
  }
  return lines
}
