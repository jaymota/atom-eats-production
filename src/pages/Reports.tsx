// Daily, weekly and monthly production reports: did we hit the plan, who made it, how fast we
// packed, and where we lost. Units first. The sums are in lib/report.ts. Download any period as
// Excel, including a Plan sheet and a Production log (batch no., MFG/EXP dates) for QA and audit.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button, Card } from '../components/ui'
import {
  PACK_NAMES, STAGE_NAMES, addDays, dayLabel, fmtN, lossPct, mondayOf, todayIST, type Batch, type Output, type PackType, type Stage,
} from '../lib/batches'
import { dotDate, expiryDate } from '../lib/label'
import { CATEGORIES, sizeText } from '../lib/products'
import {
  CANCEL_NAMES, NO_PLAN, addPlans, bySize, cameFilled, cancelCode, fillJobs, lossOf, madeOf, packing, planOf, unitsIn,
  type CancelCode, type PlanSplit, type RBatch,
} from '../lib/report'
import { supabase } from '../lib/supabase'

type Kind = 'day' | 'week' | 'month'

interface OutRow extends Output {
  created_by: string | null
  batch: {
    stage: Stage; batch_no: string | null; pack_type: PackType; grammage_g: number | null; planned_date: string | null; made_on: string | null; made_kg: number | null
    workers: string[]; made_workers: string[]; maker: { name: string } | null
    /** Filled from bulk: the lot, and who made it. */
    lot?: { maker: { name: string } | null } | null
    product: { name: string; sku: string; category: string | null; shelf_life_months: number | null }
  }
}
type PlanRow = RBatch & Pick<Batch, 'pack_type' | 'imported' | 'created_at' | 'notes'> & { created_by: string | null }
interface BulkLot { id: string; batch_no: string | null; made_on: string; kg_left: number; product: { name: string; grammage_g: number | null } }

function period(kind: Kind, anchor: string) {
  if (kind === 'day') {
    const t = todayIST()
    const when = anchor === t ? 'Today · ' : anchor === addDays(t, -1) ? 'Yesterday · ' : ''
    return { from: anchor, to: anchor, label: `${when}${dayLabel(anchor, { weekday: true, year: true })}` }
  }
  if (kind === 'week') {
    const from = mondayOf(anchor)
    return { from, to: addDays(from, 6), label: `${dayLabel(from, {})} – ${dayLabel(addDays(from, 6), { year: true })}` }
  }
  const from = `${anchor.slice(0, 7)}-01`
  const next = new Date(`${from}T00:00:00Z`)
  next.setUTCMonth(next.getUTCMonth() + 1)
  const to = addDays(next.toISOString().slice(0, 10), -1)
  return { from, to, label: new Date(`${from}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', month: 'long', year: 'numeric' }) }
}

function shift(kind: Kind, from: string, n: number) {
  if (kind === 'day') return addDays(from, n)
  if (kind === 'week') return addDays(from, 7 * n)
  const d = new Date(`${from}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + n)
  return d.toISOString().slice(0, 10)
}

async function fetchOutputs(from: string, to: string): Promise<OutRow[]> {
  const out: OutRow[] = []
  for (let i = 0; ; i += 1000) {
    const { data } = await supabase.from('batch_outputs')
      .select('*, batch:batches(stage, batch_no, pack_type, grammage_g, planned_date, made_on, made_kg, workers, made_workers, maker:manufacturers(name), lot:bulk_lots!batches_from_lot_fkey(maker:manufacturers(name)), product:products(name, sku, category, shelf_life_months))')
      .gte('made_on', from).lte('made_on', to).order('made_on').range(i, i + 999)
    // Packs entered on a batch that was then cancelled never happened.
    out.push(...((data ?? []) as unknown as OutRow[]).filter((o) => o.batch.stage !== 'cancelled'))
    if (!data || data.length < 1000) return out
  }
}

const PLAN_SELECT = 'id, batch_no, units_planned, planned_date, stage, grammage_g, pack_type, imported, created_at, created_by, cancel_reason, cancel_code, made_kg, made_on, notes, from_lot, kept_in_bulk, maker:manufacturers(name), product:products(name, sku), outputs:batch_outputs(made_on, units, output_kg, input_kg, grammage_g), lots:bulk_lots!bulk_lots_batch_id_fkey(moves:bulk_moves(kg, kind))'

/** Batches planned in the period, or made in it. */
async function fetchBatches(by: 'planned_date' | 'made_on', from: string, to: string): Promise<PlanRow[]> {
  const out: PlanRow[] = []
  for (let i = 0; ; i += 1000) {
    const { data } = await supabase.from('batches').select(PLAN_SELECT).gte(by, from).lte(by, to).order(by).order('id').range(i, i + 999)
    out.push(...((data ?? []) as unknown as PlanRow[]))
    if (!data || data.length < 1000) return out
  }
}

/** Batches whose last filling was in the period, for loss. */
async function fetchFinished(outs: OutRow[], to: string): Promise<PlanRow[]> {
  const ids = [...new Set(outs.map((o) => o.batch_id))]
  const out: PlanRow[] = []
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await supabase.from('batches').select(PLAN_SELECT).in('id', ids.slice(i, i + 100))
    out.push(...((data ?? []) as unknown as PlanRow[]))
  }
  return out.filter((b) => b.outputs.every((o) => o.made_on <= to))
}

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0)
const n0 = (n: number | null | undefined) => (n == null ? '—' : fmtN(Math.round(n)))
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—')
const r1 = (n: number) => Math.round(n * 10) / 10
const US = 'Us'
const day = (d: string) => dayLabel(d, {}).replace(/ /g, '\u00a0')

