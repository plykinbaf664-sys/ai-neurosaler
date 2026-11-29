begin;

create table if not exists public.threads_agent_invoices (
  id uuid primary key default gen_random_uuid(),
  bot_scope text not null,
  telegram_user_id bigint not null check (telegram_user_id > 0),
  provider text not null default 'stars' check (provider in ('stars', 'tribute')),
  amount integer not null check (amount > 0),
  terms_key text not null,
  terms_version text not null,
  terms_url text not null,
  accepted_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 minutes'),
  pre_checkout_id text,
  approved_at timestamptz
);

create index if not exists threads_agent_invoices_owner_idx
  on public.threads_agent_invoices(bot_scope, telegram_user_id, accepted_at desc);
create unique index if not exists threads_agent_pre_checkout_idx
  on public.threads_agent_invoices(bot_scope, pre_checkout_id) where pre_checkout_id is not null;

create table if not exists public.threads_agent_checkout_preferences (
  bot_scope text not null,
  telegram_user_id bigint not null check (telegram_user_id > 0),
  provider text check (provider in ('stars', 'tribute')),
  terms_key text,
  terms_accepted_at timestamptz,
  primary key (bot_scope, telegram_user_id)
);

create table if not exists public.threads_agent_charges (
  id uuid primary key default gen_random_uuid(),
  bot_scope text not null,
  telegram_user_id bigint not null check (telegram_user_id > 0),
  provider text not null check (provider in ('stars', 'tribute')),
  amount integer not null check (amount > 0),
  invoice_id uuid references public.threads_agent_invoices(id),
  telegram_charge_id text unique,
  tribute_purchase_id bigint,
  tribute_transaction_id bigint,
  tribute_product_id bigint,
  paid_at timestamptz,
  refunded_at timestamptz,
  delivered_at timestamptz,
  notified_at timestamptz,
  purchase_event_at timestamptz,
  refund_requested_at timestamptz,
  delivery_claim uuid,
  delivery_claim_until timestamptz,
  notice_claim uuid,
  notice_claim_until timestamptz,
  refund_claim uuid,
  refund_claim_until timestamptz,
  unique (bot_scope, tribute_purchase_id),
  unique (bot_scope, tribute_transaction_id),
  check (paid_at is not null or refunded_at is not null),
  check (
    (provider = 'stars' and invoice_id is not null and telegram_charge_id is not null and
      tribute_purchase_id is null and tribute_transaction_id is null and tribute_product_id is null)
    or (provider = 'tribute' and invoice_id is null and telegram_charge_id is null and
      tribute_purchase_id is not null and tribute_transaction_id is not null and tribute_product_id is not null)
  )
);

create index if not exists threads_agent_charges_invoice_idx on public.threads_agent_charges(invoice_id);
create index if not exists threads_agent_charges_owner_idx on public.threads_agent_charges(bot_scope,telegram_user_id);
alter table public.threads_agent_invoices enable row level security;
alter table public.threads_agent_charges enable row level security;
alter table public.threads_agent_checkout_preferences enable row level security;
revoke all on public.threads_agent_invoices, public.threads_agent_charges, public.threads_agent_checkout_preferences
  from public, anon, authenticated;
grant select on public.threads_agent_invoices, public.threads_agent_charges, public.threads_agent_checkout_preferences to service_role;

