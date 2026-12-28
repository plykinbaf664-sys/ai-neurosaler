begin;

alter table public.traffic_credentials drop constraint traffic_credentials_scope_check,
 add constraint traffic_credentials_scope_check check (scope in (
  'ingest','read','operate','engagement_secretary','engagement_sales','engagement_owner','engagement_tracker'
 ));

create table public.engagement_cases (
 telegram_id bigint primary key check (telegram_id > 0),
 revision integer not null default 0 check (revision >= 0),
 last_inbound_at timestamptz,
 last_inbound_message_id bigint check (last_inbound_message_id > 0),
 permission_at timestamptz,
 waiting_since timestamptz,
 opt_out_at timestamptz,
 direction text check (direction in ('education','consulting','both')),
 offer_id uuid,
 owner_actor text,
 sales_actor text,
 next_action text check (next_action in ('share_learning','schedule_consultation','send_offer')),
 check ((direction is null) = (offer_id is null)),
 check (owner_actor is null or sales_actor is null),
 check (next_action is null or sales_actor is not null),
 check (opt_out_at is null or (permission_at is null and waiting_since is null and sales_actor is null))
);
create index engagement_waiting_idx on public.engagement_cases(waiting_since,telegram_id)
 where waiting_since is not null and opt_out_at is null and owner_actor is null and sales_actor is null;

create index engagement_opted_out_subject_idx on public.engagement_cases((telegram_id::text)) where opt_out_at is not null;
create index engagement_sales_idx on public.engagement_cases(sales_actor,waiting_since,telegram_id) where sales_actor is not null;
create index engagement_traffic_verified_idx on public.traffic_subject_keys(candidate_id,subject_id)
 where realm = 'verified' and namespace = 'telegram';

-- The journal also retains terminal command receipts for retries across connector key rotation.
create table public.engagement_journal (
 scope text not null,
 actor text not null,
 command_id uuid not null,
 credential_id uuid not null references public.traffic_credentials(id),
 telegram_id bigint not null check (telegram_id > 0),
 occurred_at timestamptz not null,
 recorded_at timestamptz not null default clock_timestamp(),
 request jsonb not null,
 result jsonb not null,
 primary key (scope,actor,command_id)
);
create index engagement_journal_case_idx on public.engagement_journal(telegram_id,occurred_at desc,recorded_at desc,command_id);

alter table public.engagement_cases enable row level security;
alter table public.engagement_journal enable row level security;
revoke all on public.engagement_cases,public.engagement_journal
 from public,anon,authenticated,service_role;

create function public.engagement_telegram_id(p_id text) returns bigint
language plpgsql immutable set search_path = '' as $$
begin
 if p_id is null or p_id collate "C" !~ '^[1-9][0-9]{0,18}$'
   or (length(p_id) = 19 and p_id collate "C" > '9223372036854775807') then
  raise exception 'invalid_telegram_id' using errcode = '22023';
 end if;
 return p_id::bigint;
end $$;

create function public.engagement_candidate(p_telegram_id bigint) returns uuid
language sql stable set search_path = '' as $$
 select candidate_id from public.traffic_subject_keys
 where realm = 'verified' and namespace = 'telegram' and subject_id = p_telegram_id::text
$$;

create function public.engagement_traffic_hold(p_candidate uuid) returns boolean
language sql stable set search_path = '' as $$
 select exists (
  select from public.traffic_candidates c
  left join public.traffic_qualifications q on q.candidate_id = c.id
  where c.id = p_candidate and (c.stopped or q.paused_at is not null or exists (
   select from public.traffic_exceptions x join public.traffic_events e using (adapter,event_id)
   where (e.candidate_id = c.id or x.details->'matchedCandidates' ? c.id::text)
    and x.code in ('identity_conflict','legacy_identity_overlap','verification_not_authorized','event_conflict')
    and (x.resolved_at is null or x.code <> 'event_conflict')
  ))
 )
$$;

create function public.engagement_offer(p_offer_id uuid) returns jsonb
language sql stable set search_path = '' as $$
 select jsonb_build_object('offerId',o.id,'title',o.title,'description',o.description,
   'priceText',o.price_text,'ctaText',o.cta_text,'expertId',e.id,'expertName',e.expert_name)
 from public.expert_offers o join public.expert_profile e on e.id = o.expert_profile_id
 where o.id = p_offer_id and o.is_active and e.is_active