/** Pack size of an output line (older lines use the batch's size). */
const sizeOf = (o: OutRow) => (o.grammage_g ?? o.batch.grammage_g) as number | null
const label = (name: string, size: number | null) => (size ? `${name} ${sizeText(Number(size))}` : name)

function change(now: number, before: number, word = 'before') {
  if (!before) return null
  const p = Math.round(((now - before) / before) * 100)
  return <span className={`text-xs font-semibold ${p >= 0 ? 'text-green-700' : 'text-red-700'}`}>{p >= 0 ? '▲' : '▼'} {Math.abs(p)}% vs {word}</span>
}

export default function Reports() {
  const [params, setParams] = useSearchParams()
  const by = params.get('by')
  const kind: Kind = by === 'month' ? 'month' : by === 'week' ? 'week' : 'day'
  const p = period(kind, params.get('from') ?? todayIST())
  const prev = period(kind, shift(kind, p.from, -1))
  // Part-way through a week or month, compare with the same number of days before.
  const now = todayIST()
  if (p.from <= now && now < p.to) {
    const same = addDays(prev.from, Math.round((Date.parse(now) - Date.parse(p.from)) / 864e5))
    if (same < prev.to) prev.to = same
  }
  const [outs, setOuts] = useState<OutRow[] | null>(null)
  const [prevOuts, setPrevOuts] = useState<OutRow[]>([])
  const [planned, setPlanned] = useState<PlanRow[]>([])
  const [madeIn, setMadeIn] = useState<PlanRow[]>([])
  const [finished, setFinished] = useState<PlanRow[]>([])
  const [usualOuts, setUsualOuts] = useState<OutRow[]>([])
  const [bulk, setBulk] = useState<BulkLot[]>([])
  const [view, setView] = useState<'day' | 'product'>('day')
  const [hover, setHover] = useState<string | null>(null)

  useEffect(() => {
    let live = true // a slow answer for an earlier period must not replace this one
    setOuts(null)
    Promise.all([
      fetchOutputs(p.from, p.to), fetchOutputs(prev.from, prev.to), fetchBatches('planned_date', p.from, p.to), fetchBatches('made_on', p.from, p.to),
      fetchOutputs(addDays(p.from, -28), addDays(p.from, -1)),
      supabase.from('bulk_stock').select('id, batch_no, made_on, kg_left, product:products(name, grammage_g)').gt('kg_left', 0.05).order('made_on'),
    ]).then(async ([a, b, c, d, e, f]) => {
      const fin = await fetchFinished(a, p.to)
      if (!live) return
      setPrevOuts(b); setPlanned(c); setMadeIn(d); setUsualOuts(e); setBulk((f.data ?? []) as unknown as BulkLot[]); setFinished(fin); setOuts(a)
    })
    return () => { live = false }
  }, [p.from, p.to, prev.from, prev.to])

  const rows = outs ?? []
  const units = sum(rows.map((o) => o.units))
  const kg = sum(rows.map((o) => Number(o.output_kg ?? 0)))
  const prevUnits = sum(prevOuts.map((o) => o.units))

  const today = todayIST()
  // 1. Plan: making and filling kept apart, entry mistakes left out.
  const plans = planned.map((b) => ({ b, ...planOf(b, today) }))
  const makePlan = addPlans(plans.map((x) => x.make))
  const fillPlan = addPlans(plans.map((x) => x.fill))
  const cancels = planned.filter((b) => b.stage === 'cancelled')
  const mistakes = cancels.filter((b) => cancelCode(b) === 'mistake').length
  const planRows = (key: (b: PlanRow) => string) => {
    const m = new Map<string, PlanSplit>()
    for (const x of plans) if (x.fill) m.set(key(x.b), addPlans([m.get(key(x.b)) ?? NO_PLAN, x.fill]))
    return [...m.entries()]
  }
  const planByDay = planRows((b) => b.planned_date!).sort((a, b) => a[0].localeCompare(b[0]))
  const planByProduct = planRows((b) => b.product.name).sort((a, b) => b[1].missed - a[1].missed || b[1].planned - a[1].planned)

  // 2. Made: what was made or received on each day, in units of its pack size.
  const makes = [
    ...madeIn.filter((b) => b.stage !== 'cancelled' && b.made_kg != null).flatMap((b) => madeOf(b).map((m) => ({ ...m, place: b.maker?.name ?? US, units: unitsIn(m.kg, b.grammage_g), packed: false }))),
    ...rows.filter((o) => o.batch.made_kg == null).map((o) => {
      const kgIn = Number((o.batch.maker ? null : o.input_kg) ?? o.output_kg ?? 0)
      return { kg: kgIn, on: o.made_on, place: o.batch.maker?.name ?? US, units: unitsIn(kgIn, sizeOf(o)), packed: !!o.batch.maker }
    }),
  ]
  const madeKg = sum(makes.map((m) => m.kg))
  const makerKg = sum(makes.filter((m) => m.place !== US).map((m) => m.kg))
  const places = [...new Set(makes.map((m) => m.place))].map((place) => {
    const ms = makes.filter((m) => m.place === place)
    return { place, units: sum(ms.map((m) => m.units)), kg: sum(ms.map((m) => m.kg)), packed: sum(ms.filter((m) => m.packed).map((m) => m.units)) }
  }).sort((a, b) => Number(b.place === US) - Number(a.place === US) || b.kg - a.kg)

  // 3 + 4. Filling and packing speed, against the 4 weeks before.
  const jobs = useMemo(() => fillJobs(rows), [rows])
  const pack = useMemo(() => packing(jobs), [jobs])
  const usual = useMemo(() => { const j = fillJobs(usualOuts); return { ...packing(j), sizes: new Map(bySize(j).map((x) => [x.size, x])) } }, [usualOuts])
  const sizes = bySize(jobs)
  const hasHours = pack.perHour != null
  const makerPacked = sum(rows.filter(cameFilled).map((o) => o.units))

  // 5. Loss on finished batches, and bulk still waiting.
  const losses = finished.map((b) => ({ b, l: lossOf(b) })).filter((x) => x.l) as { b: PlanRow; l: { in: number; out: number; units: number } }[]
  const lossBy = [...losses.reduce((m, { b, l }) => {
    const r = m.get(b.product.name) ?? { in: 0, out: 0, units: 0 }
    return m.set(b.product.name, { in: r.in + l.in, out: r.out + l.out, units: r.units + l.units })
  }, new Map<string, { in: number; out: number; units: number }>()).entries()].sort((a, b) => b[1].units - a[1].units)
  const lossAll = { in: sum(losses.map((x) => x.l.in)), out: sum(losses.map((x) => x.l.out)) }
  const odd = losses.filter(({ l }) => (l.out - l.in) / l.in > 0.05 || (l.in - l.out) / l.in > 0.15)
    .sort((a, b) => Math.abs(b.l.in - b.l.out) - Math.abs(a.l.in - a.l.out))
  const lossShown = lossBy.filter(([, l]) => l.in - l.out > 0.05)
  const bulkUnits = (x: BulkLot) => unitsIn(Number(x.kg_left), x.product.grammage_g)
  const ageOf = (d: string) => Math.round((Date.parse(today) - Date.parse(d)) / 86400000)

  const byProduct = useMemo(() => {
    // One line per product and pack size, so 30 g pouches and 500 g bulk aren't added up as units.
    const m = new Map<string, { key: string; name: string; sku: string; size: number | null; category: string; units: number; kg: number; batches: Set<string>; outs: OutRow[] }>()
    for (const o of rows) {
      const k = `${o.batch.product.sku}|${sizeOf(o) ?? ''}`
      const r = m.get(k) ?? { key: k, name: o.batch.product.name, sku: o.batch.product.sku, size: sizeOf(o), category: o.batch.product.category ?? 'Other', units: 0, kg: 0, batches: new Set(), outs: [] }
      r.units += o.units; r.kg += Number(o.output_kg ?? 0); r.batches.add(o.batch_id); r.outs.push(o)
      m.set(k, r)
    }
    return [...m.values()].sort((a, b) => b.units - a.units)
  }, [rows])

  const byCategory = useMemo(() => {
    const m = new Map<string, { units: number; kg: number }>()
    for (const r of byProduct) {
      const c = m.get(r.category) ?? { units: 0, kg: 0 }
      c.units += r.units; c.kg += r.kg; m.set(r.category, c)
    }
    const rank = (c: string) => CATEGORIES.indexOf(c) + 1 || 99
    return [...m.entries()].sort((a, b) => rank(a[0]) - rank(b[0]))
  }, [byProduct])

  const days: string[] = []
  for (let d = p.from; d <= p.to; d = addDays(d, 1)) days.push(d)
  const perDay = Object.fromEntries(days.map((d) => [d, 0]))
  const perDayMaker = { ...perDay }
  for (const o of rows) {
    perDay[o.made_on] += o.units
    if (cameFilled(o)) perDayMaker[o.made_on] += o.units
  }
  const dayFlow = days.map((d) => {
    const ms = makes.filter((m) => m.on === d)
    return { d, us: sum(ms.filter((m) => m.place === US).map((m) => m.units)), maker: sum(ms.filter((m) => m.place !== US).map((m) => m.units)), filled: perDay[d] - perDayMaker[d], packed: perDayMaker[d] }
  }).filter((x) => x.us || x.maker || x.filled || x.packed)
  const maxDay = Math.max(1, ...Object.values(perDay))
  // What was made on the hovered / tapped day, biggest first.
  const hoverList = useMemo(() => {
    if (!hover) return []
    const m = new Map<string, number>()
    for (const o of rows) if (o.made_on === hover) m.set(label(o.batch.product.name, sizeOf(o)), (m.get(label(o.batch.product.name, sizeOf(o))) ?? 0) + o.units)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [hover, rows])

  const download = async () => {
    const [XLSX, { data: ppl }, { data: wk }] = await Promise.all([
      import('xlsx'), supabase.from('people').select('id, name'), supabase.from('workers').select('id, name'),
    ])
    const person = Object.fromEntries(((ppl ?? []) as { id: string; name: string }[]).map((x) => [x.id, x.name]))
    const worker = Object.fromEntries(((wk ?? []) as { id: string; name: string }[]).map((x) => [x.id, x.name]))
    const names = (ids: string[] | null | undefined) => [...new Set(ids ?? [])].map((id) => worker[id] ?? '?').join(', ')
    const r2 = (n: number) => Math.round(n * 100) / 100
    const at = (ts: string) => new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    const wb = XLSX.utils.book_new()
    const sheet = (name: string, data: Record<string, unknown>[]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), name)
    const whole = (n: number | null | undefined) => (n == null ? '' : Math.round(n))
    const planCols = (x: PlanSplit) => ({ 'Units planned': whole(x.planned), 'On time': whole(x.onTime), Late: whole(x.late), Missed: whole(x.missed), 'Still to do': whole(x.todo), Cancelled: whole(x.cancelled), 'On time %': x.planned ? Math.round((x.onTime / x.planned) * 100) : '' })
    sheet('Summary', [
      { Measure: 'Period', Value: p.label },
      { Measure: 'Units filled (total)', Value: units },
      { Measure: 'Units filled by us', Value: units - makerPacked },
      { Measure: 'Units packed by manufacturers', Value: makerPacked },
      { Measure: 'Units per person per day', Value: whole(pack.perPerson) },
      { Measure: 'Usual units per person per day (4 weeks before)', Value: whole(usual.perPerson) },
      { Measure: 'Units per person per hour', Value: whole(pack.perHour) },
      { Measure: 'People packing per day (average)', Value: pack.peoplePerDay == null ? '' : r1(pack.peoplePerDay) },
      { Measure: 'Filling: units planned', Value: whole(fillPlan.planned) },
      { Measure: 'Filling: on time', Value: whole(fillPlan.onTime) },
      { Measure: 'Filling: late', Value: whole(fillPlan.late) },
      { Measure: 'Filling: missed', Value: whole(fillPlan.missed) },
      { Measure: 'Filling: cancelled', Value: whole(fillPlan.cancelled) },
      { Measure: 'Batches cancelled as entry mistakes (not counted above)', Value: mistakes },
      { Measure: 'Made (kg)', Value: r2(madeKg) },
      { Measure: 'Made by manufacturers (kg)', Value: r2(makerKg) },
      { Measure: 'Output (kg)', Value: r2(kg) },
      { Measure: 'Loss % (finished batches)', Value: lossAll.in ? r1(((lossAll.in - lossAll.out) / lossAll.in) * 100) : '' },
    ])
    sheet('Plan by day', planByDay.map(([d, x]) => ({ Day: dotDate(d), ...planCols(x) })))
    sheet('Plan by product', planByProduct.map(([n, x]) => ({ Product: n, ...planCols(x) })))
    sheet('Made vs filled', dayFlow.map((x) => ({ Day: dotDate(x.d), 'Made by us (units)': whole(x.us), 'Made by manufacturers (units)': whole(x.maker), 'Filled by us': x.filled, 'Packed by manufacturers': x.packed })))
    sheet('Made by', places.map((x) => ({ 'Made by': x.place === US ? 'In-house' : x.place, Units: whole(x.units), kg: r2(x.kg), 'Share of kg %': madeKg ? Math.round((x.kg / madeKg) * 100) : '', 'Came packed (units)': whole(x.packed), 'Came in bulk (units)': x.place === US ? '' : whole(x.units - x.packed) })))
    sheet('Packing by day', pack.days.map((d) => ({ Day: dotDate(d.day), People: d.people || '', 'Units filled': d.all, 'Units per person': whole(d.perPerson), 'Units per person per hour': whole(d.perHour) })))
    sheet('Packing by size', sizes.map((x) => ({ 'Size (g)': x.size, Units: x.units, 'Units per person per job': whole(x.perPerson), 'Usual per job': whole(usual.sizes.get(x.size)?.perPerson), 'Units per person per hour': whole(x.perHour), 'Usual per hour': whole(usual.sizes.get(x.size)?.perHour) })))
    sheet('Packing jobs', [...jobs].sort((a, b) => a.day.localeCompare(b.day)).map((j) => ({
      Day: dotDate(j.day), 'Batch no.': j.lines[0].batch.batch_no ?? '', Product: j.lines[0].batch.product.name, 'Sizes (g)': j.lines.map((l) => sizeOf(l) ?? '').join(', '), Units: j.units,
      People: j.names.length || '', Names: j.names.join(', '), Start: j.lines[0].start_time?.slice(0, 5) ?? '', End: j.lines[0].end_time?.slice(0, 5) ?? '', 'Break (min)': j.lines[0].break_min ?? '',
      'Units per person': j.names.length ? whole(j.units / j.names.length) : '', 'Units per person per hour': j.names.length && j.minutes ? whole(j.units / j.names.length / (j.minutes / 60)) : '',
    })))
    sheet('Loss', lossBy.map(([n, l]) => ({ Product: n, 'In (kg)': r2(l.in), 'Out (kg)': r2(l.out), 'Loss (kg)': r2(l.in - l.out), 'Loss (units)': whole(l.units), 'Loss %': r1(((l.in - l.out) / l.in) * 100) })))
    sheet('Loss by batch', [...losses].sort((a, b) => Math.abs(b.l.in - b.l.out) - Math.abs(a.l.in - a.l.out)).map(({ b, l }) => ({ 'Batch no.': b.batch_no ?? '', Product: b.product.name, 'In (kg)': r2(l.in), 'Out (kg)': r2(l.out), 'Loss (kg)': r2(l.in - l.out), 'Loss (units)': whole(l.units), 'Loss %': r1(((l.in - l.out) / l.in) * 100), Check: odd.some((x) => x.b.id === b.id) ? 'Yes' : '' })))
    sheet('Bulk waiting (today)', bulk.map((x) => ({ Product: x.product.name, 'Batch no.': x.batch_no ?? '', 'Made on': dotDate(x.made_on), 'Days old': ageOf(x.made_on), kg: r2(Number(x.kg_left)), Units: whole(bulkUnits(x)) })))
    // a + b: every batch planned in the period, who planned it and how much of it was made.
    const planSorted = [...planned].sort((a, b) => (a.planned_date ?? '').localeCompare(b.planned_date ?? '') || (a.batch_no ?? '').localeCompare(b.batch_no ?? ''))
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(planSorted.map((b) => {
      const made = sum(b.outputs.map((o) => o.units))
      const fills = b.outputs.map((o) => o.made_on).sort()
      const toBulk = sum((b.lots ?? []).flatMap((l) => l.moves).filter((m) => m.kind === 'in').map((m) => Number(m.kg)))
      const type = b.from_lot ? 'Filled from bulk' : b.kept_in_bulk ? 'Made, kept in bulk' : toBulk > 0 ? 'Made, part to bulk' : made > 0 ? 'Made & filled' : ''
      return {
        'Planned for': b.planned_date ? dotDate(b.planned_date) : '', 'Batch no.': b.batch_no ?? '', SKU: b.product.sku, Product: b.product.name,
        'Size (g)': b.grammage_g ?? '', Pack: PACK_NAMES[b.pack_type], 'Made at': b.maker?.name ?? 'In-house', Type: type,
        'Planned by': b.created_by ? person[b.created_by] ?? '?' : b.imported ? 'Imported from planner' : '', 'Planned on': at(b.created_at),
        'Units planned': b.units_planned ?? '', 'Units made': made,
        '% of plan': b.units_planned ? Math.round((made / b.units_planned) * 100) : '',
        'Made (kg)': b.made_kg ?? '', 'Making done on': b.made_on ? dotDate(b.made_on) : '',
        'Output (kg)': r2(sum(b.outputs.map((o) => Number(o.output_kg ?? 0)))), 'Went to bulk (kg)': toBulk ? r2(toBulk) : '',
        'Filled on': [...new Set(fills)].map(dotDate).join(', '),
        Status: STAGE_NAMES[b.stage], 'Cancel type': b.stage === 'cancelled' ? CANCEL_NAMES[cancelCode(b)] : '', 'Cancel reason': b.cancel_reason ?? '', Notes: b.notes ?? '',
      }
    })), 'Plan')
    // c: production log for QA / audit, one line per filling entry. MFG = filling date, as on the pack label.
    const logSorted = [...rows].sort((a, b) => a.made_on.localeCompare(b.made_on) || (a.batch.batch_no ?? '').localeCompare(b.batch.batch_no ?? ''))
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(logSorted.map((o) => {
      const exp = expiryDate(o.made_on, o.batch.product.shelf_life_months)
      return {
        'Batch no.': o.batch.batch_no ?? '', SKU: o.batch.product.sku, Product: o.batch.product.name,
        'MFG date': dotDate(o.made_on), 'EXP date': exp ? dotDate(exp) : 'Shelf life not set',
        'Shelf life (months)': o.batch.product.shelf_life_months ?? '',
        'Net wt (g)': sizeOf(o) ?? '', Pack: PACK_NAMES[(o.pack_type ?? o.batch.pack_type) as PackType],
        'Units produced': o.units, 'Output (kg)': o.output_kg ?? '', 'Input (kg)': o.input_kg ?? '',
        'Loss %': ((l) => (l == null ? '' : Math.round(l * 10) / 10))(lossPct([o])),
        'Made at': o.batch.maker?.name ?? o.batch.lot?.maker?.name ?? 'In-house', 'Filled at': cameFilled(o) ? o.batch.maker!.name : 'In-house', 'Making done on': o.batch.made_on ? dotDate(o.batch.made_on) : '',
        'Made (kg)': o.batch.made_kg ?? '', 'Made by': names(o.batch.made_workers), 'Packed by': o.packed_by || names(o.batch.workers),
        'Entered by': o.created_by ? person[o.created_by] ?? '?' : '', 'Entered at': at(o.created_at), Note: o.note ?? '',
      }
    })), 'Production log')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(byProduct.map((r) => {
      const l = lossPct(r.outs)
      return { SKU: r.sku, Product: label(r.name, r.size), 'Size (g)': r.size ?? '', Category: r.category, Batches: r.batches.size, Units: r.units, 'Output (kg)': Math.round(r.kg * 100) / 100, 'Loss %': l == null ? '' : Math.round(l * 10) / 10 }
    })), 'By product')
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(byCategory.map(([c, v]) => ({ Category: c, Units: v.units, 'Output (kg)': Math.round(v.kg * 100) / 100 }))), 'By category')
    XLSX.writeFile(wb, `Atom Eats production ${p.from} to ${p.to}.xlsx`)
  }

  const setKind = (k: Kind) => setParams({ by: k, from: k === 'day' ? todayIST() : p.from })
  const go = (n: number) => setParams({ by: kind, from: shift(kind, p.from, n) })

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-bold text-ae-blue">Reports</h2>
        <div className="flex gap-2">
          <div className="flex rounded-lg border border-stone-300 bg-white p-1 text-sm font-semibold">
            {(['day', 'week', 'month'] as const).map((k) => (
              <button key={k} type="button" onClick={() => setKind(k)} className={`rounded-md px-3 py-1.5 ${kind === k ? 'bg-ae-blue text-ae-cream' : 'text-stone-600'}`}>
                {k === 'day' ? 'Day' : k === 'week' ? 'Weekly' : 'Monthly'}
              </button>
            ))}
          </div>
          <Button tone="plain" className="min-h-10 px-3 text-sm" disabled={!outs} onClick={download}>Download Excel</Button>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <Button tone="plain" className="min-h-10 px-3" onClick={() => go(-1)} aria-label="Previous">‹</Button>
        <div className="flex-1 text-center font-semibold text-stone-800">{p.label}</div>
        <Button tone="plain" className="min-h-10 px-3" onClick={() => go(1)} aria-label="Next">›</Button>
      </div>
      {kind === 'day' && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {[{ l: 'Today', d: today }, { l: 'Yesterday', d: addDays(today, -1) }].map((x) => (
            <button key={x.l} type="button" onClick={() => setParams({ by: 'day', from: x.d })}
              className={`rounded-full border px-4 py-1.5 text-sm font-semibold ${p.from === x.d ? 'border-ae-blue bg-ae-blue text-ae-cream' : 'border-stone-300 bg-white text-stone-700'}`}>{x.l}</button>
          ))}
          <input type="date" aria-label="Pick a day" value={p.from} max={today} onChange={(e) => e.target.value && setParams({ by: 'day', from: e.target.value })}
            className="h-9 rounded-full border border-stone-300 bg-white px-3 text-sm" />
        </div>
      )}

      {!outs ? <p className="text-sm text-stone-500">Loading…</p> : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Tile label="Units / person / day" value={n0(pack.perPerson)} extra={<>{usual.perPerson != null && pack.perPerson != null && change(pack.perPerson, usual.perPerson, 'usual')}{hasHours && <div className="text-xs text-stone-500">{n0(pack.perHour)} per hour</div>}</>} />
            <Tile label="Units filled" value={fmtN(units)} extra={change(units, prevUnits)} />
            <Tile label="On time" value={pct(fillPlan.onTime, fillPlan.planned)} extra={<Sub>{n0(fillPlan.onTime)} of {n0(fillPlan.planned)}</Sub>} />
            <Tile label="Missed" value={n0(fillPlan.missed)} extra={<Sub>units</Sub>} />
            <Tile label="Cancelled" value={n0(fillPlan.cancelled)} extra={<Sub>units{mistakes > 0 && ` · ${mistakes} entry ${mistakes === 1 ? 'mistake' : 'mistakes'} left out`}</Sub>} />
            <Tile label="Made by manufacturers" value={pct(makerKg, madeKg)} extra={<Sub>{n0(makerKg)} of {n0(madeKg)} kg</Sub>} />
          </div>

          <Section title="Packing">
            {pack.days.length > 0 ? (
              <Table head={['Day', 'People', 'Units', 'Per person', ...(hasHours ? ['Per hour'] : [])]} bold={3}
                rows={pack.days.map((d) => [day(d.day), d.people || '—', fmtN(d.all), n0(d.perPerson), ...(hasHours ? [n0(d.perHour)] : [])])} />
            ) : <None />}
            {sizes.length > 0 && (
              <Table head={['Size', 'Units', 'Per person per job', 'Usual', ...(hasHours ? ['Per hour', 'Usual'] : [])]} bold={2}
                rows={sizes.map((x) => [sizeText(x.size), fmtN(x.units), n0(x.perPerson), n0(usual.sizes.get(x.size)?.perPerson), ...(hasHours ? [n0(x.perHour), n0(usual.sizes.get(x.size)?.perHour)] : [])])} />
            )}
            {(pack.oneName > 0 || pack.noNames > 0) && (
              <p className="px-4 py-2 text-xs font-semibold text-amber-800">
                {[pack.oneName > 0 && `Only one name on ${pack.oneName} of ${pack.jobs} jobs`, pack.noNames > 0 && `no names on ${pack.noNames}`].filter(Boolean).join(' · ')}. Tick everyone.
              </p>
            )}
          </Section>

          <Section title="Plan (units)">
            <PlanTable first="" rows={[['Make', makePlan], ['Fill', fillPlan]]} />
            {cancels.length > mistakes && (
              <p className="px-4 py-2 text-xs text-stone-600">Cancelled: {cancels.filter((b) => cancelCode(b) !== 'mistake').map((b) => `${b.product.name} (${CANCEL_NAMES[cancelCode(b) as CancelCode]})`).join(', ')}</p>
            )}
          </Section>

          {planByProduct.length > 0 && (
            <Section title="Fill plan" right={kind !== 'day' && (
              <div className="flex rounded-lg border border-stone-300 bg-white p-0.5 text-xs font-semibold">
                {(['day', 'product'] as const).map((v) => <button key={v} type="button" onClick={() => setView(v)} className={`rounded-md px-3 py-1 ${view === v ? 'bg-ae-blue text-ae-cream' : 'text-stone-600'}`}>{v === 'day' ? 'By day' : 'By product'}</button>)}
              </div>
            )}>
              {kind !== 'day' && view === 'day'
                ? <PlanTable first="Day" rows={planByDay.map(([d, x]) => [day(d), x])} />
                : <PlanTable first="Product" rows={planByProduct} />}
            </Section>
          )}

          <Section title="Made by">
            {places.length ? (
              <Table head={['', 'Units', 'kg', 'Share', 'Came packed']} bold={1}
                rows={places.map((x) => [x.place, n0(x.units), r1(x.kg), pct(x.kg, madeKg), x.place === US ? '—' : n0(x.packed)])} />
            ) : <None />}
          </Section>

          {dayFlow.length > 0 && (
            <Section title="Made vs filled (units)">
              <Table head={['Day', 'Made: us', 'Made: manuf.', 'Filled: us', 'Packed: manuf.']}
                rows={dayFlow.map((x) => [day(x.d), n0(x.us), n0(x.maker), n0(x.filled), n0(x.packed)])} />
            </Section>
          )}

          {kind !== 'day' && <Card>
            <div className="mb-2 flex items-baseline justify-between">
              <h3 className="text-sm font-semibold text-stone-700">Units per day</h3>
              <span className="text-xs text-stone-500">{hover ? `${dayLabel(hover)}: ${fmtN(perDay[hover])} units` : <><Dot c="bg-ae-blue" /> Us <Dot c="bg-amber-400" /> Manufacturers</>}</span>
            </div>
            <div className="flex h-40 items-end gap-[2px] border-b border-stone-300" onMouseLeave={() => setHover(null)}>
              {days.map((d) => (
                <div key={d} className="group flex h-full flex-1 cursor-default items-end" onMouseEnter={() => setHover(d)} onClick={() => setHover(d)}
                  title={`${dayLabel(d)}: ${fmtN(perDay[d])} units`}>
                  <div className={`flex w-full flex-col gap-[2px] overflow-hidden rounded-t-[4px] ${hover === d ? 'opacity-75' : ''}`} style={{ height: `${(perDay[d] / maxDay) * 100}%`, minHeight: perDay[d] ? 2 : 0 }}>
                    {perDayMaker[d] > 0 && <div className="bg-amber-400" style={{ flexGrow: perDayMaker[d] }} />}
                    {perDay[d] > perDayMaker[d] && <div className="bg-ae-blue" style={{ flexGrow: perDay[d] - perDayMaker[d] }} />}
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-1 flex justify-between text-xs text-stone-500">
              <span>{dayLabel(p.from, {})}</span><span>{dayLabel(p.to, {})}</span>
            </div>
            {hover && (
              <div className="mt-3 rounded-lg bg-ae-cream/60 p-3">
                <div className="mb-1 flex items-baseline justify-between text-sm">
                  <span className="font-semibold text-ae-blue">{dayLabel(hover, { weekday: true })}</span>
                  <button type="button" className="text-xs font-semibold text-ae-blue underline" onClick={() => setParams({ by: 'day', from: hover })}>Open day</button>
                </div>
                {hoverList.length ? (
                  <ul className="space-y-0.5 text-sm">
                    {hoverList.map(([n, u]) => <li key={n} className="flex justify-between gap-3"><span>{n}</span><b className="whitespace-nowrap">{fmtN(u)} units</b></li>)}
                  </ul>
                ) : <p className="text-sm text-stone-500">Nothing made.</p>}
              </div>
            )}
          </Card>}

          <Section title="Loss" right={<span className="text-xs text-stone-500">{lossAll.in ? `${r1(((lossAll.in - lossAll.out) / lossAll.in) * 100)}% overall` : ''}</span>}>
            {lossShown.length ? (
              <Table head={['Product', 'Units', 'kg', '%']} bold={1}
                rows={lossShown.map(([n, l]) => [n, n0(l.units), r1(l.in - l.out), `${r1(((l.in - l.out) / l.in) * 100)}%`])} />
            ) : <None />}
            {odd.length > 0 && (
              <div className="space-y-1 bg-amber-50 px-4 py-3 text-sm">
                <div className="font-semibold text-amber-900">Check these entries</div>
                {odd.slice(0, 8).map(({ b, l }) => (
                  <Link key={b.id} to={`/batch/${b.id}`} className="flex justify-between gap-3 text-amber-900">
                    <span className="underline">{b.product.name} {b.batch_no}</span><span className="whitespace-nowrap">{r1(l.in)} kg in · {r1(l.out)} kg out</span>
                  </Link>
                ))}
                {odd.length > 8 && <div className="text-xs text-amber-900">+{odd.length - 8} more in Excel (Loss by batch)</div>}
              </div>
            )}
          </Section>

          {bulk.length > 0 && (
            <Section title="Bulk waiting today" right={<span className="text-xs text-stone-500">≈ {n0(sum(bulk.map(bulkUnits)))} units</span>}>
              <Table head={['Product', 'Units', 'kg', 'Days old']} bold={1}
                rows={bulk.map((x) => [`${x.product.name} ${x.batch_no ?? ''}`, n0(bulkUnits(x)), r1(Number(x.kg_left)), ageOf(x.made_on)])} />
            </Section>
          )}

          <Section title="Products"><ProductTable byProduct={byProduct} big={kind === 'day'} /></Section>
        </>
      )}
    </div>
  )
}

