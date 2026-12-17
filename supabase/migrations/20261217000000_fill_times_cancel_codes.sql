-- For the production report (Jay, 17 Dec):
--  * Filling: start and end time (and break), for units per person per hour. All lines saved together
--    share batch_id + created_at and carry the same times, so count the time once per fill.
--  * Cancelling: a reason from a list, so entry mistakes aren't counted as lost production.
-- The new inputs are optional here, so phones still on the old screen keep working.
alter table public.batch_outputs add column start_time time, add column end_time time, add column break_min integer;
alter table public.batches add column cancel_code text check (cancel_code in ('mistake', 'stock', 'staff', 'machine', 'other'));

drop function public.fill_done(p_id uuid, p_date date, p_lines jsonb, p_to_bulk_kg numeric, p_workers uuid[], p_note text, p_more boolean, p_input_kg numeric);
CREATE OR REPLACE FUNCTION public.fill_done(p_id uuid, p_date date, p_lines jsonb, p_to_bulk_kg numeric DEFAULT 0, p_workers uuid[] DEFAULT NULL::uuid[], p_note text DEFAULT NULL::text, p_more boolean DEFAULT false, p_input_kg numeric DEFAULT NULL::numeric, p_start time DEFAULT NULL, p_end time DEFAULT NULL, p_break_min integer DEFAULT NULL)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  b public.batches;
  l jsonb;
  w uuid[];
  names text;
  total int := 0;
  g numeric;
  u int;
  pk text;
  n int := 0;
begin
  if not public.is_team() then raise exception 'Please log in again.'; end if;
  select * into b from public.batches where id = p_id for update;
  if b is null then raise exception 'Batch not found.'; end if;
  if b.stage not in ('planned', 'made', 'manufacturing', 'filling', 'qc', 'done') then raise exception 'This batch is already closed.'; end if;
  if p_date is null or p_date > public.today_ist() then raise exception 'Please choose today or an earlier date.'; end if;
  if p_start is not null and p_end is not null then
    if p_end <= p_start then raise exception 'End time must be after the start time.'; end if;
    if coalesce(p_break_min, 0) < 0 or coalesce(p_break_min, 0) >= extract(epoch from (p_end - p_start)) / 60 then raise exception 'Please check the break minutes.'; end if;
  end if;
  if coalesce(p_to_bulk_kg, 0) < 0 then raise exception 'Bulk kg can''t be negative.'; end if;
  w := case when p_workers is null then b.workers else public.clean_workers(p_workers) end;
  if coalesce(cardinality(w), 0) = 0 then raise exception 'Please choose who filled it.'; end if;
  select string_agg(name, ', ' order by name) into names from public.workers where id = any(w);
  for l in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    g := nullif((l ->> 'grams'), '')::numeric;
    u := nullif((l ->> 'units'), '')::int;
    pk := coalesce(nullif(l ->> 'pack', ''), case when g is distinct from b.grammage_g and g >= 500 then 'bulk' else b.pack_type end);
    if u is null or u <= 0 then continue; end if;
    if g is null or g <= 0 then raise exception 'Every line needs a pack size.'; end if;
    insert into public.batch_outputs (batch_id, made_on, units, output_kg, input_kg, packed_by, note, created_by, grammage_g, pack_type, start_time, end_time, break_min)
    values (b.id, p_date, u, round(u * g / 1000.0, 3), case when n = 0 then p_input_kg end, names, case when n = 0 then nullif(trim(p_note), '') end, auth.uid(), g, pk, p_start, p_end, p_break_min);
    total := total + u;
    n := n + 1;
  end loop;
  if n = 0 and coalesce(p_to_bulk_kg, 0) = 0 then raise exception 'Please enter the units filled.'; end if;
  update public.batches set workers = w, updated_at = now() where id = b.id;
  if coalesce(p_to_bulk_kg, 0) > 0 then
    perform public.new_lot(b, p_to_bulk_kg, p_date, 'put_aside', 'Put aside at filling');
  end if;
  if p_more then
    insert into public.batch_events (batch_id, person_id, from_stage, to_stage, note)
    values (b.id, auth.uid(), b.stage, b.stage, 'Part filled: ' || total || ' units, more to fill');
    perform public.log_batch(b, 'batch_part_moved', 'filled ' || total || ' units of ' || public.batch_label(b) || ' (more to fill)');
  else
    update public.batches set stage = 'moved', closed_at = now(), updated_at = now() where id = b.id;
    insert into public.batch_events (batch_id, person_id, from_stage, to_stage, note)
    values (b.id, auth.uid(), b.stage, 'moved', total || ' units filled' ||
      case when coalesce(p_to_bulk_kg, 0) > 0 then ', ' || p_to_bulk_kg || ' kg to bulk' else '' end);
    perform public.log_batch(b, 'batch_moved_to_inventory', 'filled ' || public.batch_label(b) || ': ' || total || ' units' ||
      case when coalesce(p_to_bulk_kg, 0) > 0 then ', ' || p_to_bulk_kg || ' kg to bulk stock' else '' end);
  end if;
end;
$function$;
revoke all on function public.fill_done from public, anon;
grant execute on function public.fill_done to authenticated;

drop function public.cancel_batch(p_id uuid, p_reason text);
CREATE OR REPLACE FUNCTION public.cancel_batch(p_id uuid, p_reason text, p_code text DEFAULT NULL)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  b public.batches;
  back numeric;
begin
  if not public.can_plan() then raise exception 'Only the production team can cancel batches.'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Please give a reason.'; end if;
  if p_code is not null and p_code not in ('mistake', 'stock', 'staff', 'machine', 'other') then raise exception 'Please choose a reason from the list.'; end if;
  select * into b from public.batches where id = p_id for update;
  if b is null then raise exception 'Batch not found.'; end if;
  if b.stage in ('moved', 'cancelled') then raise exception 'This batch is already closed.'; end if;
  if b.from_lot is not null then
    back := round(coalesce(b.made_kg, 0) - coalesce((select sum(output_kg) from public.batch_outputs where batch_id = b.id), 0), 3);
    if back > 0 then
      insert into public.bulk_moves (lot_id, kg, kind, batch_id, reason, person_id) values (b.from_lot, back, 'return', b.id, trim(p_reason), auth.uid());
    end if;
  end if;
  update public.batches set stage = 'cancelled', cancel_reason = trim(p_reason), cancel_code = p_code, closed_at = now(), updated_at = now() where id = b.id;
  insert into public.batch_events (batch_id, person_id, from_stage, to_stage, note)
  values (b.id, auth.uid(), b.stage, 'cancelled', trim(p_reason) || case when back > 0 then ' (' || back || ' kg back to bulk stock)' else '' end);
  perform public.log_batch(b, 'batch_cancelled', 'cancelled ' || public.batch_label(b) || ': ' || trim(p_reason));
end;
$function$;
revoke all on function public.cancel_batch from public, anon;
grant execute on function public.cancel_batch to authenticated;
