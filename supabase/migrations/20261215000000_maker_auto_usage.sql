-- Contract manufacturers: stock there now goes down by itself (Jay, 15 Dec).
--  * Raw materials: recipe × kg received, taken from that manufacturer's stock.
--  * Packaging: received packed → from the manufacturer's stock; received in bulk and filled here →
--    from the main store, as before.
--  * Not enough there → it goes below zero and the app shows "Transfer not recorded".
--  * Only batches not finished on 15 Dec and new ones (batches.maker_auto). Older ones were corrected by hand.
--  * Closing stock is now a true-up. Once recorded for a batch, that batch's lines for those items at
--    that manufacturer stay as they were, so later edits can't undo the physical count.
-- Same kinds as in-house (used_make is hidden from people without recipe access).

-- Added as false first so finished batches stay as they are.
alter table public.batches add column maker_auto boolean not null default false;
alter table public.batches alter column maker_auto set default true;
update public.batches set maker_auto = true where stage not in ('moved', 'cancelled');

create or replace function public.mat_sync_batch(p_batch uuid) returns void language plpgsql security definer set search_path = '' as $$
declare
  b public.batches;
  r public.mat_recipes;
  main uuid := public.mat_main();
  mk uuid;        -- the manufacturer's place, for batches that use stock there
  packed boolean; -- received already packed from a manufacturer
begin
  delete from public.mat_moves m where m.batch_id = p_batch and m.auto
    and not exists (select 1 from public.mat_moves c where c.batch_id = p_batch and c.kind = 'used_maker' and not c.auto
      and c.item_id = m.item_id and c.place_id = m.place_id);
  select * into b from public.batches where id = p_batch;
  if b is null or b.stage = 'cancelled' then return; end if;
  packed := b.manufacturer_id is not null and b.made_kg is null;
  if b.manufacturer_id is not null and b.maker_auto and b.from_lot is null then
    select p.id into mk from public.mat_places p where p.kind = 'maker' and p.manufacturer_id = b.manufacturer_id order by p.active desc, p.sort limit 1;
  end if;

  -- Raw materials: at Making done (in-house) or when received (manufacturer). Not for batches filled from bulk.
  if b.from_lot is null and (b.manufacturer_id is null or mk is not null) then
    select * into r from public.mat_recipes where product_id = b.product_id;
    if r.output_kg is not null then
      insert into public.mat_moves (item_id, place_id, qty, kind, auto, batch_id, on_date, note)
      select l.item_id, coalesce(mk, main),
        -round(k.kg / r.output_kg * l.grams / case when i.unit = 'kg' then 1000.0 else 1 end, 4),
        'used_make', true, b.id, k.on_date, 'Recipe × ' || k.kg || ' kg'
      from (
        select b.made_kg as kg, b.made_on as on_date where b.made_kg is not null
        union all
        select sum(coalesce(o.output_kg, o.units * coalesce(o.grammage_g, b.grammage_g) / 1000.0)), o.made_on
          from public.batch_outputs o where packed and o.batch_id = b.id group by o.made_on
      ) k
      join public.mat_recipe_lines l on l.product_id = b.product_id and l.grams > 0
      join public.mat_items i on i.id = l.item_id and not i.count_only
      where k.kg > 0 and k.on_date >= public.mat_start()
        and not exists (select 1 from public.mat_moves c where c.batch_id = b.id and c.kind = 'used_maker' and not c.auto
          and c.item_id = l.item_id and c.place_id = coalesce(mk, main));
    end if;
  end if;

  -- Packaging: filled here → main store; received packed → the manufacturer's stock.
  if not packed or mk is not null then
    insert into public.mat_moves (item_id, place_id, qty, kind, auto, batch_id, on_date, note)
    select pr.item_id, case when packed then mk else main end,
      -round(sum(o.units * pr.qty / case when i.pouches_per_kg is not null and i.unit = 'kg' then i.pouches_per_kg else 1 end), 4),
      'used_fill', true, b.id, o.made_on, sum(o.units) || ' × ' || trim(to_char(coalesce(o.grammage_g, b.grammage_g), 'FM99990.##')) || ' g'
    from public.batch_outputs o
    join public.mat_pack_rules pr on pr.product_id = b.product_id and pr.grammage_g = coalesce(o.grammage_g, b.grammage_g)
    join public.mat_items i on i.id = pr.item_id
    where o.batch_id = b.id and o.made_on >= public.mat_start() and o.units > 0 and not i.count_only
      and (i.unit = 'pcs' or i.pouches_per_kg is not null)
      and not exists (select 1 from public.mat_moves c where c.batch_id = b.id and c.kind = 'used_maker' and not c.auto
        and c.item_id = pr.item_id and c.place_id = case when packed then mk else main end)
    group by pr.item_id, o.made_on, coalesce(o.grammage_g, b.grammage_g);
  end if;
end $$;
revoke all on function public.mat_sync_batch(uuid) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.mat_close_maker(p_place uuid, p_batch uuid, p_lines jsonb, p_bring_back boolean, p_date date, p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  l jsonb;
  it uuid;
  left_ numeric;
  cur numeric;
  g uuid;
  main uuid := public.mat_main();
  pl public.mat_places;
  bl text;
  n int := 0;
begin
  if not public.can_plan() then raise exception 'Only the production team can record this.'; end if;
  select * into pl from public.mat_places where id = p_place;
  if pl is null or pl.kind <> 'maker' then raise exception 'Please choose a manufacturer.'; end if;
  if p_date is null or p_date > public.today_ist() then raise exception 'Please choose today or an earlier date.'; end if;
  -- Closing stock before the batch is received would be taken off twice.
  if exists (select 1 from public.batches where id = p_batch and stage = 'planned') then
    raise exception 'Please mark this batch as received first, then enter what''s left.';
  end if;
  select coalesce(batch_no, 'batch') into bl from public.batches where id = p_batch;
  for l in select * from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) loop
    it := nullif(l ->> 'item', '')::uuid;
    left_ := nullif(l ->> 'left', '')::numeric;
    if it is null or left_ is null then continue; end if;
    if left_ < 0 then raise exception 'What''s left can''t be negative.'; end if;
    cur := public.mat_qty(it, p_place);
    if left_ <> cur then
      insert into public.mat_moves (item_id, place_id, qty, kind, batch_id, on_date, note, person_id)
      values (it, p_place, left_ - cur, 'used_maker', p_batch, p_date,
        'Closing stock at ' || pl.name || coalesce(' for ' || bl, '') || coalesce(': ' || nullif(trim(p_note), ''), ''), auth.uid());
    end if;
    if p_bring_back and left_ > 0 then
      g := gen_random_uuid();
      insert into public.mat_moves (item_id, place_id, qty, kind, ref, on_date, note, person_id)
      values (it, p_place, -left_, 'sent', g, p_date, 'Brought back', auth.uid()), (it, main, left_, 'sent', g, p_date, 'Brought back', auth.uid());
    end if;
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Please enter what''s left for at least one item.'; end if;
  perform public.mat_log('mat_closed_at_maker', 'recorded closing stock at ' || pl.name || coalesce(' for ' || bl, '') ||
    case when p_bring_back then ' and brought it back' else '' end, p_batch::text);
end $function$;