const Sub = ({ children }: { children: ReactNode }) => <span className="text-xs text-stone-500">{children}</span>
const Dot = ({ c }: { c: string }) => <span className={`ml-2 inline-block h-2.5 w-2.5 rounded-sm ${c}`} />
const None = () => <p className="p-4 text-sm text-stone-500">Nothing in this period.</p>

function Section({ title, right, children }: { title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2"><h3 className="font-bold text-ae-blue">{title}</h3>{right}</div>
      <div className="divide-y divide-stone-200 overflow-hidden rounded-xl border border-stone-200 bg-white shadow-sm">{children}</div>
    </section>
  )
}

/** First column is the name, the rest are numbers. `bold` marks the column that matters most. */
function Table({ head, rows, bold, red }: { head: string[]; rows: (string | number)[][]; bold?: number; red?: number }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-stone-200 text-xs text-stone-500">{head.map((h, i) => <th key={i} className={`py-2 font-semibold ${i ? 'px-1.5 text-right last:pr-4' : 'px-4 pr-1.5 text-left'}`}>{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-stone-100">
          {rows.map((r, n) => (
            <tr key={n}>{r.map((c, i) => (
              <td key={i} className={`py-2 ${i ? 'whitespace-nowrap px-1.5 text-right tabular-nums last:pr-4' : 'px-4 pr-1.5 font-semibold'} ${i === bold ? 'font-bold text-ae-blue' : ''} ${i === red && c !== '0' ? 'font-bold text-red-700' : ''}`}>{c}</td>
            ))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** To do and Cancelled only show when there are any, so the table fits a phone. */
function PlanTable({ first, rows }: { first: string; rows: [string, PlanSplit][] }) {
  const todo = rows.some(([, x]) => Math.round(x.todo))
  const cancelled = rows.some(([, x]) => Math.round(x.cancelled))
  return (
    <Table head={[first, 'Plan', 'On time', 'Late', 'Missed', ...(todo ? ['To do'] : []), ...(cancelled ? ['Canc.'] : [])]} red={4}
      rows={rows.map(([n, x]) => [n, n0(x.planned), n0(x.onTime), n0(x.late), n0(x.missed), ...(todo ? [n0(x.todo)] : []), ...(cancelled ? [n0(x.cancelled)] : [])])} />
  )
}

function Tile({ label, value, extra }: { label: string; value: string; extra?: ReactNode }) {
  return (
    <Card className="p-3 sm:p-4">
      <div className="text-xs font-semibold text-stone-500">{label}</div>
      <div className="text-xl font-bold text-ae-blue">{value}</div>
      {extra}
    </Card>
  )
}

type ProductRow = { key: string; name: string; sku: string; size: number | null; units: number; kg: number; batches: Set<string>; outs: OutRow[] }

/** One line per product and pack size, in units. */
function ProductTable({ byProduct, big }: { byProduct: ProductRow[]; big?: boolean }) {
  return (
    <div className="overflow-x-auto">
      {byProduct.length ? (
        <table className="w-full text-sm">
          <thead><tr className="border-b border-stone-200 text-left text-xs text-stone-500">
            <th className="px-4 py-2">Product</th><th className="px-2 py-2 text-right">Units</th><th className="px-2 py-2 text-right">kg</th><th className="hidden px-2 py-2 text-right sm:table-cell">Batches</th><th className="hidden px-4 py-2 text-right sm:table-cell">Loss</th>
          </tr></thead>
          <tbody className="divide-y divide-stone-100">
            {byProduct.map((r) => {
              const l = lossPct(r.outs)
              return (
                <tr key={r.key}>
                  <td className="px-4 py-2"><div className="font-semibold">{r.name}{r.size != null && <span className="whitespace-nowrap"> {sizeText(Number(r.size))}</span>}</div><div className="font-mono text-xs text-stone-500">{r.sku}</div></td>
                  <td className={`px-2 py-2 text-right font-bold text-ae-blue ${big ? 'text-xl' : ''}`}>{fmtN(r.units)}</td>
                  <td className="px-2 py-2 text-right">{Math.round(r.kg * 10) / 10}</td>
                  <td className="hidden px-2 py-2 text-right sm:table-cell">{r.batches.size}</td>
                  <td className="hidden px-4 py-2 text-right sm:table-cell">{l == null ? '—' : `${l.toFixed(1)}%`}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : <p className="p-4 text-sm text-stone-500">{big ? 'Nothing filled on this day.' : 'Nothing filled in this period.'}</p>}
    </div>
  )
}