$$;

create function public.engagement_gate(p_case public.engagement_cases,p_candidate uuid,p_as_of timestamptz)
returns text language sql stable set search_path = '' as $$
 select case
  when p_case.opt_out_at is not null then 'opted_out'
  when public.engagement_traffic_hold(p_candidate) then 'traffic_hold'
  when p_case.owner_actor is not null then 'owner_hold'
  when p_case.last_inbound_at is null then 'awaiting_inbound'
  when p_case.waiting_since is null then 'open'
  when p_case.permission_at is null then 'needs_permission'
  when not exists (select from public.expert_offers o join public.expert_profile e on e.id = o.expert_profile_id
    where o.id = p_case.offer_id and o.is_active and e.is_active) then 'offer_unavailable'
  when p_case.waiting_since + interval '24 hours' > p_as_of then 'waiting'
  when p_case.next_action is not null then 'proposed'
  when p_case.sales_actor is not null then 'claimed'
  else 'ready'
 end
$$;

-- Apply existing opt-outs at the first trusted linkage while the Stage 3 intake lock is held.
create or replace function public.traffic_receive_observations(p_digest text, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 credential public.traffic_credentials;
 a text;
 observation_adapter text;
 event jsonb;
 e text;
 local_id text;
 c uuid;
 existing record;
 matches uuid[];
 legacy_matches uuid[];
 verification record;
 issue text;
 receipt jsonb;
 results jsonb := '[]'::jsonb;
 stopped_candidate boolean;
begin
 credential := public.traffic_authorize(p_digest,'ingest');
 a := credential.source;
 observation_adapter := public.traffic_observation_adapter(a);
 if jsonb_typeof(p) is distinct from 'array' or octet_length(p::text) > 300000 then
  raise exception 'invalid_batch' using errcode = '22023';
 end if;
 if jsonb_array_length(p) not between 1 and 25 then
  raise exception 'invalid_batch' using errcode = '22023';
 end if;
 for event in select value from jsonb_array_elements(p) loop
  perform public.traffic_validate_observation(event);
 end loop;
 -- One serialized transaction across sources avoids lock inversion for batches with overlapping subject keys.
 perform pg_advisory_xact_lock(hashtextextended('traffic-observations-v1',0));
 for event in select value from jsonb_array_elements(p) loop
  e := event->>'eventId';
  local_id := event->>'subjectId';
  select original.payload, original.candidate_id, o.receipt into existing
   from public.traffic_events original join public.traffic_observations o using (adapter,event_id)
   where original.adapter = observation_adapter and original.event_id = e;
  if found then
   if existing.payload = event then
    receipt := existing.receipt || '{"replayed":true}'::jsonb;
   else
    perform 1 from public.traffic_candidates where id = existing.candidate_id for update;
    insert into public.traffic_exceptions(adapter,event_id,code,fingerprint,details)
    values (observation_adapter,e,'event_conflict',encode(sha256(convert_to(event::text,'UTF8')),'hex'),
      jsonb_build_object('actor',credential.actor,'credentialId',credential.id,'attemptedEvidence',event))
    on conflict do nothing;
    if found then
     update public.traffic_preparations set status = 'cancelled'
      where candidate_id = existing.candidate_id and status = 'prepared';
    end if;
    receipt := jsonb_build_object('eventId',e,'status','conflict','reason','event_conflict');
   end if;
   results := results || jsonb_build_array(receipt);
   continue;
  end if;

  issue := null;
  matches := null;
  legacy_matches := null;
  select candidate_id into c from public.traffic_subject_keys
   where realm = 'source' and namespace = a and subject_id = local_id;
  if exists (select from jsonb_array_elements(event->'verified') v
     where not coalesce(v->>'platform' = any(credential.verified_platforms),false)) then
   issue := 'verification_not_authorized';
  else
   -- Legacy IDs lack verification provenance. Lock both paths before checking for overlaps.
   for verification in select distinct v->>'platform' as platform,v->>'id' as subject_id
      from jsonb_array_elements(event->'verified') v order by 1,2 loop
    perform pg_advisory_xact_lock(hashtextextended(
      jsonb_build_array('traffic-identity',verification.platform,verification.subject_id)::text,0));
   end loop;
   select array_agg(distinct k.candidate_id) into legacy_matches from jsonb_array_elements(event->'verified') v
    join public.traffic_identities k on k.platform = v->>'platform' and k.external_id = v->>'id';
   select array_agg(distinct k.candidate_id) into matches from jsonb_array_elements(event->'verified') v
    join public.traffic_subject_keys k on k.realm = 'verified' and k.namespace = v->>'platform' and k.subject_id = v->>'id';
   if legacy_matches is not null then
    issue := 'legacy_identity_overlap';
   elsif cardinality(matches) > 1 or (c is not null and matches[1] <> c) then
    issue := 'identity_conflict';
   else
    c := coalesce(c,matches[1]);
   end if;
  end if;
  if c is null then
   insert into public.traffic_candidates(first_source,first_observed_at,direction)
   values (a,(event->>'observedAt')::timestamptz,'unknown') returning id,stopped into c,stopped_candidate;
  else
   select stopped into stopped_candidate from public.traffic_candidates where id = c for update;
  end if;
  if exists (select from jsonb_array_elements(event->'signals') s where s->>'code' = 'do_not_contact')
    or (issue is null and exists (
     select from jsonb_array_elements(event->'verified') v
     join public.engagement_cases s on s.telegram_id::text = v->>'id'
     where v->>'platform' = 'telegram' and s.opt_out_at is not null
    )) then
   update public.traffic_candidates set stopped = true where id = c and not stopped;
   stopped_candidate := true;
  end if;
  insert into public.traffic_events(adapter,event_id,candidate_id,payload) values (observation_adapter,e,c,event);
  receipt := jsonb_build_object('eventId',e,'status',case when issue is not null then 'exception'
    when stopped_candidate then 'suppressed' else 'accepted' end,'replayed',false);
  if issue is not null then receipt := receipt || jsonb_build_object('reason',issue); end if;
  insert into public.traffic_observations(adapter,event_id,credential_id,source,actor,permission_at_ingest,receipt)
   values (observation_adapter,e,credential.id,a,credential.actor,credential.may_assert_permission,receipt);
  insert into public.traffic_subject_keys values ('source',a,local_id,c,observation_adapter,e) on conflict do nothing;
  if issue is not null then
   -- A credible contested identity also puts the already-known candidates on hold.
   perform 1 from public.traffic_candidates where id = any(matches) and id <> c order by id for update;
   update public.traffic_preparations set status = 'cancelled'
    where (candidate_id = c or candidate_id = any(matches)) and status = 'prepared';
   insert into public.traffic_exceptions(adapter,event_id,code,details)
   values (observation_adapter,e,issue,jsonb_build_object('matchedCandidates',matches,'legacyCandidates',legacy_matches));
  else
   insert into public.traffic_subject_keys
   select 'verified',v->>'platform',v->>'id',c,observation_adapter,e from jsonb_array_elements(event->'verified') v
   on conflict do nothing;
   insert into public.traffic_jobs(adapter,event_id,kind,status) values
    (observation_adapter,e,'qualify',case when stopped_candidate then 'blocked' else 'pending' end);
   if not stopped_candidate then
    update public.traffic_preparations set status = 'cancelled' where candidate_id = c and status = 'prepared';
   end if;
  end if;
  results := results || jsonb_build_array(receipt);
 end loop;
 return results;
end $$;

-- Reuse Stage 3's gate for a verified opt-out that predates external attribution.
create or replace function public.traffic_preparation_gate(p_candidate uuid,p_stopped boolean,p_paused timestamptz,p_role text)
returns text language sql stable set search_path = '' as $$
 select case
  when p_stopped or exists (
   select from public.traffic_subject_keys k
   join public.engagement_cases s on s.telegram_id::text = k.subject_id
   where k.candidate_id = p_candidate and k.realm = 'verified' and k.namespace = 'telegram' and s.opt_out_at is not null
  ) then 'suppressed'
  when p_paused is not null then 'paused'
  when exists (
   select from public.traffic_exceptions t join public.traffic_events e using (adapter,event_id)
    where (e.candidate_id = p_candidate or t.details->'matchedCandidates' ? p_candidate::text)
     and (t.resolved_at is null or t.code in ('identity_conflict','legacy_identity_overlap','verification_not_authorized'))
  ) then 'exception_hold'
  when exists (
   select from public.traffic_events e join public.traffic_jobs j using (adapter,event_id)
    where e.candidate_id = p_candidate and j.kind = 'qualify' and j.status = 'pending'
  ) then 'qualification_pending'
  when p_role = 'lead' then 'qualified'
  else 'review'
 end
$$;

create function public.engagement_authorize(p_digest text) returns public.traffic_credentials
language plpgsql set search_path = '' as $$
declare credential public.traffic_credentials;
begin
 if p_digest is null or p_digest collate "C" !~ '^[0-9a-f]{64}$' then
  raise exception 'unauthorized' using errcode = '28000';
 end if;
 select * into credential from public.traffic_credentials
 where token_digest = decode(p_digest,'hex') and revoked_at is null for share;
 if not found then raise exception 'unauthorized' using errcode = '28000'; end if;
 if credential.scope not in ('engagement_secretary','engagement_sales','engagement_owner','engagement_tracker') then
  raise exception 'forbidden' using errcode = '42501';
 end if;
 return credential;
end $$;

create function public.engagement_read(p_digest text,p_view text,p_telegram_id text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 credential public.traffic_credentials;
 subject bigint;
 snapshot public.engagement_cases;
 candidate uuid;
 gate text;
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
    'offerUnavailable',count(*) filter (where status = 'offer_unavailable')
   )
   from (select public.engagement_gate(s,public.engagement_candidate(s.telegram_id),current_time_at) as status
    from public.engagement_cases s) stages
  );
 elsif p_view = 'catalogue' and p_telegram_id is null
   and credential.scope in ('engagement_secretary','engagement_sales','engagement_owner') then
  return (
select jsonb_build_object(
    'experts',(select coalesce(jsonb_agg(jsonb_build_object(
     'expertId',e.id,'expertName',e.expert_name,'brandName',e.brand_name,'roleDescription',e.role_description,
     'corePositioning',e.core_positioning,'targetAudience',e.target_audience
    ) order by e.expert_name,e.id),'[]'::jsonb) from public.expert_profile e where e.is_active),
    'offers',(select coalesce(jsonb_agg(public.engagement_offer(o.id) order by o.title,o.id),'[]'::jsonb)
     from public.expert_offers o join public.expert_profile e on e.id = o.expert_profile_id
     where o.is_active and e.is_active)
   )
  );
 elsif p_view = 'queue' and p_telegram_id is null
   and credential.scope in ('engagement_sales','engagement_owner') then
  return (
   select jsonb_build_object('outboundEnabled',false,'cases',coalesce(
    jsonb_agg(to_jsonb(q) order by q."readyAt",q."telegramId"),'[]'::jsonb))
   from (
    select s.telegram_id::text as "telegramId",s.revision,s.direction,s.offer_id as "offerId",
     s.waiting_since + interval '24 hours' as "readyAt"
    from public.engagement_cases s
    where s.waiting_since <= current_time_at - interval '24 hours'
     and s.opt_out_at is null and s.owner_actor is null and s.sales_actor is null
     and public.engagement_gate(s,public.engagement_candidate(s.telegram_id),current_time_at) = 'ready'
    order by s.waiting_since,s.telegram_id limit 25
   ) q
  );
 elsif p_view = 'assigned' and p_telegram_id is null and credential.scope = 'engagement_sales' then
  return (
   select jsonb_build_object('outboundEnabled',false,'cases',coalesce(
    jsonb_agg(to_jsonb(q) order by q."readyAt",q."telegramId"),'[]'::jsonb))
   from (
    select s.telegram_id::text as "telegramId",s.revision,s.direction,s.offer_id as "offerId",
     s.waiting_since + interval '24 hours' as "readyAt",
     public.engagement_gate(s,public.engagement_candidate(s.telegram_id),current_time_at) as status
    from public.engagement_cases s where s.sales_actor = credential.actor
    order by s.waiting_since,s.telegram_id limit 25
   ) q
  );
 elsif p_view = 'case' and credential.scope in ('engagement_secretary','engagement_sales','engagement_owner') then
  subject := public.engagement_telegram_id(p_telegram_id);
  select * into snapshot from public.engagement_cases s where s.telegram_id = subject
   and (credential.scope <> 'engagement_sales' or s.sales_actor = credential.actor);
  if not found then return null; end if;
  candidate := public.engagement_candidate(subject);
  gate := public.engagement_gate(snapshot,candidate,current_time_at);
  return jsonb_build_object(
   'telegramId',subject::text,'revision',snapshot.revision,'direction',snapshot.direction,
   'outboundEnabled',false,'status',gate,'lastInboundAt',snapshot.last_inbound_at,
   'lastInboundMessageId',snapshot.last_inbound_message_id::text,
   'permissionAt',snapshot.permission_at,'waitingSince',snapshot.waiting_since,'optOutAt',snapshot.opt_out_at,
   'ownerActor',snapshot.owner_actor,'salesActor',snapshot.sales_actor,
   'nextAction',case when gate = 'proposed' then snapshot.next_action end,
   'offerId',snapshot.offer_id,'offer',public.engagement_offer(snapshot.offer_id),
   'trafficCandidateId',candidate,
   'leadId',(select l.id from public.leads l where l.telegram_user_id = subject),
   'history',(
    select coalesce(jsonb_agg(to_jsonb(h) order by h."occurredAt",h."recordedAt",h."commandId"),'[]'::jsonb)
    from (
     select j.command_id as "commandId",j.actor,j.scope as role,j.request->>'action' as action,
      j.occurred_at as "occurredAt",j.recorded_at as "recordedAt",j.result->>'status' as outcome,
      j.result->'revision' as revision,
      j.request - array['telegramId','action','commandId','expectedRevision','occurredAt','nextAction'] as fact
     from public.engagement_journal j where j.telegram_id = subject and j.result->>'status' in ('applied','out_of_order')
     order by j.occurred_at desc,j.recorded_at desc,j.command_id limit 50
    ) h
   )
  );
 end if;
 raise exception 'forbidden' using errcode = '42501';
