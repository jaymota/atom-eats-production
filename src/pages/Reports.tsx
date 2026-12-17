// Daily, weekly and monthly production reports. The page answers, in this order: what was packed and
// made, at Atom and at manufacturers (four boxes, tap for products); how that went day by day
// (graphs); units per person; did we hit the plan. Everything else is under "More". The sums are in
// lib/report.ts. Excel has the detail, including a Production log for QA and audit.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button, Card } from '../components/ui'
import {
  PACK_NAMES, STAGE_NAMES, addDays, dayLabel, fmtN, lossPct, mondayOf, todayIST, type Batch, type Output, type PackType, type Stage,
} from '../lib/batches'
import { dotDate, expiryDate } from '../lib/label'
import { sizeText } from '../lib/products'
import {
  CANCEL_NAMES, NO_PLAN, addPlans, bySize, cameFilled, cancelCode, fillJobs, flowsOf, lossOf, packing, planOf, unitsIn,
  type Flow, type FlowLine, type PlanSplit, type RBatch,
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

/** Pack size of an output line (older lines use the batch's size). */
const sizeOf = (o: OutRow) => (o.grammage_g ?? o.batch.grammage_g) as number | null
const label = (name: string, size: number | null) => (size ? `${name} ${sizeText(Number(size))}` : name)

function change(now: number, before: number, word = 'before') {
  if (!before) return null
  const p = Math.round(((now - before) / before) * 100)
  return <span className={`block text-xs font-semibold ${p >= 0 ? 'text-green-700' : 'text-red-700'}`}>{p >= 0 ? '▲' : '▼'} {Math.abs(p)}% vs {word}</span>
}

const FLOWS: { id: Flow; title: string; maker: boolean }[] = [
  { id: 'packedAtom', title: 'Packed at Atom', maker: false },
  { id: 'madeAtom', title: 'Made at Atom', maker: false },
  { id: 'madeMaker', title: 'Made at manufacturer', maker: true },
  { id: 'packedMaker', title: 'Packed at manufacturer', maker: true },
]
/** Atom is always blue and manufacturers always orange. */
const ATOM = '#324298'
const MAKER = '#d97706'

/** Units per product and pack size, biggest first. */
function byProductOf(lines: FlowLine[]) {
  const m = new Map<string, { key: string; name: string; units: number; kg: number; makers: Set<string> }>()
  for (const l of lines) {
    const key = `${l.sku}|${l.size ?? ''}`
    const r = m.get(key) ?? { key, name: label(l.name, l.size), units: 0, kg: 0, makers: new Set<string>() }
    r.units += l.units; r.kg += l.kg
    if (l.maker) r.makers.add(l.maker)
    m.set(key, r)
  }
  return [...m.values()].sort((a, b) => b.units - a.units)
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
  const [flow, setFlow] = useState<Flow>('packedAtom')
  // Graphs on a single day show the 7 days up to it.
  const chartFrom = kind === 'day' ? addDays(p.from, -6) : p.from

  useEffect(() => {
    let live = true // a slow answer for an earlier period must not replace this one
    setOuts(null)
    Promise.all([
      fetchOutputs(p.from, p.to), fetchOutputs(prev.from, prev.to), fetchBatches('planned_date', p.from, p.to), fetchBatches('made_on', chartFrom, p.to),
      fetchOutputs(addDays(p.from, -28), addDays(p.from, -1)),
      supabase.from('bulk_stock').select('id, batch_no, made_on, kg_left, product:products(name, grammage_g)').gt('kg_left', 0.05).order('made_on'),
    ]).then(async ([a, b, c, d, e, f]) => {
      const fin = await fetchFinished(a, p.to)
      if (!live) return
      setPrevOuts(b); setPlanned(c); setMadeIn(d); setUsualOuts(e); setBulk((f.data ?? []) as unknown as BulkLot[]); setFinished(fin); setOuts(a)
    })
    return () => { live = false }
  }, [p.from, p.to, prev.from, prev.to, chartFrom])

  const rows = outs ?? []
  const units = sum(rows.map((o) => o.units))
  const prevUnits = sum(prevOuts.map((o) => o.units))

  const today = todayIST()
  // 1. Plan: making and filling kept apart, entry mistakes left out.
  const plans = planned.map((b) => ({ b, ...planOf(b, today) }))
  const fillPlan = addPlans(plans.map((x) => x.fill))
  const cancels = planned.filter((b) => b.stage === 'cancelled')
  const mistakes = cancels.filter((b) => cancelCode(b) === 'mistake').length
  const planByProduct = [...plans.reduce((m, x) => (x.fill ? m.set(x.b.product.name, addPlans([m.get(x.b.product.name) ?? NO_PLAN, x.fill])) : m), new Map<string, PlanSplit>()).entries()]
    .sort((a, b) => b[1].missed + b[1].cancelled - a[1].missed - a[1].cancelled || b[1].planned - a[1].planned)
  const notDone = planByProduct.filter(([, x]) => Math.round(x.missed + x.cancelled) > 0)

  // 2. The four groups. The graphs can start before the period (day view), the totals never do.
  const chartOuts = useMemo(() => (kind === 'day' ? [...usualOuts.filter((o) => o.made_on >= chartFrom), ...rows] : rows), [kind, usualOuts, chartFrom, rows])
  const lines = useMemo(() => flowsOf(madeIn, chartOuts), [madeIn, chartOuts])
  const inPeriod = lines.filter((l) => l.on >= p.from)
  const flowTotal = (f: Flow, key: 'units' | 'kg' = 'units') => sum(inPeriod.filter((l) => l.flow === f).map((l) => l[key]))
  const shown = FLOWS.find((f) => f.id === flow)!
  const shownProducts = byProductOf(inPeriod.filter((l) => l.flow === flow))
  const makers = [...inPeriod.filter((l) => l.flow === flow && l.maker).reduce((m, l) => m.set(l.maker!, (m.get(l.maker!) ?? 0) + l.units), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])

  // 3 + 4. Filling and packing speed, against the 4 weeks before.
  const jobs = useMemo(() => fillJobs(rows), [rows])
  const pack = useMemo(() => packing(jobs), [jobs])
  const usual = useMemo(() => { const j = fillJobs(usualOuts); return { ...packing(j), sizes: new Map(bySize(j).map((x) => [x.size, x])) } }, [usualOuts])
  const sizes = bySize(jobs)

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

  // Today isn't over, so comparing it with a full day would always look bad.
  const partDay = kind === 'day' && p.from === today
  const days: string[] = []
  for (let d = chartFrom; d <= p.to; d = addDays(d, 1)) days.push(d)
  const series = (f: Flow) => days.map((d) => sum(lines.filter((l) => l.flow === f && l.on === d).map((l) => l.units)))
  const chartPack = useMemo(() => new Map(packing(fillJobs(chartOuts)).days.map((d) => [d.day, d])), [chartOuts])
  const openDay = kind === 'day' ? undefined : (d: string) => setParams({ by: 'day', from: d })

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
    sheet('Summary', [
      { Measure: 'Period', Value: p.label },
      ...FLOWS.map((f) => ({ Measure: `${f.title} (units)`, Value: whole(flowTotal(f.id)) })),
      { Measure: 'Packed in total (units)', Value: units },
      { Measure: 'Made at Atom (kg)', Value: r2(flowTotal('madeAtom', 'kg')) },
      { Measure: 'Made at manufacturer (kg)', Value: r2(flowTotal('madeMaker', 'kg')) },
      { Measure: 'Units per person per day', Value: whole(pack.perPerson) },
      { Measure: 'Usual units per person per day (4 weeks before)', Value: whole(usual.perPerson) },
      { Measure: 'Units per person per hour', Value: whole(pack.perHour) },
      { Measure: 'People packing per day (average)', Value: pack.peoplePerDay == null ? '' : r1(pack.peoplePerDay) },
      { Measure: 'Plan: units planned', Value: whole(fillPlan.planned) },
      { Measure: 'Plan: on time', Value: whole(fillPlan.onTime) },
      { Measure: 'Plan: late', Value: whole(fillPlan.late) },
      { Measure: 'Plan: missed', Value: whole(fillPlan.missed) },
      { Measure: 'Plan: cancelled', Value: whole(fillPlan.cancelled) },
      { Measure: 'Batches cancelled as entry mistakes (not counted above)', Value: mistakes },
      { Measure: 'Loss % (finished batches)', Value: lossAll.in ? r1(((lossAll.in - lossAll.out) / lossAll.in) * 100) : '' },
    ])
    // One line per product and pack size, with the four groups side by side.
    const four = FLOWS.map((f) => ({ f, m: new Map(byProductOf(inPeriod.filter((l) => l.flow === f.id)).map((r) => [r.key, r])) }))
    const keys = [...new Set(four.flatMap((x) => [...x.m.keys()]))]
    sheet('Made and packed', keys.map((k) => {
      const rs = four.map((x) => x.m.get(k))
      return { SKU: k.split('|')[0], Product: rs.find(Boolean)!.name, ...Object.fromEntries(four.map((x, i) => [`${x.f.title} (units)`, whole(rs[i]?.units ?? 0)])), Manufacturer: [...new Set(rs.flatMap((r) => [...(r?.makers ?? [])]))].join(', ') }
    }).sort((a, b) => a.Product.localeCompare(b.Product)))
    const at4 = (f: Flow, d: string) => whole(sum(inPeriod.filter((l) => l.flow === f && l.on === d).map((l) => l.units)))
    sheet('Day by day', days.filter((d) => d >= p.from && inPeriod.some((l) => l.on === d)).map((d) => {
      const k = chartPack.get(d)
      return { Day: dotDate(d), ...Object.fromEntries(FLOWS.map((f) => [`${f.title} (units)`, at4(f.id, d)])), 'People packing': k?.people || '', 'Units per person': whole(k?.perPerson), 'Units per person per hour': whole(k?.perHour) }
    }))
    sheet('Packing jobs', [...jobs].sort((a, b) => a.day.localeCompare(b.day)).map((j) => ({
      Day: dotDate(j.day), 'Batch no.': j.lines[0].batch.batch_no ?? '', Product: j.lines[0].batch.product.name, 'Sizes (g)': j.lines.map((l) => sizeOf(l) ?? '').join(', '), Units: j.units,
      People: j.names.length || '', Names: j.names.join(', '), Start: j.lines[0].start_time?.slice(0, 5) ?? '', End: j.lines[0].end_time?.slice(0, 5) ?? '', 'Break (min)': j.lines[0].break_min ?? '',
      'Units per person': j.names.length ? whole(j.units / j.names.length) : '', 'Units per person per hour': j.names.length && j.minutes ? whole(j.units / j.names.length / (j.minutes / 60)) : '',
    })))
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
          <div className="grid grid-cols-3 gap-2 sm:gap-3">
            <Tile label="Packed" value={fmtN(units)} extra={partDay ? <Sub>so far today</Sub> : change(units, prevUnits, `${kind} before`)} />
            <Tile label="Per person" value={n0(pack.perPerson)} extra={<><Sub>units a day</Sub>{!partDay && usual.perPerson != null && pack.perPerson != null && change(pack.perPerson, usual.perPerson, 'usual')}</>} />
            <Tile label="Plan on time" value={pct(fillPlan.onTime, fillPlan.planned)} extra={<Sub>{n0(fillPlan.onTime)} of {n0(fillPlan.planned)}</Sub>} />
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
            {FLOWS.map((f) => (
              <button key={f.id} type="button" aria-pressed={flow === f.id} onClick={() => setFlow(f.id)}
                className={`rounded-xl border-2 bg-white p-3 text-left shadow-sm ${flow === f.id ? '' : 'border-transparent'}`} style={flow === f.id ? { borderColor: f.maker ? MAKER : ATOM } : undefined}>
                <div className="flex items-center gap-1 whitespace-nowrap text-[11px] font-semibold text-stone-700 sm:text-xs"><Dot c={f.maker ? MAKER : ATOM} />{f.title}</div>
                <div className="text-2xl font-bold text-stone-900">{n0(flowTotal(f.id))}</div>
                <Sub>{f.id === 'packedMaker' ? 'also in Made' : `units · ${n0(flowTotal(f.id, 'kg'))} kg`}</Sub>
              </button>
            ))}
          </div>
          <Products key={flow} title={shown.title} color={shown.maker ? MAKER : ATOM} rows={shownProducts} makers={makers} />

          <DayBars title="Packed per day" days={days} mark={kind === 'day' ? p.from : undefined} onOpen={openDay}
            series={[{ name: 'At Atom', color: ATOM, values: series('packedAtom') }, { name: 'At manufacturer', color: MAKER, values: series('packedMaker') }]} />
          <DayBars title="Made per day" days={days} mark={kind === 'day' ? p.from : undefined} onOpen={openDay}
            series={[{ name: 'At Atom', color: ATOM, values: series('madeAtom') }, { name: 'At manufacturer', color: MAKER, values: series('madeMaker') }]} />
          <DayBars title="Packed per person" days={days} mark={kind === 'day' ? p.from : undefined} onOpen={openDay} line={usual.perPerson ?? undefined}
            note={(d) => { const k = chartPack.get(d); return k?.people ? `${k.people} ${k.people === 1 ? 'person' : 'people'}` : '' }}
            series={[{ name: 'Units per person', color: ATOM, values: days.map((d) => chartPack.get(d)?.perPerson ?? 0) }]} />
          {(pack.oneName > 0 || pack.noNames > 0) && (
            <p className="text-xs font-semibold text-amber-800">
              {[pack.oneName > 0 && `Only one name on ${pack.oneName} of ${pack.jobs} packing jobs`, pack.noNames > 0 && `no names on ${pack.noNames}`].filter(Boolean).join(' · ')}. Tick everyone.
            </p>
          )}

          <PlanBar plan={fillPlan} notDone={notDone} />

          <details className="rounded-xl border border-stone-200 bg-white/60 p-3">
            <summary className="cursor-pointer font-bold text-ae-blue">More</summary>
            <div className="mt-3 space-y-4">
              {sizes.length > 0 && (
                <Section title="Packing speed by size">
                  <Table head={['Size', 'Units', 'Per person per job', 'Usual']} bold={2}
                    rows={sizes.map((x) => [sizeText(x.size), fmtN(x.units), n0(x.perPerson), n0(usual.sizes.get(x.size)?.perPerson)])} />
                </Section>
              )}
              <Section title="Loss" right={<Sub>{lossAll.in ? `${r1(((lossAll.in - lossAll.out) / lossAll.in) * 100)}% overall` : ''}</Sub>}>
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
                <Section title="Bulk waiting today" right={<Sub>≈ {n0(sum(bulk.map(bulkUnits)))} units</Sub>}>
                  <Table head={['Product', 'Units', 'kg', 'Days old']} bold={1}
                    rows={bulk.map((x) => [`${x.product.name} ${x.batch_no ?? ''}`, n0(bulkUnits(x)), r1(Number(x.kg_left)), ageOf(x.made_on)])} />
                </Section>
              )}
            </div>
          </details>
        </>
      )}
    </div>
  )
}

