begin;

alter table public.traffic_credentials drop constraint traffic_credentials_scope_check,
 add constraint traffic_credentials_scope_check check (scope in (
  'ingest','read','operate','engagement_secretary','engagement_sales','engagement_owner','engagement_tracker','engagement_dot_receipt'
 ));

-- Separate durable ownership from legacy preparation, and retain 022/023 snapshot column shapes.
create table public.engagement_dialogues (
 telegram_id bigint primary key references public.engagement_cases(telegram_id),
 dot_actor text,
 assigned_secretary boolean not null default false,
 ownership_epoch integer not null default 0 check (ownership_epoch >= 0),
 receipt_actor text,
 receipt_command uuid,
 check ((receipt_actor is null) = (receipt_command is null)),
 check (not assigned_secretary or dot_actor is null),
 check (ownership_epoch > 0 or assigned_secretary or dot_actor is not null or receipt_command is not null)
);
alter table public.engagement_dialogues enable row level security;
revoke all on public.engagement_dialogues from public,anon,authenticated,service_role;

create index engagement_account_activity_idx on public.engagement_journal
 (telegram_id,(request->>'connectionFingerprint'),(request->>'providerMessageId'))
 where request->>'action' in ('account_activity','dot_receipt') and result->>'status' = 'applied';

-- The old transfer was explicit. Preserve its still-current assignment, including snapshot imports.
-- The old inbound handler cleared sales_actor, so previously lost ownership cannot be recovered.
create function public.engagement_dot_actor(p_case public.engagement_cases) returns text
language sql stable set search_path = '' as $$
 select coalesce(
  (select d.dot_actor from public.engagement_dialogues d where d.telegram_id = p_case.telegram_id),
  case when p_case.sales_actor is not null and (
   select j.request->>'action' from public.engagement_journal j
   where j.telegram_id = p_case.telegram_id and j.result->>'status' = 'applied'
     and (j.request->>'action' = 'claim' or
       (j.request->>'action' = 'transfer' and j.request->>'salesActor' = p_case.sales_actor))
   order by (j.result->>'revision')::integer desc limit 1
  ) = 'transfer' then p_case.sales_actor end
 )
$$;

create or replace function public.engagement_authorize(p_digest text) returns public.traffic_credentials
language plpgsql set search_path = '' as $$
declare credential public.traffic_credentials;
begin
 if p_digest is null or p_digest collate "C" !~ '^[0-9a-f]{64}$' then
  raise exception 'unauthorized' using errcode = '28000';
 end if;
 select * into credential from public.traffic_credentials
 where token_digest = decode(p_digest,'hex') and revoked_at is null for share;
 if not found then raise exception 'unauthorized' using errcode = '28000'; end if;
 if credential.scope not in ('engagement_secretary','engagement_sales','engagement_owner','engagement_tracker','engagement_dot_receipt') then
  raise exception 'forbidden' using errcode = '42501';
 end if;
 return credential;
end $$;

create or replace function public.engagement_gate(p_case public.engagement_cases,p_candidate uuid,p_as_of timestamptz)
returns text language sql stable set search_path = '' as $$
 select case
  when p_case.opt_out_at is not null then 'opted_out'
  when public.engagement_traffic_hold(p_candidate) then 'traffic_hold'
  when p_case.owner_actor is not null or exists (
   select from public.engagement_followups f where f.telegram_id = p_case.telegram_id and f.reflected_owner_hold
  ) then 'owner_hold'
  when exists (select from public.engagement_replies r where r.telegram_id = p_case.telegram_id
   and (r.outcome is null or r.outcome = 'unknown')) then 'reply_pending'
  when exists (select from public.engagement_dialogues d where d.telegram_id = p_case.telegram_id
   and d.receipt_command is not null) then 'contact_pending'
  when public.engagement_dot_actor(p_case) is not null then 'dot_owned'
  when p_case.last_inbound_at is null then 'awaiting_inbound'
  when p_case.waiting_since is null then 'open'
  when p_case.permission_at is null then 'needs_permission'
  when public.engagement_offer(p_case.offer_id) is null then 'offer_unavailable'
  when public.engagement_ready_at(p_case) > p_as_of then 'waiting'
  when p_case.next_action is not null then 'proposed'
  when p_case.sales_actor is not null then 'claimed'
  else 'ready'
 end
$$;