end $$;

create function public.engagement_operate(p_digest text,p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
begin
 credential := public.engagement_authorize(p_digest);
 if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p->'action') is distinct from 'string'
  or action not in ('inbound','qualify','permission','wait','claim','propose','takeover','release','transfer','opt_out') then
  raise exception 'invalid_command' using errcode = '22023';
 end if;
 if not (
  (credential.scope = 'engagement_secretary' and action in ('inbound','qualify','permission','wait','opt_out'))
  or (credential.scope = 'engagement_sales' and action in ('claim','propose'))
  or (credential.scope = 'engagement_owner' and action in ('takeover','release','transfer','opt_out'))
 ) then
  raise exception 'forbidden' using errcode = '42501';
 end if;

 if action not in ('inbound','opt_out') then
  fields := fields || array['expectedRevision'];
  if jsonb_typeof(p->'expectedRevision') is distinct from 'number'
   or (p->>'expectedRevision') !~ '^[1-9][0-9]{0,9}$'
   or (p->>'expectedRevision')::numeric > 2147483647 then
   raise exception 'invalid_revision' using errcode = '22023';
  end if;
  expected := (p->>'expectedRevision')::integer;
 end if;
 if action = 'inbound' then
  fields := fields || array['occurredAt'];
  if p ? 'messageId' then
   fields := fields || array['messageId'];
   if jsonb_typeof(p->'messageId') is distinct from 'string' then
    raise exception 'invalid_message_id' using errcode = '22023';
   end if;
   message_id := public.engagement_telegram_id(p->>'messageId');
  end if;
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
 elsif action = 'propose' then
  fields := fields || array['nextAction'];
  if jsonb_typeof(p->'nextAction') is distinct from 'string'
   or p->>'nextAction' not in ('share_learning','schedule_consultation','send_offer') then
   raise exception 'invalid_next_action' using errcode = '22023';
  end if;
 elsif action = 'transfer' then
  fields := fields || array['salesActor'];
  if jsonb_typeof(p->'salesActor') is distinct from 'string'
   or (p->>'salesActor') collate "C" !~ '^[a-z0-9][a-z0-9._-]{0,63}$' then
   raise exception 'invalid_sales_actor' using errcode = '22023';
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
  if receipt.request = p then return receipt.result; end if;
  return jsonb_build_object('status','command_conflict');
 end if;

 if action in ('inbound','opt_out') then
  insert into public.engagement_cases(telegram_id) values (subject) on conflict do nothing;
 end if;
 select * into snapshot from public.engagement_cases s where s.telegram_id = subject for update;
 recorded := clock_timestamp();

 if not found or snapshot.telegram_id is null then
  outcome := 'not_found';
 elsif credential.scope = 'engagement_sales'
  and (snapshot.owner_actor is not null or (snapshot.sales_actor is not null and snapshot.sales_actor <> credential.actor)
       or (snapshot.sales_actor is null and (action = 'propose' or snapshot.opt_out_at is not null
        or snapshot.permission_at is null or snapshot.waiting_since is null
        or snapshot.waiting_since + interval '24 hours' > recorded))) then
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
   snapshot.opt_out_at := recorded;
   snapshot.permission_at := null;
   snapshot.waiting_since := null;
   snapshot.sales_actor := null;
   snapshot.next_action := null;
   outcome := 'applied';
  end if;
 elsif snapshot.opt_out_at is not null then
  outcome := 'opted_out';
 elsif credential.scope = 'engagement_secretary' then
  if snapshot.owner_actor is not null or snapshot.sales_actor is not null then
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
   snapshot.permission_at := coalesce(snapshot.permission_at,recorded);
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
   snapshot.sales_actor := null;
   snapshot.next_action := null;
   outcome := 'applied';
  end if;
 elsif action in ('release','transfer') and snapshot.owner_actor is distinct from credential.actor then
  outcome := 'ownership_hold';
 elsif action = 'release' then
  snapshot.owner_actor := null;
  snapshot.waiting_since := null;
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
  if action = 'claim' then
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
  elsif action = 'propose' and gate = 'claimed' then
   snapshot.next_action := p->>'nextAction';
   outcome := 'applied';
  elsif action = 'transfer' and gate = 'ready' then
   if exists (select from public.traffic_credentials c where c.scope = 'engagement_sales'
      and c.actor = p->>'salesActor' and c.revoked_at is null) then
    snapshot.sales_actor := p->>'salesActor';
    outcome := 'applied';
   else
    outcome := 'unknown_sales_actor';
   end if;
  else
   outcome := case when gate in ('claimed','proposed') then 'already_assigned' else gate end;
  end if;
 end if;

 if outcome = 'applied' then
  update public.engagement_cases s set revision = snapshot.revision + 1, last_inbound_at = snapshot.last_inbound_at,
   last_inbound_message_id = snapshot.last_inbound_message_id,
   permission_at = snapshot.permission_at, waiting_since = snapshot.waiting_since, opt_out_at = snapshot.opt_out_at,
   direction = snapshot.direction, offer_id = snapshot.offer_id, owner_actor = snapshot.owner_actor,
   sales_actor = snapshot.sales_actor, next_action = snapshot.next_action
   where s.telegram_id = subject returning * into snapshot;
 end if;
 result := jsonb_strip_nulls(jsonb_build_object('status',outcome,
  'revision',case when outcome <> 'not_found' then snapshot.revision end));
 insert into public.engagement_journal(scope,actor,command_id,credential_id,telegram_id,occurred_at,recorded_at,request,result)
 values (credential.scope,credential.actor,id,credential.id,subject,coalesce(happened,recorded),recorded,p,result);
 return result;
exception when invalid_datetime_format or datetime_field_overflow then
 raise exception 'invalid_occurred_at' using errcode = '22023';
end $$;

revoke all on function public.engagement_telegram_id(text),public.engagement_candidate(bigint),
 public.engagement_traffic_hold(uuid),public.engagement_offer(uuid),public.engagement_gate(public.engagement_cases,uuid,timestamptz),
 public.engagement_authorize(text),public.engagement_read(text,text,text),public.engagement_operate(text,jsonb)
 from public,anon,authenticated,service_role;

commit;