const Sub = ({ children }: { children: ReactNode }) => <span className="block text-xs text-stone-500">{children}</span>
const Dot = ({ c }: { c: string }) => <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: c }} />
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
function Table({ head, rows, bold }: { head: string[]; rows: (string | number)[][]; bold?: number }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-stone-200 text-xs text-stone-500">{head.map((h, i) => <th key={i} className={`py-2 font-semibold ${i ? 'px-1.5 text-right last:pr-4' : 'px-4 pr-1.5 text-left'}`}>{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-stone-100">
          {rows.map((r, n) => (
            <tr key={n}>{r.map((c, i) => (
              <td key={i} className={`py-2 ${i ? 'whitespace-nowrap px-1.5 text-right tabular-nums last:pr-4' : 'px-4 pr-1.5 font-semibold'} ${i === bold ? 'font-bold text-ae-blue' : ''}`}>{c}</td>
            ))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Products of the chosen box as bars, biggest first. */
function Products({ title, color, rows, makers }: { title: string; color: string; rows: { key: string; name: string; units: number }[]; makers: [string, number][] }) {
  const [all, setAll] = useState(false)
  const max = Math.max(1, ...rows.map((r) => r.units))
  const list = all ? rows : rows.slice(0, 8)
  return (
    <Card>
      <h3 className="font-bold text-ae-blue">{title}</h3>
      {makers.length > 0 && <p className="text-xs text-stone-600">{makers.map(([m, u]) => `${m} ${n0(u)}`).join(' · ')}</p>}
      {!rows.length && <p className="mt-2 text-sm text-stone-500">Nothing in this period.</p>}
      <ul className="mt-2 space-y-2">
        {list.map((r) => (
          <li key={r.key} className="text-sm">
            <div className="flex justify-between gap-3"><span>{r.name}</span><b className="tabular-nums">{n0(r.units)}</b></div>
            <div className="mt-0.5 h-2 rounded-r" style={{ width: `${(r.units / max) * 100}%`, minWidth: 2, background: color }} />
          </li>
        ))}
      </ul>
      {rows.length > 8 && <button type="button" className="mt-3 text-sm font-semibold text-ae-blue underline" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${rows.length}`}</button>}
    </Card>
  )
}

/** A round number at or just above the biggest bar, so the scale reads easily. */
function niceMax(n: number) {
  const p = 10 ** Math.floor(Math.log10(Math.max(1, n)))
  return Math.max(2, [1, 2, 3, 4, 5, 6, 8, 10].map((k) => k * p).find((x) => x >= n) ?? n)
}

/** Stacked bars per day. Hover or tap a day for its numbers. `line` = the usual level. */
function DayBars({ title, days, series, line, mark, note, onOpen }: {
  title: string; days: string[]; series: { name: string; color: string; values: number[] }[]
  line?: number; mark?: string; note?: (d: string) => string; onOpen?: (d: string) => void
}) {
  const [at, setAt] = useState<number | null>(null)
  const totals = days.map((_, i) => sum(series.map((s) => s.values[i])))
  const max = niceMax(Math.max(...totals, line ?? 0))
  const few = days.length <= 7
  const i = at != null && at < days.length ? at : null
  if (!totals.some((t) => t > 0)) return null
  return (
    <Card>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="font-bold text-ae-blue">{title}</h3>
        <span className="flex flex-wrap items-center gap-x-3 text-xs text-stone-600">
          {series.length > 1 && series.map((s) => <span key={s.name} className="flex items-center gap-1"><Dot c={s.color} />{s.name}</span>)}
          {line != null && <span className="flex items-center gap-1"><span className="w-4 border-t-2 border-dashed border-stone-500" />Usual {n0(line)}</span>}
        </span>
      </div>
      <div className="mt-1 min-h-5 text-xs text-stone-700">
        {i != null && <>
          <b>{dayLabel(days[i], { weekday: true })}</b>: {series.length > 1 ? series.map((s) => `${s.name} ${n0(s.values[i])}`).join(' · ') : n0(totals[i])}{note?.(days[i]) && ` · ${note(days[i])}`}
          {onOpen && <button type="button" className="ml-2 font-semibold text-ae-blue underline" onClick={() => onOpen(days[i])}>Open day</button>}
        </>}
      </div>
      <div className="mt-4 flex gap-2">
        <div className="relative h-36 w-9 text-right text-[10px] text-stone-500">
          {[0, 0.5, 1].map((f) => <span key={f} className="absolute right-0 translate-y-1/2 tabular-nums" style={{ bottom: `${f * 100}%` }}>{fmtN(max * f)}</span>)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative h-36">
            {[0.5, 1].map((f) => <div key={f} className="absolute inset-x-0 border-t border-stone-200" style={{ bottom: `${f * 100}%` }} />)}
            <div className="absolute inset-0 flex items-end gap-[2px] border-b border-stone-400">
              {days.map((d, n) => (
                <button key={d} type="button" aria-label={`${dayLabel(d)}: ${series.map((s) => `${s.name} ${n0(s.values[n])}`).join(', ')}`}
                  className={`relative flex h-full min-w-0 flex-1 items-end justify-center ${i === n ? 'bg-stone-100' : ''}`} onMouseEnter={() => setAt(n)} onFocus={() => setAt(n)} onClick={() => setAt(n)}>
                  {few && totals[n] > 0 && <span className={`absolute z-10 rounded bg-white/90 px-0.5 text-[11px] leading-none tabular-nums text-stone-800 ${d === mark ? 'font-bold' : ''}`} style={{ bottom: `calc(${(totals[n] / max) * 100}% + 2px)` }}>{n0(totals[n])}</span>}
                  <span className="flex w-full max-w-10 flex-col-reverse gap-[2px] overflow-hidden rounded-t" style={{ height: `${(totals[n] / max) * 100}%`, minHeight: totals[n] ? 2 : 0 }}>
                    {series.map((s) => s.values[n] > 0 && <span key={s.name} style={{ flex: `${s.values[n]} 0 0px`, background: s.color }} />)}
                  </span>
                </button>
              ))}
            </div>
            {line != null && <div className="pointer-events-none absolute inset-x-0 border-t-2 border-dashed border-stone-500" style={{ bottom: `${(line / max) * 100}%` }} />}
          </div>
          <div className="mt-1 flex gap-[2px] text-[10px] text-stone-600">
            {days.map((d, n) => <span key={d} className={`min-w-0 flex-1 whitespace-nowrap text-center ${d === mark ? 'font-bold text-stone-900' : ''}`}>{few ? dayLabel(d, {}) : n % 5 === 0 ? Number(d.slice(8)) : ''}</span>)}
          </div>
        </div>
      </div>
    </Card>
  )
}

/** The packing plan as one bar, then the products that were not done. */
function PlanBar({ plan, notDone }: { plan: PlanSplit; notDone: [string, PlanSplit][] }) {
  const parts = [
    { name: 'On time', n: plan.onTime, c: '#15803d' }, { name: 'Late', n: plan.late, c: '#86c99b' }, { name: 'Missed', n: plan.missed, c: '#c62828' },
    { name: 'Cancelled', n: plan.cancelled, c: '#78716c' }, { name: 'To do', n: plan.todo, c: '#d6d3d1' },
  ].filter((x) => Math.round(x.n) > 0)
  if (!parts.length) return null
  return (
    <Card>
      <div className="flex items-baseline justify-between"><h3 className="font-bold text-ae-blue">Packing plan</h3><Sub>{n0(plan.planned)} units planned</Sub></div>
      <div className="mt-3 flex h-6 gap-[2px] overflow-hidden rounded">
        {parts.map((x) => <div key={x.name} title={`${x.name}: ${n0(x.n)}`} style={{ flex: `${x.n} 0 0px`, minWidth: 3, background: x.c }} />)}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {parts.map((x) => <span key={x.name} className="flex items-center gap-1.5"><Dot c={x.c} />{x.name} <b>{n0(x.n)}</b></span>)}
      </div>
      {notDone.length > 0 && (
        <div className="mt-3 border-t border-stone-200 pt-2">
          <div className="text-xs font-semibold text-stone-600">Not done</div>
          <ul className="mt-1 space-y-1 text-sm">
            {notDone.slice(0, 5).map(([n, x]) => (
              <li key={n} className="flex justify-between gap-3"><span>{n}</span><span className="whitespace-nowrap">{[Math.round(x.missed) > 0 && `${n0(x.missed)} missed`, Math.round(x.cancelled) > 0 && `${n0(x.cancelled)} cancelled`].filter(Boolean).join(' · ')}</span></li>
            ))}
          </ul>
          {notDone.length > 5 && <div className="mt-1 text-xs text-stone-500">+{notDone.length - 5} more in Excel (Plan)</div>}
        </div>
      )}
    </Card>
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
