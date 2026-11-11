-- Apply after 016. No changes to lead stages, library state or AI-map state.
create table if not exists public.broadcast_jobs (
  id uuid primary key default gen_random_uuid(),
  admin_id bigint not null,
  chat_id bigint not null,
  revision integer not null default 0,
  status text not null default 'input' check (status in ('input','preparing','preview','editing','queued','sending','completed','cancelled')),
  text text not null default '' check (length(text) <= 4000),
  photo_file_id text,
  sent integer not null default 0,
  failed integer not null default 0,
  total integer not null default 0,
  lock_token text,
  lock_until timestamptz,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists broadcast_one_active_admin on public.broadcast_jobs(admin_id)
  where status not in ('completed','cancelled');
create index if not exists broadcast_jobs_queue on public.broadcast_jobs(created_at) where status in ('queued','sending');
create table if not exists public.broadcast_recipients (
  broadcast_id uuid not null references public.broadcast_jobs(id) on delete cascade,
  user_id uuid not null references public.leads(id) on delete cascade,
  chat_id bigint not null,
  status text not null default 'pending' check (status in ('pending','processing','sent','failed')),
  photo_sent boolean not null default false,
  primary key (broadcast_id, user_id),
  unique (broadcast_id, chat_id)
);
create index if not exists broadcast_recipients_pending on public.broadcast_recipients(broadcast_id,user_id) where status = 'pending';
create table if not exists public.telegram_delivery_blocks (
  user_id uuid primary key references public.leads(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.broadcast_jobs enable row level security;
alter table public.broadcast_recipients enable row level security;
alter table public.telegram_delivery_blocks enable row level security;
revoke all on public.broadcast_jobs, public.broadcast_recipients, public.telegram_delivery_blocks from anon, authenticated;
grant all on public.broadcast_jobs, public.broadcast_recipients, public.telegram_delivery_blocks to service_role;

create or replace function public.create_broadcast(p_admin_id bigint, p_chat_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs;
begin
  perform pg_advisory_xact_lock(701701, 1);
  select * into j from broadcast_jobs where admin_id=p_admin_id and status not in ('completed','cancelled') order by created_at desc limit 1;
  if j.id is null then
    insert into broadcast_jobs(admin_id,chat_id) values(p_admin_id,p_chat_id) returning * into j;
  end if;
  return to_jsonb(j);
end $$;

create or replace function public.patch_broadcast(p_id uuid, p_revision integer, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs;
begin
  if p_patch->>'status' not in ('input','preparing','preview','editing','cancelled') then return null; end if;
  update broadcast_jobs set status=p_patch->>'status',
    text=case when p_patch ? 'text' then p_patch->>'text' else text end,
    photo_file_id=case when p_patch ? 'photo_file_id' then p_patch->>'photo_file_id' else photo_file_id end,
    revision=revision+1,updated_at=now()
  where id=p_id and revision=p_revision and status in ('input','preparing','preview','editing') returning * into j;
  if j.id is null then return null; end if;
  return to_jsonb(j);
end $$;

create or replace function public.enqueue_broadcast(p_id uuid, p_revision integer, p_excluded_ids bigint[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs;
begin
  select * into j from broadcast_jobs where id=p_id and revision=p_revision and status='preview' and text<>'' for update;
  if j.id is null then return null; end if;
  insert into broadcast_recipients(broadcast_id,user_id,chat_id)
    select distinct on (l.telegram_chat_id) p_id,l.id,l.telegram_chat_id from leads l
    where not(l.telegram_user_id=any(p_excluded_ids)) and l.telegram_user_id<>j.admin_id and l.telegram_chat_id>0
      and lower(l.status) not in ('blocked','inactive','deleted','deactivated')
      and not exists(select 1 from telegram_delivery_blocks b where b.user_id=l.id)
    order by l.telegram_chat_id,l.id;
  update broadcast_jobs set status='queued',revision=revision+1,updated_at=now(),
    total=(select count(*) from broadcast_recipients where broadcast_id=p_id)
    where id=p_id returning * into j;
  -- Admin may never have entered the user flow. Do not create a synthetic lead for analytics.
  insert into user_events(user_id,event_name,metadata)
    select id,'broadcast_created',jsonb_build_object('broadcast_id',j.id,'sent',0,'failed',0,'total',j.total)
    from leads where telegram_user_id=j.admin_id;
  return to_jsonb(j);
end $$;

create or replace function public.claim_broadcast_batch(p_token text, p_now timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs; batch jsonb;
begin
  -- Short transaction lock serializes worker acquisition across every job.
  perform pg_advisory_xact_lock(701701, 2);
  delete from broadcast_jobs where status in ('completed','cancelled') and updated_at<p_now-interval '30 days';
  if exists(select 1 from broadcast_jobs where status in ('queued','sending') and (lock_until>p_now or next_attempt_at>p_now)) then return null; end if;
  select * into j from broadcast_jobs where status in ('queued','sending') order by created_at,id limit 1 for update;
  if j.id is null then return null; end if;
  -- An expired worker might have delivered: fail closed instead of duplicating the post.
  update broadcast_recipients set status='failed' where broadcast_id=j.id and status='processing';
  update broadcast_recipients r set status='failed' where r.broadcast_id=j.id and r.status='pending' and (
    not exists(select 1 from leads l where l.id=r.user_id and lower(l.status) not in ('blocked','inactive','deleted','deactivated'))
    or exists(select 1 from telegram_delivery_blocks b where b.user_id=r.user_id));
  -- The job lease reserves the batch. Only a recipient actually attempted by the
  -- worker becomes processing; a crash must not discard the untouched batch.
  select coalesce(jsonb_agg(to_jsonb(picked)),'[]'::jsonb) into batch from (
    select * from broadcast_recipients where broadcast_id=j.id and status='pending' order by user_id limit 50
  ) picked;
  update broadcast_jobs set status='sending',lock_token=p_token,lock_until=p_now+interval '120 seconds' where id=j.id returning * into j;
  return jsonb_build_object('job',to_jsonb(j),'recipients',batch);
end $$;

create or replace function public.settle_broadcast_batch(p_id uuid,p_token text,p_receipts jsonb,p_release boolean,p_retry_at timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs; receipt jsonb; changed uuid;
begin
  select * into j from broadcast_jobs where id=p_id and lock_token=p_token and status='sending' and lock_until>now() for update;
  if j.id is null then return null; end if;
  for receipt in select * from jsonb_array_elements(p_receipts) loop
    changed := null;
    update broadcast_recipients set status=receipt->>'status',photo_sent=coalesce((receipt->>'photo_sent')::boolean,photo_sent)
      where broadcast_id=p_id and user_id=(receipt->>'user_id')::uuid
        and (status='processing' or (status='pending' and receipt->>'status'='processing')) returning user_id into changed;
    if changed is not null and receipt->>'blocked'='true' then
      insert into telegram_delivery_blocks(user_id) values(changed) on conflict do nothing;
    end if;
  end loop;
  if p_release then
    update broadcast_recipients set status='pending' where broadcast_id=p_id and status='processing';
    j.lock_token := null; j.lock_until := null; j.next_attempt_at := p_retry_at;
    if not exists(select 1 from broadcast_recipients where broadcast_id=p_id and status='pending') then j.status := 'completed'; end if;
  end if;
  select count(*) filter(where status='sent'),count(*) filter(where status='failed') into j.sent,j.failed
    from broadcast_recipients where broadcast_id=p_id;
  -- A lead deleted after the snapshot has no row, but still counts as undelivered.
  j.failed := j.failed + j.total - (select count(*) from broadcast_recipients where broadcast_id=p_id);
  update broadcast_jobs set sent=j.sent,failed=j.failed,status=j.status,lock_token=j.lock_token,lock_until=j.lock_until,
    next_attempt_at=j.next_attempt_at,updated_at=now() where id=p_id returning * into j;
  if j.status='completed' then
    insert into user_events(user_id,event_name,metadata)
      select id,'broadcast_sent',jsonb_build_object('broadcast_id',j.id,'sent',j.sent,'failed',j.failed,'total',j.total)
      from leads where telegram_user_id=j.admin_id;
  end if;
  return to_jsonb(j);
end $$;

revoke all on function public.create_broadcast(bigint,bigint), public.patch_broadcast(uuid,integer,jsonb),
  public.enqueue_broadcast(uuid,integer,bigint[]), public.claim_broadcast_batch(text,timestamptz),
  public.settle_broadcast_batch(uuid,text,jsonb,boolean,timestamptz) from public, anon, authenticated;
grant execute on function public.create_broadcast(bigint,bigint), public.patch_broadcast(uuid,integer,jsonb),
  public.enqueue_broadcast(uuid,integer,bigint[]), public.claim_broadcast_batch(text,timestamptz),
  public.settle_broadcast_batch(uuid,text,jsonb,boolean,timestamptz) to service_role;
