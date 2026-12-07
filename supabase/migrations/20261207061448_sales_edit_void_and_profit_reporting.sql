begin;

alter table public.products
  add column if not exists tags text[] not null default '{}';

create table if not exists public.product_tags (
  id text primary key,
  label text not null,
  color text not null,
  created_at timestamptz not null default now()
);

alter table public.product_tags enable row level security;

drop policy if exists product_tags_select on public.product_tags;
create policy product_tags_select on public.product_tags
  for select to authenticated using (true);

drop policy if exists product_tags_insert on public.product_tags;
create policy product_tags_insert on public.product_tags
  for insert to authenticated
  with check (public.has_role(array['admin', 'store_manager']::public.app_role[]));

drop policy if exists product_tags_update on public.product_tags;
create policy product_tags_update on public.product_tags
  for update to authenticated
  using (public.has_role(array['admin', 'store_manager']::public.app_role[]))
  with check (public.has_role(array['admin', 'store_manager']::public.app_role[]));

drop policy if exists product_tags_delete on public.product_tags;
create policy product_tags_delete on public.product_tags
  for delete to authenticated
  using (public.has_role(array['admin', 'store_manager']::public.app_role[]));

grant select, insert, update, delete on public.product_tags to authenticated;
revoke all on public.product_tags from anon;

drop policy if exists store_settings_insert on public.store_settings;
create policy store_settings_insert on public.store_settings
  for insert to authenticated
  with check (public.has_role(array['admin', 'store_manager']::public.app_role[]));

drop policy if exists store_settings_update on public.store_settings;
create policy store_settings_update on public.store_settings
  for update to authenticated
  using (public.has_role(array['admin', 'store_manager']::public.app_role[]))
  with check (public.has_role(array['admin', 'store_manager']::public.app_role[]));

alter table public.sale_items
  add column if not exists unit_cost_kes numeric(14,2);

update public.sale_items si
set unit_cost_kes = coalesce(
  (
    select sm.unit_cost_kes
    from public.stock_movements sm
    where sm.reference_type = 'sale'
      and sm.reference_id = si.sale_id
      and sm.product_id = si.product_id
      and sm.quantity_delta = -si.quantity
    order by sm.created_at desc
    limit 1
  ),
  (select p.buying_price_kes from public.products p where p.id = si.product_id),
  0
)
where si.unit_cost_kes is null;

alter table public.sale_items
  alter column unit_cost_kes set default 0,
  alter column unit_cost_kes set not null;

create index if not exists idx_stock_movements_reference
  on public.stock_movements(reference_type, reference_id);

create or replace function public.set_sale_item_unit_cost()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.unit_cost_kes is null or new.unit_cost_kes = 0 then
    select coalesce(p.buying_price_kes, 0)
    into new.unit_cost_kes
    from public.products p
    where p.id = new.product_id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sale_item_unit_cost on public.sale_items;
create trigger trg_sale_item_unit_cost
before insert on public.sale_items
for each row execute function public.set_sale_item_unit_cost();

revoke all on function public.set_sale_item_unit_cost() from public, anon, authenticated;

drop policy if exists sale_items_edit_delete on public.sale_items;
create policy sale_items_edit_delete on public.sale_items
for delete to authenticated
using (public.has_role(array['admin','store_manager']::public.app_role[]));

drop policy if exists payments_edit_delete on public.payments;
create policy payments_edit_delete on public.payments
for delete to authenticated
using (public.has_role(array['admin','store_manager']::public.app_role[]));

grant delete on public.sale_items, public.payments to authenticated;