create or replace function public.threads_agent_commerce(
  p_action text,
  p_bot_scope text,
  p_telegram_user_id bigint default null,
  p_invoice_id uuid default null,
  p_amount integer default null,
  p_terms_key text default null,
  p_pre_checkout_id text default null,
  p_charge_id text default null,
  p_purchase_id uuid default null,
  p_claim uuid default null,
  p_success boolean default false,
  p_terms_version text default null,
  p_terms_url text default null,
  p_tribute_purchase_id bigint default null,
  p_tribute_transaction_id bigint default null,
  p_tribute_product_id bigint default null,
  p_provider text default 'stars'
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  invoice public.threads_agent_invoices%rowtype;
  charge public.threads_agent_charges%rowtype;
  owner_id bigint := p_telegram_user_id;
  funnel_event text;
  active_purchase uuid;
  pending_checkout boolean;
  sending_payment boolean := p_action in ('settle', 'settle_tribute');
  receipt_provider text;
  checkout public.threads_agent_checkout_preferences%rowtype;
begin
  if p_bot_scope is null or p_bot_scope = '' then return null; end if;

  if p_purchase_id is not null then
    select c.telegram_user_id into owner_id
    from public.threads_agent_charges c where c.id = p_purchase_id and c.bot_scope = p_bot_scope
      and (p_telegram_user_id is null or c.telegram_user_id = p_telegram_user_id);
  end if;
  if owner_id is null or owner_id <= 0 then return null; end if;

  -- Serialize every transition that can affect billing or access for the same buyer.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_bot_scope || ':threads-agent:' || owner_id, 0));

  if p_action in ('lookup', 'accept_terms', 'issue', 'approve') then
    select * into checkout from public.threads_agent_checkout_preferences
    where bot_scope = p_bot_scope and telegram_user_id = owner_id;
    select c.id into active_purchase
    from public.threads_agent_charges c
    where c.bot_scope = p_bot_scope and c.telegram_user_id = owner_id
      and c.paid_at is not null and c.refunded_at is null and c.refund_requested_at is null
    order by c.paid_at, c.id limit 1;

    select exists (
      select 1 from public.threads_agent_invoices i
      where i.bot_scope = p_bot_scope and i.telegram_user_id = owner_id and i.approved_at is not null
        and i.id is distinct from p_invoice_id
        and not exists (select 1 from public.threads_agent_charges c where c.invoice_id = i.id)
    ) or exists (
      select 1 from public.threads_agent_charges c
      where c.bot_scope = p_bot_scope and c.telegram_user_id = owner_id
        and c.refund_requested_at is not null and c.refunded_at is null
    ) into pending_checkout;
  end if;

  if p_action = 'lookup' then
    return pg_catalog.jsonb_build_object('purchase_id', active_purchase, 'pending', pending_checkout, 'provider', checkout.provider);
  end if;

  if p_action = 'accept_terms' then
    if active_purchase is not null or pending_checkout or p_terms_key is null then return null; end if;
    insert into public.threads_agent_checkout_preferences (bot_scope,telegram_user_id,terms_key,terms_accepted_at)
    values (p_bot_scope,owner_id,p_terms_key,now())
    on conflict (bot_scope,telegram_user_id) do update set terms_key = excluded.terms_key, terms_accepted_at = excluded.terms_accepted_at
    returning * into checkout;
    return pg_catalog.jsonb_build_object('accepted',true,'provider',checkout.provider);
  end if;

  if p_action = 'issue' then
    if active_purchase is not null or pending_checkout or p_amount is null or p_amount <= 0
      or p_provider is null or p_provider not in ('stars', 'tribute')
      or p_terms_key is null or p_terms_version is null or p_terms_url is null
      or checkout.terms_key is distinct from p_terms_key or checkout.terms_accepted_at is null
      or checkout.terms_accepted_at <= now() - interval '30 minutes' then
      return null;
    end if;
    if checkout.provider is not null and checkout.provider <> p_provider then return null; end if;
    update public.threads_agent_checkout_preferences set provider = p_provider
    where bot_scope = p_bot_scope and telegram_user_id = owner_id and provider is null;
    select * into invoice from public.threads_agent_invoices i
    where i.bot_scope = p_bot_scope and i.telegram_user_id = owner_id and i.approved_at is null and i.provider = p_provider
      and i.amount = p_amount and i.terms_key = p_terms_key and i.expires_at > now()
    order by i.accepted_at desc limit 1;
    if not found then
      insert into public.threads_agent_invoices (bot_scope,telegram_user_id,provider,amount,terms_key,terms_version,terms_url,accepted_at)
      values (p_bot_scope,owner_id,p_provider,p_amount,p_terms_key,p_terms_version,p_terms_url,checkout.terms_accepted_at) returning * into invoice;
      insert into public.user_events(user_id,event_name,metadata)
      select id,'threads_agent_checkout_started',pg_catalog.jsonb_build_object(
        'provider',p_provider,'amount',p_amount,'currency',case when p_provider = 'stars' then 'XTR' else 'RUB' end
      )
      from public.leads where telegram_user_id = owner_id;
    end if;
    return pg_catalog.jsonb_build_object('invoice_id', invoice.id);
  end if;

  if p_action in ('approve', 'settle', 'observe_refund') then
    select * into invoice from public.threads_agent_invoices i
    where i.id = p_invoice_id and i.bot_scope = p_bot_scope and i.telegram_user_id = owner_id and i.amount = p_amount
      and i.provider = 'stars';
    if not found then return null; end if;

    if p_action = 'approve' then
      if checkout.provider is distinct from 'stars' or active_purchase is not null or pending_checkout
        or invoice.terms_key is distinct from p_terms_key or invoice.expires_at <= now()
        or p_pre_checkout_id is null or length(p_pre_checkout_id) = 0
        or exists (select 1 from public.threads_agent_charges c where c.invoice_id = invoice.id) then
        return null;
      end if;
      if invoice.approved_at is not null then
        return pg_catalog.jsonb_build_object('approved',invoice.pre_checkout_id = p_pre_checkout_id);
      end if;
      update public.threads_agent_invoices set pre_checkout_id = p_pre_checkout_id, approved_at = now() where id = invoice.id;
      return '{"approved":true}'::jsonb;
    end if;

    if invoice.approved_at is null or p_charge_id is null or length(p_charge_id) = 0 then return null; end if;
    receipt_provider := 'stars';
  elsif p_action in ('settle_tribute', 'observe_tribute_refund') then
    if coalesce(p_tribute_purchase_id, 0) <= 0 or coalesce(p_tribute_transaction_id, 0) <= 0
      or coalesce(p_tribute_product_id, 0) <= 0 or coalesce(p_amount, 0) <= 0 then return null; end if;
    receipt_provider := 'tribute';
  end if;

  if receipt_provider is not null then
    insert into public.threads_agent_charges (
      bot_scope,telegram_user_id,provider,amount,invoice_id,telegram_charge_id,
      tribute_purchase_id,tribute_transaction_id,tribute_product_id,paid_at,refunded_at
    )
    values (
      p_bot_scope,owner_id,receipt_provider,p_amount,invoice.id,p_charge_id,
      p_tribute_purchase_id,p_tribute_transaction_id,p_tribute_product_id,
      case when sending_payment then now() end,
      case when not sending_payment then now() end
    )
    on conflict do nothing returning * into charge;
    if charge.id is null then
      select * into charge from public.threads_agent_charges c
      where c.bot_scope = p_bot_scope and c.telegram_user_id = owner_id and c.provider = receipt_provider
        and c.amount = p_amount and (
          (receipt_provider = 'stars' and c.telegram_charge_id = p_charge_id and c.invoice_id = invoice.id)
          or (receipt_provider = 'tribute' and c.tribute_purchase_id = p_tribute_purchase_id
            and c.tribute_transaction_id = p_tribute_transaction_id and c.tribute_product_id = p_tribute_product_id)
        );
      if not found then return null; end if;
      if sending_payment and charge.paid_at is null then
        update public.threads_agent_charges set paid_at = now() where id = charge.id returning * into charge;
      elsif not sending_payment then
        update public.threads_agent_charges set refunded_at = coalesce(refunded_at, now()),
          refund_claim = null, refund_claim_until = null
        where id = charge.id returning * into charge;
      end if;
    end if;
    insert into public.threads_agent_checkout_preferences as preference (bot_scope,telegram_user_id,provider)
    values (p_bot_scope,owner_id,receipt_provider)
    on conflict (bot_scope,telegram_user_id) do update set provider = excluded.provider where preference.provider is null;
    if sending_payment and charge.purchase_event_at is null then
      insert into public.user_events(user_id,event_name,metadata)
      select id,'threads_agent_purchased',pg_catalog.jsonb_build_object(
        'provider',receipt_provider,'amount',p_amount,'currency',case when receipt_provider = 'stars' then 'XTR' else 'RUB' end
      ) from public.leads where telegram_user_id = owner_id;
      if found then update public.threads_agent_charges set purchase_event_at = now() where id = charge.id; end if;
    end if;
    return pg_catalog.jsonb_build_object('purchase_id',charge.id,'awaiting_start',
      receipt_provider = 'tribute' and not exists (select 1 from public.leads where telegram_user_id = owner_id));
  end if;

  if p_claim is null then return null; end if;
  select * into charge from public.threads_agent_charges c where c.id = p_purchase_id and c.paid_at is not null;
  if not found then return null; end if;

  if p_action in ('claim_delivery', 'claim_resend') then
    if charge.refunded_at is not null or charge.refund_requested_at is not null
      or (p_action = 'claim_delivery' and charge.delivered_at is not null) then return null; end if;
    if charge.purchase_event_at is null then
      insert into public.user_events(user_id,event_name,metadata)
      select id,'threads_agent_purchased',pg_catalog.jsonb_build_object(
        'provider',charge.provider,'amount',charge.amount,'currency',case when charge.provider = 'stars' then 'XTR' else 'RUB' end
      ) from public.leads where telegram_user_id = owner_id;
      if found then update public.threads_agent_charges set purchase_event_at = now() where id = charge.id; end if;
    end if;
    if p_action = 'claim_delivery' and exists (
      select 1 from public.threads_agent_charges c
      where c.bot_scope = p_bot_scope and c.telegram_user_id = owner_id and c.delivered_at is not null
        and c.refunded_at is null and c.refund_requested_at is null
    ) then return null; end if;
    if exists (
      select 1 from public.threads_agent_charges c
      where c.bot_scope = p_bot_scope and c.telegram_user_id = owner_id and c.delivery_claim_until > now()
    ) then return '{"busy":true}'::jsonb; end if;
    update public.threads_agent_charges set delivery_claim = p_claim, delivery_claim_until = now() + interval '1 minute'
    where id = charge.id;
  elsif p_action = 'finish_delivery' then
    if charge.delivery_claim is distinct from p_claim then return null; end if;
    update public.threads_agent_charges set delivery_claim = null, delivery_claim_until = null,
      delivered_at = case when p_success then coalesce(delivered_at, now()) else delivered_at end where id = charge.id;
    if p_success and charge.delivered_at is null then funnel_event := 'threads_agent_delivered'; end if;
  elsif p_action = 'claim_notice' then
    if charge.notified_at is not null then return null; end if;
    if charge.notice_claim_until > now() then return '{"busy":true}'::jsonb; end if;
    update public.threads_agent_charges set notice_claim = p_claim, notice_claim_until = now() + interval '1 minute'
    where id = charge.id;
  elsif p_action = 'finish_notice' then
    if charge.notice_claim is distinct from p_claim then return null; end if;
    update public.threads_agent_charges set notice_claim = null, notice_claim_until = null,
      notified_at = case when p_success then coalesce(notified_at, now()) else notified_at end where id = charge.id;
  elsif p_action = 'claim_refund' then
    if charge.provider is distinct from p_provider or charge.refunded_at is not null or charge.refund_claim_until > now()
      or charge.delivery_claim_until > now() then return null; end if;
    update public.threads_agent_charges set refund_claim = p_claim, refund_claim_until = now() + interval '1 minute',
      refund_requested_at = coalesce(refund_requested_at, now()) where id = charge.id;
  elsif p_action = 'finish_refund' then
    if charge.refund_claim is distinct from p_claim then return null; end if;
    update public.threads_agent_charges set refund_claim = null, refund_claim_until = null,
      refunded_at = case when p_success then coalesce(refunded_at, now()) else refunded_at end where id = charge.id;
  else
    return null;
  end if;

  if funnel_event is not null then
    insert into public.user_events(user_id,event_name,metadata)
    select id,funnel_event,'{}'::jsonb from public.leads where telegram_user_id = owner_id;
  end if;
  return pg_catalog.jsonb_build_object(
    'purchase_id',charge.id,'telegram_user_id',owner_id,'amount',charge.amount,'provider',charge.provider,
    'charge_id',charge.telegram_charge_id,'tribute_purchase_id',charge.tribute_purchase_id,
    'refunded',charge.refunded_at is not null
  );
end;
$$;

revoke all on function public.threads_agent_commerce(text,text,bigint,uuid,integer,text,text,text,uuid,uuid,boolean,text,text,bigint,bigint,bigint,text)
  from public, anon, authenticated;
grant execute on function public.threads_agent_commerce(text,text,bigint,uuid,integer,text,text,text,uuid,uuid,boolean,text,text,bigint,bigint,bigint,text)
  to service_role;

commit;
