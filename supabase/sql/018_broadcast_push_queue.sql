-- Push delivery upgrade. Apply after 017 before deploying the Queues consumer.
-- Preserve all recipient receipts and draft content from the cron-based version.
alter table public.broadcast_jobs add column if not exists draft_status text;
alter table public.broadcast_jobs add column if not exists cursor integer not null default 0;
alter table public.broadcast_jobs add column if not exists started_at timestamptz;
alter table public.broadcast_jobs add column if not exists finished_at timestamptz;
alter table public.broadcast_jobs add column if not exists last_error text;
alter table public.broadcast_jobs add column if not exists notified_at timestamptz;
alter table public.broadcast_jobs drop constraint if exists broadcast_jobs_status_check;
update public.broadcast_jobs set
  draft_status=case when status in ('input','preparing','preview','editing') then status else draft_status end,
  started_at=case when status in ('sending','completed') then coalesce(started_at,updated_at) else started_at end,
  finished_at=case when status in ('completed','cancelled') then coalesce(finished_at,updated_at) else finished_at end,
  cursor=sent+failed,
  status=case when status in ('input','preparing','preview','editing','queued') then 'pending' when status='sending' then 'processing' else status end;
alter table public.broadcast_jobs alter column status set default 'pending';
alter table public.broadcast_jobs alter column draft_status set default 'input';
alter table public.broadcast_jobs add constraint broadcast_jobs_status_check check (status in ('pending','processing','completed','failed','cancelled'));
alter table public.broadcast_jobs drop constraint if exists broadcast_jobs_draft_status_check;
alter table public.broadcast_jobs add constraint broadcast_jobs_draft_status_check check (draft_status in ('input','preparing','preview','editing'));
drop index if exists public.broadcast_jobs_queue;
create index broadcast_jobs_queue on public.broadcast_jobs(created_at) where draft_status is null and status in ('pending','processing');
-- Remove the old signature before adding the optional job selector.
drop function if exists public.claim_broadcast_batch(text,timestamptz);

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
  update broadcast_jobs set status=case when p_patch->>'status'='cancelled' then 'cancelled' else 'pending' end,
    draft_status=case when p_patch->>'status'='cancelled' then null else p_patch->>'status' end,
    finished_at=case when p_patch->>'status'='cancelled' then now() else null end,
    text=case when p_patch ? 'text' then p_patch->>'text' else text end,
    photo_file_id=case when p_patch ? 'photo_file_id' then p_patch->>'photo_file_id' else photo_file_id end,
    revision=revision+1,updated_at=now()
  where id=p_id and revision=p_revision and (draft_status is not null or (status='failed' and p_patch->>'status'='cancelled')) returning * into j;
  if j.id is null then return null; end if;
  return to_jsonb(j);
end $$;