create or replace function public.rpc_update_sale(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, auth
as $$
declare
  v_user_id uuid := auth.uid();
  v_sale_id uuid := (payload->>'sale_id')::uuid;
  v_sale public.sales%rowtype;
  v_customer_id uuid := nullif(payload->>'customer_id', '')::uuid;
  v_customer_name text;
  v_item jsonb;
  v_payment jsonb;
  v_product public.products%rowtype;
  v_subtotal numeric(14,2) := 0;
  v_discount numeric(14,2) := 0;
  v_tax numeric(14,2) := 0;
  v_total numeric(14,2) := 0;
  v_paid numeric(14,2) := 0;
  v_quantity numeric(14,3);
  v_price numeric(14,2);
  v_line_discount numeric(14,2);
  v_line_total numeric(14,2);
  v_unit_cost numeric(14,2);
  v_vat_rate numeric(5,2);
  v_allow_negative_stock boolean := false;
begin
  if v_user_id is null
    or not public.has_role(array['admin','store_manager']::public.app_role[]) then
    raise exception 'Only an administrator or store manager can edit completed sales';
  end if;

  if jsonb_typeof(payload->'items') is distinct from 'array'
    or jsonb_array_length(payload->'items') = 0
    or jsonb_typeof(payload->'payments') is distinct from 'array' then
    raise exception 'A sale must include at least one item and a payments array';
  end if;

  select * into v_sale
  from public.sales
  where id = v_sale_id
  for update;

  if not found or v_sale.status <> 'completed' then
    raise exception 'Only completed sales can be edited';
  end if;
  if exists (select 1 from public.returns r where r.sale_id = v_sale_id) then
    raise exception 'Sales with recorded returns cannot be edited';
  end if;
  if exists (
    select 1 from public.invoices i
    where i.sale_id = v_sale_id and i.status <> 'cancelled'
  ) then
    raise exception 'Cancel the related invoice before editing this sale';
  end if;

  if v_customer_id is not null then
    select c.full_name into v_customer_name
    from public.customers c
    where c.id = v_customer_id and c.active = true;
    if not found then
      raise exception 'Customer not found or inactive';
    end if;
  else
    v_customer_name := coalesce(nullif(payload->>'customer_name_snapshot', ''), 'Walk-In Customer');
  end if;

  select coalesce(ss.vat_rate_percent, 16), coalesce(ss.allow_negative_stock, false)
  into v_vat_rate, v_allow_negative_stock
  from public.store_settings ss
  limit 1;
  v_vat_rate := coalesce(v_vat_rate, 16);

  for v_item in select to_jsonb(si) from public.sale_items si where si.sale_id = v_sale_id loop
    update public.products
    set stock_on_hand = stock_on_hand + (v_item->>'quantity')::numeric,
        updated_at = now()
    where id = (v_item->>'product_id')::uuid;

    insert into public.stock_movements (
      product_id, movement_type, quantity_delta, unit_cost_kes,
      reference_type, reference_id, reason, created_by
    )
    values (
      (v_item->>'product_id')::uuid, 'adjustment', (v_item->>'quantity')::numeric,
      (v_item->>'unit_cost_kes')::numeric, 'sale_edit_reversal', v_sale_id,
      'Restore stock before editing sale ' || v_sale.receipt_number, v_user_id
    );
  end loop;

  delete from public.payments where sale_id = v_sale_id;
  delete from public.sale_items where sale_id = v_sale_id;

  for v_item in select value from jsonb_array_elements(payload->'items') loop
    v_quantity := (v_item->>'quantity')::numeric;
    v_price := (v_item->>'unit_price_kes')::numeric;
    v_line_discount := coalesce((v_item->>'discount_kes')::numeric, 0);

    if v_quantity <= 0 or v_price < 0 or v_line_discount < 0
      or v_line_discount > v_quantity * v_price then
      raise exception 'Sale item quantity, price, or discount is invalid';
    end if;

    select * into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
    for update;
    if not found then
      raise exception 'A sale product no longer exists';
    end if;
    v_unit_cost := coalesce(
      nullif(v_item->>'unit_cost_kes', '')::numeric,
      v_product.buying_price_kes,
      0
    );
    if v_unit_cost < 0 then
      raise exception 'Sale item costs cannot be negative';
    end if;
    if not v_allow_negative_stock and v_product.stock_on_hand < v_quantity then
      raise exception 'Insufficient stock for "%". Available: %, requested: %',
        v_product.product_name, v_product.stock_on_hand, v_quantity;
    end if;

    v_line_total := round(v_quantity * v_price - v_line_discount, 2);
    v_subtotal := v_subtotal + (v_quantity * v_price);
    v_discount := v_discount + v_line_discount;

    insert into public.sale_items (
      sale_id, product_id, product_name_snapshot, sku_snapshot, quantity,
      unit_price_kes, discount_kes, line_total_kes, unit_cost_kes
    ) values (
      v_sale_id, v_product.id, v_product.product_name, v_product.sku, v_quantity,
      v_price, v_line_discount, v_line_total, v_unit_cost
    );

    update public.products
    set stock_on_hand = stock_on_hand - v_quantity,
        updated_at = now()
    where id = v_product.id;

    insert into public.stock_movements (
      product_id, movement_type, quantity_delta, unit_cost_kes,
      reference_type, reference_id, reason, created_by
    ) values (
      v_product.id, 'sale', -v_quantity, v_unit_cost,
      'sale', v_sale_id, 'Updated sale ' || v_sale.receipt_number, v_user_id
    );
  end loop;

  for v_payment in select value from jsonb_array_elements(payload->'payments') loop
    if (v_payment->>'amount_kes')::numeric <= 0 then
      raise exception 'Payment amounts must be greater than zero';
    end if;
    v_paid := v_paid + (v_payment->>'amount_kes')::numeric;

    insert into public.payments (
      sale_id, method, amount_kes, provider_reference, received_by,
      received_at, verification_status, verified_by, verified_at, notes
    ) values (
      v_sale_id, (v_payment->>'method')::public.payment_method,
      (v_payment->>'amount_kes')::numeric, nullif(v_payment->>'provider_reference', ''),
      coalesce(nullif(v_payment->>'received_by', '')::uuid, v_user_id),
      coalesce(nullif(v_payment->>'received_at', '')::timestamptz, now()),
      coalesce(nullif(v_payment->>'verification_status', '')::public.payment_verification_status, 'verified'),
      nullif(v_payment->>'verified_by', '')::uuid,
      nullif(v_payment->>'verified_at', '')::timestamptz,
      nullif(v_payment->>'notes', '')
    );
  end loop;

  v_subtotal := round(v_subtotal, 2);
  v_discount := round(v_discount, 2);
  v_total := greatest(0, v_subtotal - v_discount);
  if v_paid > v_total then
    raise exception 'Total payments cannot exceed the updated sale total';
  end if;
  if v_vat_rate > 0 then
    v_tax := round(v_total * (v_vat_rate / (100 + v_vat_rate)), 2);
  end if;

  update public.sales
  set customer_id = v_customer_id,
      customer_name_snapshot = v_customer_name,
      notes = nullif(payload->>'notes', ''),
      subtotal_kes = v_subtotal,
      discount_kes = v_discount,
      tax_kes = v_tax,
      total_kes = v_total,
      amount_paid_kes = round(v_paid, 2),
      updated_at = now()
  where id = v_sale_id;

  return jsonb_build_object('success', true, 'sale_id', v_sale_id, 'total_kes', v_total);
end;
$$;

create or replace function public.rpc_void_sale(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public, auth
as $$
declare
  v_user_id uuid := auth.uid();
  v_sale public.sales%rowtype;
  v_item record;
begin
  if v_user_id is null
    or not public.has_role(array['admin','store_manager']::public.app_role[]) then
    raise exception 'Only an administrator or store manager can void completed sales';
  end if;

  select * into v_sale
  from public.sales
  where id = (payload->>'sale_id')::uuid
  for update;

  if not found then
    raise exception 'Sale not found';
  end if;
  if v_sale.status = 'voided' then
    return jsonb_build_object('success', true, 'sale_id', v_sale.id, 'status', 'voided');
  end if;
  if v_sale.status <> 'completed' then
    raise exception 'Only completed sales can be voided';
  end if;
  if exists (select 1 from public.returns r where r.sale_id = v_sale.id) then
    raise exception 'Sales with recorded returns cannot be voided';
  end if;
  if exists (
    select 1 from public.invoices i
    where i.sale_id = v_sale.id and i.status <> 'cancelled'
  ) then
    raise exception 'Cancel the related invoice before voiding this sale';
  end if;

  for v_item in
    select si.product_id, si.quantity, si.unit_cost_kes
    from public.sale_items si
    where si.sale_id = v_sale.id
    order by si.product_id
  loop
    update public.products
    set stock_on_hand = stock_on_hand + v_item.quantity,
        updated_at = now()
    where id = v_item.product_id;

    insert into public.stock_movements (
      product_id, movement_type, quantity_delta, unit_cost_kes,
      reference_type, reference_id, reason, created_by
    ) values (
      v_item.product_id, 'adjustment', v_item.quantity, v_item.unit_cost_kes,
      'sale_void', v_sale.id, 'Restore stock for voided sale ' || v_sale.receipt_number, v_user_id
    );
  end loop;

  update public.sales
  set status = 'voided', updated_at = now()
  where id = v_sale.id;

  return jsonb_build_object('success', true, 'sale_id', v_sale.id, 'status', 'voided');
end;
$$;

revoke all on function public.rpc_update_sale(jsonb) from public, anon;
revoke all on function public.rpc_void_sale(jsonb) from public, anon;
grant execute on function public.rpc_update_sale(jsonb) to authenticated;
grant execute on function public.rpc_void_sale(jsonb) to authenticated;

create or replace view public.v_daily_profit_summary
with (security_invoker = true)
as
with daily_sales as (
  select
    (coalesce(s.completed_at, s.created_at) at time zone 'Africa/Nairobi')::date as sale_date,
    count(*) as sales_count,
    coalesce(sum(s.total_kes), 0) as gross_sales_kes,
    coalesce(sum(s.tax_kes), 0) as vat_kes,
    coalesce(sum(items.cost_of_goods_kes), 0) as cost_of_goods_kes
  from public.sales s
  left join lateral (
    select sum(si.quantity * si.unit_cost_kes) as cost_of_goods_kes
    from public.sale_items si
    where si.sale_id = s.id
  ) items on true
  where s.status = 'completed'
  group by (coalesce(s.completed_at, s.created_at) at time zone 'Africa/Nairobi')::date
),
daily_expenses as (
  select e.expense_date as sale_date, coalesce(sum(e.amount_kes), 0) as expenses_kes
  from public.expenses e
  group by e.expense_date
),
daily_returns as (
  select
    (r.created_at at time zone 'Africa/Nairobi')::date as sale_date,
    coalesce(sum(r.total_refund_kes), 0) as returns_kes,
    coalesce(sum(r.total_refund_kes * 16.0 / 116), 0) as return_vat_kes,
    coalesce(sum(
      case when ri.restock_inventory
        then ri.quantity * coalesce(sale_cost.unit_cost_kes, p.buying_price_kes, 0)
        else 0
      end
    ), 0) as returned_cost_of_goods_kes
  from public.returns r
  left join public.return_items ri on ri.return_id = r.id
  left join public.products p on p.id = ri.product_id
  left join lateral (
    select sum(si.quantity * si.unit_cost_kes) / nullif(sum(si.quantity), 0) as unit_cost_kes
    from public.sale_items si
    where si.sale_id = r.sale_id
      and si.product_id = ri.product_id
  ) sale_cost on true
  group by (r.created_at at time zone 'Africa/Nairobi')::date
),
report_dates as (
  select sale_date from daily_sales
  union
  select sale_date from daily_expenses
  union
  select sale_date from daily_returns
)
select
  dates.sale_date,
  coalesce(s.sales_count, 0) as sales_count,
  coalesce(s.gross_sales_kes, 0) as gross_sales_kes,
  coalesce(r.returns_kes, 0) as returns_kes,
  coalesce(s.vat_kes, 0) - coalesce(r.return_vat_kes, 0) as vat_kes,
  coalesce(s.cost_of_goods_kes, 0) - coalesce(r.returned_cost_of_goods_kes, 0) as cost_of_goods_kes,
  coalesce(s.gross_sales_kes, 0) - coalesce(s.vat_kes, 0) + coalesce(r.return_vat_kes, 0)
    - coalesce(r.returns_kes, 0) - coalesce(s.cost_of_goods_kes, 0)
    + coalesce(r.returned_cost_of_goods_kes, 0) as gross_profit_kes,
  coalesce(e.expenses_kes, 0) as expenses_kes,
  coalesce(s.gross_sales_kes, 0) - coalesce(s.vat_kes, 0)
    + coalesce(r.return_vat_kes, 0) - coalesce(r.returns_kes, 0)
    - coalesce(s.cost_of_goods_kes, 0) + coalesce(r.returned_cost_of_goods_kes, 0)
    - coalesce(e.expenses_kes, 0) as net_profit_kes
from report_dates dates
left join daily_sales s on s.sale_date = dates.sale_date
left join daily_expenses e on e.sale_date = dates.sale_date
left join daily_returns r on r.sale_date = dates.sale_date;

grant select on public.v_daily_profit_summary to authenticated;

commit;