create or replace function public.engagement_read(p_digest text,p_view text,p_telegram_id text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 credential public.traffic_credentials;
 subject bigint;
 snapshot public.engagement_cases;
 candidate uuid;
 gate text;
 catalogue jsonb;
 current_time_at timestamptz := statement_timestamp();
begin
 -- The scope is read from the registry. The caller cannot select a role.
 credential := public.engagement_authorize(p_digest);
 if p_view = 'digest' and credential.scope = 'engagement_tracker' and p_telegram_id is null then
  return (
   select jsonb_build_object(
    'outboundEnabled',false,'total',count(*),'waiting',count(*) filter (where status = 'waiting'),
    'needsPermission',count(*) filter (where status = 'needs_permission'),
    'ready',count(*) filter (where status = 'ready'),'claimed',count(*) filter (where status = 'claimed'),
    'proposed',count(*) filter (where status = 'proposed'),
    'ownerHold',count(*) filter (where status = 'owner_hold'),
    'trafficHold',count(*) filter (where status = 'traffic_hold'),
    'optedOut',count(*) filter (where status = 'opted_out'),
    'open',count(*) filter (where status = 'open'),
    'replyPending',count(*) filter (where status = 'reply_pending'),
    'contactPending',count(*) filter (where status = 'contact_pending'),
    'dotOwned',count(*) filter (where status = 'dot_owned'),
    'offerUnavailable',count(*) filter (where status = 'offer_unavailable')
   )
   from (select public.engagement_gate(s,public.engagement_candidate(s.telegram_id),current_time_at) as status
    from public.engagement_cases s) stages
  );
 elsif p_view = 'catalogue' and p_telegram_id is null
   and credential.scope in ('engagement_secretary','engagement_sales','engagement_owner') then
  catalogue := public.engagement_catalogue();
  return catalogue || jsonb_build_object('catalogueVersion',public.engagement_catalogue_version(catalogue));
 elsif p_view = 'queue' and p_telegram_id is null
   and credential.scope in ('engagement_sales','engagement_owner') then
  return (
   select jsonb_build_object('outboundEnabled',false,'cases',coalesce(
    jsonb_agg(to_jsonb(q) order by q."readyAt",q."telegramId"),'[]'::jsonb))
   from (
    select s.telegram_id::text as "telegramId",s.revision,s.direction,s.offer_id as "offerId",
     public.engagement_ready_at(s) as "readyAt"
    from public.engagement_cases s
    where s.waiting_since is not null and public.engagement_ready_at(s) <= current_time_at
     and s.opt_out_at is null and s.owner_actor is null and s.sales_actor is null
     and public.engagement_gate(s,public.engagement_candidate(s.telegram_id),current_time_at) = 'ready'
    order by "readyAt",s.telegram_id limit 25
   ) q
  );
 elsif p_view = 'assigned' and p_telegram_id is null and credential.scope = 'engagement_sales' then
  return (
   select jsonb_build_object('outboundEnabled',false,'cases',coalesce(
    jsonb_agg(to_jsonb(q) order by q."readyAt",q."telegramId"),'[]'::jsonb))
   from (
    select s.telegram_id::text as "telegramId",s.revision,s.direction,s.offer_id as "offerId",
     public.engagement_ready_at(s) as "readyAt",
     public.engagement_gate(s,public.engagement_candidate(s.telegram_id),current_time_at) as status
    from public.engagement_cases s where s.sales_actor = credential.actor or public.engagement_dot_actor(s) = credential.actor
    order by "readyAt",s.telegram_id limit 25
   ) q
  );
 elsif p_view = 'case' and credential.scope in ('engagement_secretary','engagement_sales','engagement_owner') then
  subject := public.engagement_telegram_id(p_telegram_id);
  select * into snapshot from public.engagement_cases s where s.telegram_id = subject
   and (credential.scope <> 'engagement_sales' or s.sales_actor = credential.actor or public.engagement_dot_actor(s) = credential.actor);
  if not found then return null; end if;
  candidate := public.engagement_candidate(subject);
  gate := public.engagement_gate(snapshot,candidate,current_time_at);
  return jsonb_build_object(
   'telegramId',subject::text,'revision',snapshot.revision,'direction',snapshot.direction,
   'outboundEnabled',false,'status',gate,'lastInboundAt',snapshot.last_inbound_at,
   'lastInboundMessageId',snapshot.last_inbound_message_id::text,
   'permissionAt',snapshot.permission_at,'waitingSince',snapshot.waiting_since,'optOutAt',snapshot.opt_out_at,
   'ownerActor',snapshot.owner_actor,'salesActor',snapshot.sales_actor,
   'dialogueOwner',case when snapshot.owner_actor is not null then 'owner'
    when public.engagement_dot_actor(snapshot) is not null then 'dot'
    when snapshot.last_inbound_at is not null or exists (select from public.engagement_dialogues d
      where d.telegram_id = subject and d.assigned_secretary) then 'secretary' else 'unknown' end,
   'dialogueSalesActor',public.engagement_dot_actor(snapshot),
   'ownershipEpoch',coalesce((select d.ownership_epoch from public.engagement_dialogues d where d.telegram_id = subject),0),
   'secretaryAllowed',snapshot.last_inbound_at is not null
    and gate not in ('opted_out','traffic_hold','owner_hold','reply_pending','contact_pending','dot_owned'),
   'ownerReflected',coalesce((select f.reflected_owner_hold from public.engagement_followups f where f.telegram_id = subject),false),
   'readyAt',public.engagement_ready_at(snapshot),
   'followupReason',case when snapshot.waiting_since is not null then coalesce((
    select f.reason from public.engagement_followups f where f.telegram_id = subject),'legacy') end,
   'replyState',(select jsonb_build_object('reservationId',r.reservation_id,'messageId',r.message_id::text,
     'status',coalesce(r.outcome,'reserved'))
    from public.engagement_replies r where r.telegram_id = subject and (r.outcome is null or r.outcome = 'unknown')),
   'nextAction',case when gate in ('proposed','dot_owned') then snapshot.next_action end,
   'offerId',snapshot.offer_id,'offer',public.engagement_offer(snapshot.offer_id),
   'trafficCandidateId',candidate,
   'leadId',(select l.id from public.leads l where l.telegram_user_id = subject),
   'history',(
    select coalesce(jsonb_agg(to_jsonb(h) order by h."occurredAt",h."recordedAt",h."commandId"),'[]'::jsonb)
    from (
     select j.command_id as "commandId",j.actor,j.scope as role,j.request->>'action' as action,
      j.occurred_at as "occurredAt",j.recorded_at as "recordedAt",j.result->>'status' as outcome,
      j.result->'revision' as revision,j.result->>'accountActivity' as "accountActivity",
      j.request - array['telegramId','action','commandId','expectedRevision','occurredAt','nextAction'] as fact
     from public.engagement_journal j where j.telegram_id = subject and j.result->>'status' in ('applied','out_of_order','reserved','already_settled')
     order by j.occurred_at desc,j.recorded_at desc,j.command_id limit 50
    ) h
   )
  );
 end if;
 raise exception 'forbidden' using errcode = '42501';
end $$;

create or replace function public.engagement_operate(p_digest text,p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
<<operation>>
declare
 credential public.traffic_credentials;
 action text := p->>'action';
 fields text[] := array['action','telegramId','commandId'];
 subject bigint;
 id uuid;
 expected integer;
 happened timestamptz;
 message_id bigint;
 recorded timestamptz;
 snapshot public.engagement_cases;
 receipt public.engagement_journal;
 candidate uuid;
 gate text;
 offer uuid;
 outcome text;
 result jsonb;
 lifecycle public.engagement_followups;
 dialogue public.engagement_dialogues;
 ownership_before jsonb;
 expected_ownership_epoch integer;
 account_activity text;
 connection_fingerprint text;
 receipt_revision integer;
 dot_actor text;
 reply public.engagement_replies;
 settlement text;
 reservation_id uuid;
 provider_message_id bigint;
 schedule_time timestamptz;
 schedule_reason text;
 evidence_removed boolean := false;
begin
 credential := public.engagement_authorize(p_digest);
 if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p->'action') is distinct from 'string'
  or action not in ('inbound','qualify','permission','wait','claim','propose','takeover','release','transfer','opt_out',
    'schedule_followup','owner_hold','reserve_reply','settle_reply','invalidate_evidence','account_activity','dot_receipt','handoff') then
  raise exception 'invalid_command' using errcode = '22023';
 end if;
 if not (
  (credential.scope = 'engagement_secretary' and action in (
   'inbound','qualify','permission','wait','opt_out','schedule_followup','owner_hold','reserve_reply','settle_reply','invalidate_evidence','account_activity'
  ))
  or (credential.scope = 'engagement_sales' and action in ('claim','propose'))
  or (credential.scope = 'engagement_owner' and action in ('takeover','release','transfer','opt_out','schedule_followup','settle_reply','handoff'))
  or (credential.scope = 'engagement_dot_receipt' and action = 'dot_receipt')
 ) then
  raise exception 'forbidden' using errcode = '42501';
 end if;

 if action not in ('inbound','opt_out','owner_hold','settle_reply','invalidate_evidence','account_activity') then
  fields := fields || array['expectedRevision'];
  if jsonb_typeof(p->'expectedRevision') is distinct from 'number'
   or ((p->>'expectedRevision') !~ '^[1-9][0-9]{0,9}$' and not (action = 'dot_receipt' and p->>'expectedRevision' = '0'))
   or (p->>'expectedRevision')::numeric > 2147483647 then
   raise exception 'invalid_revision' using errcode = '22023';
  end if;
  expected := (p->>'expectedRevision')::integer;
 end if;
 if action = 'invalidate_evidence' or (action in ('inbound','qualify','permission') and p ? 'messageId') then
  fields := fields || array['messageId'];
  if jsonb_typeof(p->'messageId') is distinct from 'string' then
   raise exception 'invalid_message_id' using errcode = '22023';
  end if;
  message_id := public.engagement_telegram_id(p->>'messageId');
 end if;
 if action = 'inbound' then
  fields := fields || array['occurredAt'];
  if jsonb_typeof(p->'occurredAt') is distinct from 'string'
   or (p->>'occurredAt') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$' then
   raise exception 'invalid_occurred_at' using errcode = '22023';
  end if;
  happened := (p->>'occurredAt')::timestamptz;
  if happened > clock_timestamp() + interval '1 minute' then
   raise exception 'invalid_occurred_at' using errcode = '22023';
  end if;
 elsif action = 'qualify' then
  fields := fields || array['direction','offerId'];
  if jsonb_typeof(p->'direction') is distinct from 'string' or p->>'direction' not in ('education','consulting','both')
   or jsonb_typeof(p->'offerId') is distinct from 'string'
   or (p->>'offerId') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
   raise exception 'invalid_qualification' using errcode = '22023';
  end if;
  offer := (p->>'offerId')::uuid;
 elsif action = 'schedule_followup' then
  fields := fields || array['reason'];
  schedule_reason := p->>'reason';
  if jsonb_typeof(p->'reason') is distinct from 'string'
   or schedule_reason not in ('agreed','education','consulting','development') then
   raise exception 'invalid_followup_reason' using errcode = '22023';
  end if;
  if schedule_reason = 'agreed' then
   fields := fields || array['notBefore'];
   if jsonb_typeof(p->'notBefore') is distinct from 'string'
    or (p->>'notBefore') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$' then
    raise exception 'invalid_not_before' using errcode = '22023';
   end if;
   schedule_time := (p->>'notBefore')::timestamptz;
  end if;
 elsif action = 'reserve_reply' then
  fields := fields || array['messageId','catalogueVersion'];
  if p ? 'ownershipEpoch' then
   fields := fields || array['ownershipEpoch'];
   if jsonb_typeof(p->'ownershipEpoch') is distinct from 'number' or (p->>'ownershipEpoch') !~ '^(0|[1-9][0-9]{0,9})$'
    or (p->>'ownershipEpoch')::numeric > 2147483647 then
    raise exception 'invalid_ownership_epoch' using errcode = '22023';
   end if;
   expected_ownership_epoch := (p->>'ownershipEpoch')::integer;
  end if;
  if jsonb_typeof(p->'messageId') is distinct from 'string'
   or jsonb_typeof(p->'catalogueVersion') is distinct from 'string'
   or (p->>'catalogueVersion') collate "C" !~ '^[0-9a-f]{64}$' then
   raise exception 'invalid_reservation' using errcode = '22023';
  end if;
  message_id := public.engagement_telegram_id(p->>'messageId');
 elsif action = 'settle_reply' then
  fields := fields || array['reservationId','outcome'];
  settlement := p->>'outcome';
  if jsonb_typeof(p->'reservationId') is distinct from 'string'
   or (p->>'reservationId') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
   or jsonb_typeof(p->'outcome') is distinct from 'string' or settlement not in ('sent','not_sent','unknown') then
   raise exception 'invalid_settlement' using errcode = '22023';
  end if;
  reservation_id := (p->>'reservationId')::uuid;
  if settlement = 'sent' then
   fields := fields || array['providerMessageId'];
   if jsonb_typeof(p->'providerMessageId') is distinct from 'string' then
    raise exception 'invalid_provider_message_id' using errcode = '22023';
   end if;
   provider_message_id := public.engagement_telegram_id(p->>'providerMessageId');
  end if;
 elsif action = 'propose' then
  fields := fields || array['nextAction'];
  if jsonb_typeof(p->'nextAction') is distinct from 'string'
   or p->>'nextAction' not in ('share_learning','schedule_consultation','send_offer') then
   raise exception 'invalid_next_action' using errcode = '22023';
  end if;
 elsif action in ('dot_receipt','account_activity') then
  fields := fields || array['connectionFingerprint','providerMessageId'];
  if jsonb_typeof(p->'connectionFingerprint') is distinct from 'string'
   or (p->>'connectionFingerprint') collate "C" !~ '^[0-9a-f]{64}$'
   or jsonb_typeof(p->'providerMessageId') is distinct from 'string' then
   raise exception 'invalid_account_activity' using errcode = '22023';
  end if;
  connection_fingerprint := p->>'connectionFingerprint';
  provider_message_id := public.engagement_telegram_id(p->>'providerMessageId');
 elsif action in ('transfer','handoff') then
  if action = 'handoff' then
   fields := fields || array['to'];
   if jsonb_typeof(p->'to') is distinct from 'string' or p->>'to' not in ('secretary','dot') then
    raise exception 'invalid_handoff' using errcode = '22023';
   end if;
  end if;
  if action = 'transfer' or p->>'to' = 'dot' then
   fields := fields || array['salesActor'];
   if jsonb_typeof(p->'salesActor') is distinct from 'string'
    or (p->>'salesActor') collate "C" !~ '^[a-z0-9][a-z0-9._-]{0,63}$' then
    raise exception 'invalid_sales_actor' using errcode = '22023';
   end if;
  end if;
 end if;
 if p - fields <> '{}'::jsonb or not (p ?& fields)
  or jsonb_typeof(p->'telegramId') is distinct from 'string'
  or jsonb_typeof(p->'commandId') is distinct from 'string'
  or (p->>'commandId') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
  raise exception 'invalid_command' using errcode = '22023';
 end if;
 subject := public.engagement_telegram_id(p->>'telegramId');
 id := (p->>'commandId')::uuid;

 perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('engagement-command',credential.scope,credential.actor,id)::text,0));
 select * into receipt from public.engagement_journal j
 where j.scope = credential.scope and j.actor = credential.actor and j.command_id = id;
 if found then
  if receipt.request = p then
   if receipt.result->>'status' = 'reserved' then
    return jsonb_build_object('status','reservation_replayed','revision',receipt.result->'revision');
   end if;
   return receipt.result;
  end if;
  return jsonb_build_object('status','command_conflict');
 end if;

 if action in ('inbound','opt_out','owner_hold','account_activity') or (action = 'dot_receipt' and expected = 0) then
  insert into public.engagement_cases(telegram_id) values (subject) on conflict do nothing;
 end if;
 select * into snapshot from public.engagement_cases s where s.telegram_id = subject for update;
 recorded := clock_timestamp();
 select * into lifecycle from public.engagement_followups f where f.telegram_id = subject;
 select * into dialogue from public.engagement_dialogues d where d.telegram_id = subject;
 dot_actor := public.engagement_dot_actor(snapshot);
 dialogue.dot_actor := dot_actor;
 ownership_before := jsonb_build_array(snapshot.owner_actor,dot_actor,coalesce(dialogue.assigned_secretary,false),
  coalesce(lifecycle.reflected_owner_hold,false),dialogue.receipt_command,snapshot.opt_out_at);

 if snapshot.telegram_id is null then
  outcome := 'not_found';
 elsif credential.scope = 'engagement_sales'
  and (snapshot.owner_actor is not null or coalesce(lifecycle.reflected_owner_hold,false)
       or (dot_actor is not null and dot_actor <> credential.actor)
       or (dot_actor is null and ((snapshot.sales_actor is not null and snapshot.sales_actor <> credential.actor)
        or (snapshot.sales_actor is null and (action = 'propose' or snapshot.opt_out_at is not null
         or snapshot.permission_at is null or snapshot.waiting_since is null or public.engagement_ready_at(snapshot) > recorded))))) then
  outcome := 'not_found';
 elsif action <> 'claim' and expected is not null and expected <> snapshot.revision then
  outcome := 'stale_revision';
 elsif action = 'inbound' then
  if happened < snapshot.last_inbound_at or (happened = snapshot.last_inbound_at
      and coalesce(message_id,0) <= coalesce(snapshot.last_inbound_message_id,0)) then
   outcome := 'out_of_order';
  else
   snapshot.last_inbound_at := happened;
   snapshot.last_inbound_message_id := message_id;
   snapshot.waiting_since := null;
   lifecycle.reason := null;
   lifecycle.not_before := null;
   snapshot.sales_actor := null;
   snapshot.next_action := null;
   outcome := 'applied';
  end if;
 elsif action = 'opt_out' then
  if snapshot.opt_out_at is not null then
   outcome := 'already_opted_out';
  else
   -- Match the Stage 3 observation lock before taking the linked candidate row lock.
   perform pg_advisory_xact_lock(hashtextextended('traffic-observations-v1',0));
   candidate := public.engagement_candidate(subject);
   update public.traffic_candidates set stopped = true where traffic_candidates.id = candidate and not stopped;
   dialogue.receipt_actor := null;
   dialogue.receipt_command := null;
   snapshot.opt_out_at := recorded;
   snapshot.permission_at := null;
   snapshot.waiting_since := null;
   lifecycle.reason := null;
   lifecycle.not_before := null;
   snapshot.sales_actor := null;
   snapshot.next_action := null;
   outcome := 'applied';
  end if;
 elsif action = 'invalidate_evidence' then
  -- Earlier receipts remain intact, and a newer confirmation has its own source message.
  if (select j.request->>'messageId' from public.engagement_journal j
      where j.telegram_id = subject and j.result->>'status' = 'applied' and j.request->>'action' = 'qualify'
      order by (j.result->>'revision')::integer desc limit 1) = p->>'messageId' then
   snapshot.direction := null;
   snapshot.offer_id := null;
   evidence_removed := true;
  end if;
  if (select j.request->>'messageId' from public.engagement_journal j
      where j.telegram_id = subject and j.result->>'status' = 'applied' and j.request->>'action' = 'permission'
      order by (j.result->>'revision')::integer desc limit 1) = p->>'messageId' then
   snapshot.permission_at := null;
   evidence_removed := true;
  end if;
  if evidence_removed then
   if dialogue.receipt_command is not null then
    dialogue.receipt_actor := null;
    dialogue.receipt_command := null;
    lifecycle.reflected_owner_hold := snapshot.owner_actor is null;
   end if;
   snapshot.waiting_since := null;
   lifecycle.reason := null;
   lifecycle.not_before := null;
   snapshot.sales_actor := null;
   snapshot.next_action := null;
  end if;
  outcome := 'applied';
 elsif action in ('owner_hold','account_activity') then
  if action = 'account_activity' and exists (
   select from public.engagement_journal j where j.telegram_id = subject
    and j.request->>'action' = 'account_activity' and j.result->>'status' = 'applied'
    and j.request->>'connectionFingerprint' = connection_fingerprint and j.request->>'providerMessageId' = p->>'providerMessageId'
  ) then
   outcome := 'already_recorded';
  else
   if action = 'account_activity' then
    -- Exact provider evidence is supplied by a separately provisioned receipt connector.
    -- Matching a late receipt, a different scope, or the same sender's text is insufficient.
    perform pg_advisory_xact_lock(hashtextextended('traffic-observations-v1',0));
    candidate := public.engagement_candidate(subject);
    perform 1 from public.traffic_candidates c where c.id = candidate for update;
    if not public.engagement_traffic_hold(candidate) and snapshot.opt_out_at is null
     and snapshot.owner_actor is null and not coalesce(lifecycle.reflected_owner_hold,false)
     and exists (
      select from public.engagement_journal j join public.traffic_credentials c on c.id = j.credential_id
      where j.telegram_id = subject and j.scope = 'engagement_dot_receipt' and j.actor = dialogue.receipt_actor
       and j.command_id = dialogue.receipt_command and c.revoked_at is null and j.result->>'status' = 'applied'
       and exists (select from public.traffic_credentials s
        where s.scope = 'engagement_sales' and s.actor = j.actor and s.revoked_at is null)
       and j.request->>'connectionFingerprint' = connection_fingerprint and j.request->>'providerMessageId' = p->>'providerMessageId'
     ) then
     dialogue.dot_actor := dialogue.receipt_actor;
     dialogue.assigned_secretary := false;
     account_activity := 'dot';
     snapshot.waiting_since := null;
     lifecycle.reason := null;
     lifecycle.not_before := null;
    else
     account_activity := 'unattributed';
    end if;
   end if;
   if account_activity is distinct from 'dot' then
    lifecycle.reflected_owner_hold := snapshot.owner_actor is null;
   end if;
   dialogue.receipt_actor := null;
   dialogue.receipt_command := null;
   snapshot.sales_actor := null;
   snapshot.next_action := null;
   outcome := 'applied';
  end if;
 elsif action = 'settle_reply' then
  select * into reply from public.engagement_replies r
   where r.telegram_id = subject and r.reservation_id = operation.reservation_id;
  if reply.reservation_id is null or (credential.scope = 'engagement_secretary' and reply.actor <> credential.actor) then
   outcome := 'not_found';
  elsif reply.outcome = settlement and reply.provider_message_id is not distinct from operation.provider_message_id then
   outcome := 'already_settled';
  elsif reply.outcome in ('sent','not_sent') then
   outcome := 'settlement_conflict';
  elsif credential.scope = 'engagement_owner' and snapshot.owner_actor is distinct from credential.actor
   and (snapshot.owner_actor is not null or not coalesce(lifecycle.reflected_owner_hold,false)) then
   outcome := 'ownership_hold';
  elsif reply.outcome = 'unknown' and credential.scope <> 'engagement_owner' then
   outcome := 'reply_pending';
  else
   update public.engagement_replies r set outcome = settlement, settled_at = recorded,
    provider_message_id = operation.provider_message_id
    where r.telegram_id = subject and r.reservation_id = operation.reservation_id;
   outcome := 'applied';
  end if;
 elsif snapshot.opt_out_at is not null then
  outcome := 'opted_out';
 elsif action in ('qualify','permission','reserve_reply') and message_id is not null and (
   snapshot.last_inbound_message_id is distinct from message_id or exists (
    select from public.engagement_journal j where j.telegram_id = subject and j.result->>'status' = 'applied'
     and j.request->>'action' = 'invalidate_evidence' and j.request->>'messageId' = p->>'messageId'
   )
 ) then
  outcome := 'stale_inbound';
 elsif action = 'reserve_reply' then
  -- Use the same locks as Stage 3 intake/pause operations for the exact verified attribution, if linked.
  perform pg_advisory_xact_lock(hashtextextended('traffic-observations-v1',0));
  candidate := public.engagement_candidate(subject);
  perform 1 from public.traffic_candidates c where c.id = candidate for update;
  gate := public.engagement_gate(snapshot,candidate,clock_timestamp());
  if gate in ('traffic_hold','owner_hold','reply_pending','contact_pending') then
   outcome := gate;
  elsif dot_actor is not null then
   outcome := 'ownership_hold';
  elsif expected_ownership_epoch is not null and expected_ownership_epoch <> coalesce(dialogue.ownership_epoch,0) then
   outcome := 'stale_ownership';
  elsif exists (select from public.engagement_replies r where r.telegram_id = subject
    and r.message_id = operation.message_id and r.outcome = 'sent') then
   outcome := 'reply_already_sent';
  else
   -- Stabilize the complete catalogue, including newly inserted or reactivated entries, for admission.
   lock table public.expert_profile,public.expert_offers in share mode;
   if public.engagement_catalogue_version(public.engagement_catalogue()) <> p->>'catalogueVersion' then
    outcome := 'stale_catalogue';
   elsif exists (select from public.engagement_replies r where r.telegram_id = subject and r.reservation_id = id) then
    outcome := 'command_conflict';
   else
    insert into public.engagement_replies(telegram_id,reservation_id,actor,message_id,inbound_at,catalogue_version,reserved_at)
     values (subject,id,credential.actor,message_id,snapshot.last_inbound_at,p->>'catalogueVersion',clock_timestamp());
    outcome := 'reserved';
   end if;
  end if;
 elsif action = 'schedule_followup' then
  perform pg_advisory_xact_lock(hashtextextended('traffic-observations-v1',0));
  candidate := public.engagement_candidate(subject);
  perform 1 from public.traffic_candidates c where c.id = candidate for update;
  if public.engagement_traffic_hold(candidate) then
   outcome := 'traffic_hold';
  elsif dot_actor is not null or dialogue.receipt_command is not null
   or (snapshot.owner_actor is not null and (credential.scope <> 'engagement_owner' or snapshot.owner_actor <> credential.actor))
   or (coalesce(lifecycle.reflected_owner_hold,false) and credential.scope <> 'engagement_owner') then
   outcome := 'ownership_hold';
  elsif snapshot.last_inbound_at is null or snapshot.offer_id is null then
   outcome := 'not_qualified';
  -- The latest permission must follow the latest inbound. Legacy wait keeps its original contract.
  elsif snapshot.permission_at is null or (
    select j.request->>'action' from public.engagement_journal j
    where j.telegram_id = subject and j.result->>'status' = 'applied'
     and j.request->>'action' in ('inbound','permission')
    order by (j.result->>'revision')::integer desc limit 1
   ) is distinct from 'permission' then
   outcome := 'needs_permission';
  elsif schedule_reason = 'agreed' and schedule_time <= recorded then
   outcome := 'invalid_followup_time';
  else
   snapshot.waiting_since := recorded;
   lifecycle.reason := schedule_reason;
   lifecycle.not_before := coalesce(schedule_time, recorded + case schedule_reason
    when 'education' then interval '48 hours'
    when 'consulting' then interval '12 hours'
    when 'development' then interval '168 hours'
   end);
   outcome := 'applied';
  end if;
 elsif credential.scope = 'engagement_secretary' then
  if snapshot.owner_actor is not null or dot_actor is not null or dialogue.receipt_command is not null
   or coalesce(lifecycle.reflected_owner_hold,false) then
   outcome := 'ownership_hold';
  elsif action = 'qualify' then
   perform 1 from public.expert_offers o join public.expert_profile e on e.id = o.expert_profile_id
    where o.id = offer and o.is_active and e.is_active for share of o,e;
   if found then
    snapshot.direction := p->>'direction';
    snapshot.offer_id := offer;
    outcome := 'applied';
   else
    outcome := 'offer_unavailable';
   end if;
  elsif action = 'permission' then
   snapshot.permission_at := recorded;
   outcome := 'applied';
  elsif action = 'wait' then
   if snapshot.last_inbound_at is null or snapshot.offer_id is null then
    outcome := 'not_qualified';
   else
    snapshot.waiting_since := coalesce(snapshot.waiting_since,recorded);
    outcome := 'applied';
   end if;
  end if;
 elsif action = 'takeover' then
  if snapshot.owner_actor is not null and snapshot.owner_actor <> credential.actor then
   outcome := 'ownership_hold';
  else
   snapshot.owner_actor := credential.actor;
   dialogue.receipt_actor := null;
   dialogue.receipt_command := null;
   lifecycle.reflected_owner_hold := false;
   snapshot.sales_actor := null;
   snapshot.next_action := null;
   outcome := 'applied';
  end if;
 elsif action in ('release','transfer') and snapshot.owner_actor is distinct from credential.actor
  and (action = 'transfer' or snapshot.owner_actor is not null or not coalesce(lifecycle.reflected_owner_hold,false)) then
  outcome := 'ownership_hold';
 elsif action = 'release' then
  snapshot.owner_actor := null;
  dialogue.dot_actor := null;
  dialogue.assigned_secretary := true;
  dialogue.receipt_actor := null;
  dialogue.receipt_command := null;
  snapshot.sales_actor := null;
  snapshot.next_action := null;
  snapshot.waiting_since := null;
  lifecycle.reason := null;
  lifecycle.not_before := null;
  lifecycle.reflected_owner_hold := false;
  outcome := 'applied';
 else
  -- Stabilize exact attribution and serialize with Stage 3 pause/stop and catalogue edits.
  perform pg_advisory_xact_lock(hashtextextended('traffic-observations-v1',0));
  candidate := public.engagement_candidate(subject);
  perform 1 from public.traffic_candidates c where c.id = candidate for update;
  perform 1 from public.expert_offers o join public.expert_profile e on e.id = o.expert_profile_id
   where o.id = snapshot.offer_id and o.is_active and e.is_active for share of o,e;
  if action = 'transfer' then snapshot.owner_actor := null; end if;
  gate := public.engagement_gate(snapshot,candidate,clock_timestamp());
  if action = 'handoff' then
   if snapshot.owner_actor is not null and snapshot.owner_actor <> credential.actor then
    outcome := 'ownership_hold';
   elsif gate = 'traffic_hold' then
    outcome := gate;
   elsif exists (select from public.engagement_replies r where r.telegram_id = subject
     and (r.outcome is null or r.outcome = 'unknown')) then
    outcome := 'reply_pending';
   elsif p->>'to' = 'dot' and not exists (select from public.traffic_credentials c where c.scope = 'engagement_sales'
     and c.actor = p->>'salesActor' and c.revoked_at is null) then
    outcome := 'unknown_sales_actor';
   else
    dialogue.dot_actor := p->>'salesActor';
    dialogue.assigned_secretary := p->>'to' = 'secretary';
    dialogue.receipt_actor := null;
    dialogue.receipt_command := null;
    snapshot.owner_actor := null;
    snapshot.sales_actor := null;
    snapshot.next_action := null;
    snapshot.waiting_since := null;
    lifecycle.reason := null;
    lifecycle.not_before := null;
    lifecycle.reflected_owner_hold := false;
    outcome := 'applied';
   end if;
  elsif action = 'dot_receipt' then
   select (j.result->>'revision')::integer into receipt_revision
   from public.engagement_journal j where j.telegram_id = subject and j.result->>'status' = 'applied'
    and j.request->>'action' in ('dot_receipt','account_activity')
    and j.request->>'connectionFingerprint' = connection_fingerprint and j.request->>'providerMessageId' = p->>'providerMessageId'
   limit 1;
   if receipt_revision is not null then
    outcome := 'account_activity_already_recorded';
   elsif gate in ('traffic_hold','owner_hold','reply_pending','contact_pending') then
    outcome := gate;
   elsif dot_actor is not null and dot_actor <> credential.actor then
    outcome := 'not_found';
   elsif not exists (select from public.traffic_credentials c where c.scope = 'engagement_sales'
     and c.actor = credential.actor and c.revoked_at is null) then
    outcome := 'unknown_sales_actor';
   elsif dot_actor is null and (snapshot.last_inbound_at is not null or coalesce(dialogue.assigned_secretary,false)) and
    (gate not in ('claimed','proposed') or snapshot.sales_actor is distinct from credential.actor) then
    outcome := 'not_prepared';
   else
    dialogue.receipt_actor := credential.actor;
    dialogue.receipt_command := id;
    outcome := 'applied';
   end if;
  elsif action = 'claim' then
   if gate <> 'ready' and snapshot.sales_actor is null then
    outcome := 'not_found';
   elsif expected <> snapshot.revision then
    outcome := 'stale_revision';
   elsif gate = 'ready' then
    snapshot.sales_actor := credential.actor;
    outcome := 'applied';
   else
    outcome := 'already_assigned';
   end if;
  elsif action = 'propose' and gate in ('claimed','dot_owned') then
   snapshot.sales_actor := credential.actor;
   snapshot.next_action := p->>'nextAction';
   outcome := 'applied';
  elsif action = 'transfer' and gate = 'ready' then
   if exists (select from public.traffic_credentials c where c.scope = 'engagement_sales'
      and c.actor = p->>'salesActor' and c.revoked_at is null) then
    dialogue.dot_actor := p->>'salesActor';
    dialogue.assigned_secretary := false;
    snapshot.sales_actor := p->>'salesActor';
    outcome := 'applied';
   else
    outcome := 'unknown_sales_actor';
   end if;
  else
   outcome := case when gate in ('claimed','proposed') then 'already_assigned' else gate end;
  end if;
 end if;

 if outcome in ('applied','reserved') then
  if ownership_before is distinct from jsonb_build_array(snapshot.owner_actor,dialogue.dot_actor,
   coalesce(dialogue.assigned_secretary,false),coalesce(lifecycle.reflected_owner_hold,false),dialogue.receipt_command,snapshot.opt_out_at) then
   dialogue.ownership_epoch := snapshot.revision + 1;
  end if;
  if dialogue.ownership_epoch > 0 or dialogue.dot_actor is not null or dialogue.receipt_command is not null
   or coalesce(dialogue.assigned_secretary,false) then
   insert into public.engagement_dialogues(telegram_id,dot_actor,assigned_secretary,receipt_actor,receipt_command,ownership_epoch)
    values (subject,dialogue.dot_actor,coalesce(dialogue.assigned_secretary,false),dialogue.receipt_actor,
     dialogue.receipt_command,coalesce(dialogue.ownership_epoch,0))
    on conflict (telegram_id) do update set dot_actor = excluded.dot_actor, assigned_secretary = excluded.assigned_secretary,
     receipt_actor = excluded.receipt_actor, receipt_command = excluded.receipt_command, ownership_epoch = excluded.ownership_epoch;
  else
   delete from public.engagement_dialogues d where d.telegram_id = subject;
  end if;
  if lifecycle.reason is not null or coalesce(lifecycle.reflected_owner_hold,false) then
   insert into public.engagement_followups(telegram_id,reason,not_before,reflected_owner_hold)
    values (subject,lifecycle.reason,lifecycle.not_before,coalesce(lifecycle.reflected_owner_hold,false))
    on conflict (telegram_id) do update set reason = excluded.reason, not_before = excluded.not_before,
     reflected_owner_hold = excluded.reflected_owner_hold;
  else
   delete from public.engagement_followups f where f.telegram_id = subject;
  end if;
  update public.engagement_cases s set revision = snapshot.revision + 1, last_inbound_at = snapshot.last_inbound_at,
   last_inbound_message_id = snapshot.last_inbound_message_id,
   permission_at = snapshot.permission_at, waiting_since = snapshot.waiting_since, opt_out_at = snapshot.opt_out_at,
   direction = snapshot.direction, offer_id = snapshot.offer_id, owner_actor = snapshot.owner_actor,
   sales_actor = snapshot.sales_actor, next_action = snapshot.next_action
   where s.telegram_id = subject returning * into snapshot;
 end if;
 result := jsonb_strip_nulls(jsonb_build_object('status',outcome,
  'revision',case when outcome <> 'not_found' then snapshot.revision end,
  'reservationId',case when outcome = 'reserved' then p->>'commandId' end,'accountActivity',account_activity));
 insert into public.engagement_journal(scope,actor,command_id,credential_id,telegram_id,occurred_at,recorded_at,request,result)
 values (credential.scope,credential.actor,id,credential.id,subject,coalesce(happened,recorded),recorded,p,result);
 return result;
exception when invalid_datetime_format or datetime_field_overflow then
 raise exception 'invalid_engagement_timestamp' using errcode = '22023';
end $$;

revoke all on function public.engagement_dot_actor(public.engagement_cases) from public,anon,authenticated,service_role;

commit;