create or replace function public.enqueue_broadcast(p_id uuid, p_revision integer, p_excluded_ids bigint[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs;
begin
  select * into j from broadcast_jobs where id=p_id and revision=p_revision and draft_status='preview' and text<>'' for update;
  if j.id is null then return null; end if;
  insert into broadcast_recipients(broadcast_id,user_id,chat_id)
    select distinct on (l.telegram_chat_id) p_id,l.id,l.telegram_chat_id from leads l
    where not(l.telegram_user_id=any(p_excluded_ids)) and l.telegram_user_id<>j.admin_id and l.telegram_chat_id>0
      and lower(l.status) not in ('blocked','inactive','deleted','deactivated')
      and not exists(select 1 from telegram_delivery_blocks b where b.user_id=l.id)
    order by l.telegram_chat_id,l.id;
  update broadcast_jobs set status='pending',draft_status=null,revision=revision+1,updated_at=now(),
    total=(select count(*) from broadcast_recipients where broadcast_id=p_id)
    where id=p_id returning * into j;
  -- Admin may never have entered the user flow. Do not create a synthetic lead for analytics.
  insert into user_events(user_id,event_name,metadata)
    select id,'broadcast_created',jsonb_build_object('broadcast_id',j.id,'sent',0,'failed',0,'total',j.total)
    from leads where telegram_user_id=j.admin_id;
  return to_jsonb(j);
end $$;

create or replace function public.claim_broadcast_batch(p_token text, p_now timestamptz, p_job_id uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs; batch jsonb;
begin
  -- Short transaction lock serializes worker acquisition across every job.
  perform pg_advisory_xact_lock(701701, 2);
  delete from broadcast_jobs where status in ('completed','cancelled') and updated_at<p_now-interval '30 days';
  if exists(select 1 from broadcast_jobs where draft_status is null and status in ('pending','processing') and (lock_until>p_now or next_attempt_at>p_now)) then return null; end if;
  select * into j from broadcast_jobs where draft_status is null and status in ('pending','processing') and (p_job_id is null or id=p_job_id) order by created_at,id limit 1 for update;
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
  update broadcast_jobs set status='processing',started_at=coalesce(started_at,p_now),lock_token=p_token,lock_until=p_now+interval '120 seconds' where id=j.id returning * into j;
  return jsonb_build_object('job',to_jsonb(j),'recipients',batch);
end $$;

create or replace function public.settle_broadcast_batch(p_id uuid,p_token text,p_receipts jsonb,p_release boolean,p_retry_at timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs; receipt jsonb; changed uuid;
begin
  select * into j from broadcast_jobs where id=p_id and lock_token=p_token and status='processing' and lock_until>now() for update;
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
    next_attempt_at=j.next_attempt_at,cursor=j.sent+j.failed,
    revision=revision+case when p_release then 1 else 0 end,
    finished_at=case when j.status='completed' then now() else null end,updated_at=now() where id=p_id returning * into j;
  if j.status='completed' then
    insert into user_events(user_id,event_name,metadata)
      select id,'broadcast_sent',jsonb_build_object('broadcast_id',j.id,'sent',j.sent,'failed',j.failed,'total',j.total)
      from leads where telegram_user_id=j.admin_id;
  end if;
  return to_jsonb(j);
end $$;

revoke all on function public.create_broadcast(bigint,bigint), public.patch_broadcast(uuid,integer,jsonb),
  public.enqueue_broadcast(uuid,integer,bigint[]), public.claim_broadcast_batch(text,timestamptz,uuid),
  public.settle_broadcast_batch(uuid,text,jsonb,boolean,timestamptz) from public, anon, authenticated;
grant execute on function public.create_broadcast(bigint,bigint), public.patch_broadcast(uuid,integer,jsonb),
  public.enqueue_broadcast(uuid,integer,bigint[]), public.claim_broadcast_batch(text,timestamptz,uuid),
  public.settle_broadcast_batch(uuid,text,jsonb,boolean,timestamptz) to service_role;

create or replace function public.fail_broadcast(p_id uuid,p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs;
begin
  update broadcast_jobs set status='failed',last_error=left(p_reason,200),finished_at=now(),lock_token=null,lock_until=null,updated_at=now()
    where id=p_id and draft_status is null and status in ('pending','processing') and (lock_until is null or lock_until<=now()) returning * into j;
  if j.id is null then return null; end if;
  return to_jsonb(j);
end $$;
create or replace function public.resume_broadcast(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare j public.broadcast_jobs;
begin
  update broadcast_jobs set status='pending',last_error=null,finished_at=null,next_attempt_at=now(),revision=revision+1,updated_at=now()
    where id=p_id and status='failed' returning * into j;
  if j.id is null then return null; end if;
  return to_jsonb(j);
end $$;
revoke all on function public.fail_broadcast(uuid,text),public.resume_broadcast(uuid) from public,anon,authenticated;
grant execute on function public.fail_broadcast(uuid,text),public.resume_broadcast(uuid) to service_role;

create or replace function public.mark_broadcast_notified(p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update broadcast_jobs set notified_at=coalesce(notified_at,now()) where id=p_id and status='completed';
  return found;
end $$;
revoke all on function public.mark_broadcast_notified(uuid) from public,anon,authenticated;
grant execute on function public.mark_broadcast_notified(uuid) to service_role;
