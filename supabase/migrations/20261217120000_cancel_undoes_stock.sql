-- Cancelling a batch undoes everything it did to stock: finished packs come off Gala 17, bulk it took
-- goes back in full, bulk it put aside is removed. Raw material and packaging were already handled
-- by mat_sync_batch. Reopening a cancelled batch puts it back to where it was.

/** Internal. Removes a batch's packs and bulk from stock; returns a short note of what was undone. */
create or replace function public.undo_batch_stock(p_batch uuid, p_reason text)
returns text language plpgsql security definer set search_path to 'public' as $function$
declare
  b public.batches;
  r record;
  away int;
  have int;
  packs int;
  said text[] := '{}';
begin
  select * into b from public.batches where id = p_batch for update;

  select coalesce(sum(units), 0) into away from public.fg_moves where batch_id = b.id and location <> 'gala17';
  if away > 0 then
    raise exception '% packs of this batch have already gone to Gala 6, so it can''t be cancelled.', away;
  end if;

  -- Packs someone already took out by hand: put them back first, so they are not taken out twice.
  for r in
    select made_on, coalesce(grammage_g, b.grammage_g) g, sum(units)::int u from public.batch_outputs
    where batch_id = b.id and made_on >= date '2026-11-04' and units > 0 group by 1, 2
  loop
    select coalesce(sum(units), 0) into have from public.fg_moves
    where location = 'gala17' and batch_id = b.id and product_id = b.product_id and made_on = r.made_on and grammage_g is not distinct from r.g;
    if have < r.u then
      insert into public.fg_moves (location, product_id, grammage_g, batch_id, batch_no, made_on, units, kind, reason, person_id)
      values ('gala17', b.product_id, r.g, b.id, b.batch_no, r.made_on, r.u - have, 'adjust', 'Batch cancelled: had been taken out by hand', auth.uid());
    end if;
  end loop;
  select coalesce(sum(units), 0) into packs from public.batch_outputs where batch_id = b.id;
  delete from public.batch_outputs where batch_id = b.id; -- the trigger takes the packs off Gala 17
  if packs > 0 then said := said || (packs || ' packs taken off stock'); end if;

  -- Bulk this batch put aside.
  for r in
    select l.id, sum(m.kg) kg, sum(m.kg) filter (where m.kind = 'in') came, bool_and(m.kind = 'in') untouched
    from public.bulk_lots l join public.bulk_moves m on m.lot_id = l.id where l.batch_id = b.id group by l.id
  loop
    if r.untouched then
      delete from public.bulk_moves where lot_id = r.id;
      delete from public.bulk_lots where id = r.id;
    elsif r.kg = r.came then
      insert into public.bulk_moves (lot_id, kg, kind, batch_id, reason, person_id) values (r.id, -r.kg, 'write_off', b.id, 'Batch cancelled', auth.uid());
    else
      raise exception 'Some of its bulk stock has already been used, so it can''t be cancelled.';
    end if;
    said := said || (r.came || ' kg bulk removed');
  end loop;

  -- Bulk this batch took.
  if b.from_lot is not null then
    select -coalesce(sum(kg), 0) kg into r from public.bulk_moves where lot_id = b.from_lot and batch_id = b.id and kind in ('take', 'return');
    if r.kg > 0 then
      insert into public.bulk_moves (lot_id, kg, kind, batch_id, reason, person_id) values (b.from_lot, r.kg, 'return', b.id, trim(p_reason), auth.uid());
      said := said || (r.kg || ' kg back to bulk stock');
    end if;
  end if;
  return nullif(array_to_string(said, ', '), '');
end $function$;
revoke all on function public.undo_batch_stock(uuid, text) from public, anon, authenticated;

create or replace function public.cancel_batch(p_id uuid, p_reason text, p_code text default null)
returns void language plpgsql security definer set search_path to 'public' as $function$
declare
  b public.batches;
  undone text;
begin
  if not public.can_plan() then raise exception 'Only the production team can cancel batches.'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Please give a reason.'; end if;
  if p_code is not null and p_code not in ('mistake', 'stock', 'staff', 'machine', 'other') then raise exception 'Please choose a reason from the list.'; end if;
  select * into b from public.batches where id = p_id for update;
  if b is null then raise exception 'Batch not found.'; end if;
  if b.stage in ('moved', 'cancelled') then raise exception 'This batch is already closed.'; end if;
  undone := public.undo_batch_stock(b.id, p_reason);
  update public.batches set stage = 'cancelled', cancel_reason = trim(p_reason), cancel_code = p_code, closed_at = now(), updated_at = now() where id = b.id;
  insert into public.batch_events (batch_id, person_id, from_stage, to_stage, note)
  values (b.id, auth.uid(), b.stage, 'cancelled', trim(p_reason) || coalesce(' (' || undone || ')', ''));
  perform public.log_batch(b, 'batch_cancelled', 'cancelled ' || public.batch_label(b) || ': ' || trim(p_reason) || coalesce(' (' || undone || ')', ''));
end $function$;

create or replace function public.reopen_batch(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path to 'public' as $function$
declare
  b public.batches;
  lot_ids uuid[];
  back text;
  left_ numeric;
begin
  if not public.can_plan() then raise exception 'Only the production team can reopen batches.'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Please give a reason.'; end if;
  select * into b from public.batches where id = p_id for update;
  if b is null then raise exception 'Batch not found.'; end if;
  if b.stage not in ('moved', 'cancelled') then raise exception 'This batch is not closed.'; end if;
  if b.stage = 'moved' then
    select coalesce(array_agg(id), '{}') into lot_ids from public.bulk_lots where batch_id = b.id;
    if exists (select 1 from public.bulk_moves where lot_id = any(lot_ids) and kind <> 'in') then
      raise exception 'Some of its bulk stock has already been used. Write it off or fill it instead.';
    end if;
    delete from public.bulk_moves where lot_id = any(lot_ids);
    delete from public.bulk_lots where id = any(lot_ids);
  elsif b.from_lot is not null and b.made_kg > 0 then
    -- Cancelling gave the bulk back, so take it again.
    perform 1 from public.bulk_lots where id = b.from_lot for update;
    select coalesce(sum(kg), 0) into left_ from public.bulk_moves where lot_id = b.from_lot;
    if b.made_kg > left_ + 0.0005 then raise exception 'Only % kg is left in that bulk lot.', left_; end if;
    insert into public.bulk_moves (lot_id, kg, kind, batch_id, person_id) values (b.from_lot, -b.made_kg, 'take', b.id, auth.uid());
  end if;
  back := case when b.made_kg is not null then 'made' else 'planned' end;
  update public.batches set stage = back, closed_at = null, cancel_reason = null, cancel_code = null, kept_in_bulk = false, updated_at = now() where id = b.id;
  insert into public.batch_events (batch_id, person_id, from_stage, to_stage, note) values (b.id, auth.uid(), b.stage, back, trim(p_reason));
  perform public.log_batch(b, 'batch_reopened', 'reopened ' || public.batch_label(b) || ': ' || trim(p_reason));
end $function$;
