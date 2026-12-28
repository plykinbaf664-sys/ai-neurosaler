begin;

-- Stage 3 keeps the migration 020 event and queue shapes for older snapshots.
alter table public.traffic_jobs drop constraint traffic_jobs_kind_check,
 add constraint traffic_jobs_kind_check check (kind in ('review','qualify'));

create table public.traffic_credentials (
 id uuid primary key default gen_random_uuid(),
 token_digest bytea not null unique check (octet_length(token_digest) = 32),
 actor text not null check (actor collate "C" ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
 scope text not null check (scope in ('ingest','read','operate')),
 source text check (source collate "C" ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
 verified_platforms text[] not null default '{}',
 may_assert_permission boolean not null default false,
 created_at timestamptz not null default now(),
 revoked_at timestamptz,
 check ((scope = 'ingest') = (source is not null)),
 check (scope = 'ingest' or (verified_platforms = '{}' and not may_assert_permission))
);

create table public.traffic_observations (
 adapter text not null,
 event_id text not null,
 credential_id uuid not null references public.traffic_credentials(id),
 source text not null,
 actor text not null,
 permission_at_ingest boolean not null,
 receipt jsonb not null,
 available_at timestamptz not null default now(),
 qualification jsonb,
 primary key (adapter,event_id),
 foreign key (adapter,event_id) references public.traffic_events(adapter,event_id)
);
create index traffic_observations_due_idx on public.traffic_observations(available_at,adapter,event_id)
 where qualification is null;

-- Local accounts and provider-verified identifiers have distinct namespaces.
create table public.traffic_subject_keys (
 realm text not null check (realm in ('source','verified')),
 namespace text not null,
 subject_id text not null,
 candidate_id uuid not null references public.traffic_candidates(id),
 adapter text not null,
 event_id text not null,
 primary key (realm,namespace,subject_id),
 foreign key (adapter,event_id) references public.traffic_observations(adapter,event_id)
);

create table public.traffic_exceptions (
 id uuid primary key default gen_random_uuid(),
 adapter text not null,
 event_id text not null,
 code text not null check (code in ('event_conflict','identity_conflict','legacy_identity_overlap','verification_not_authorized',
   'insufficient_evidence','conflicting_roles','worker_exhausted')),
 fingerprint text not null default '',
 details jsonb not null default '{}',
 created_at timestamptz not null default now(),
 resolved_at timestamptz,
 resolved_by text,
 unique (adapter,event_id,code,fingerprint),
 foreign key (adapter,event_id) references public.traffic_observations(adapter,event_id)
);
create index traffic_exceptions_open_idx on public.traffic_exceptions(created_at,id) where resolved_at is null;

create table public.traffic_qualifications (
 candidate_id uuid primary key references public.traffic_candidates(id),
 owner_actor text,
 paused_at timestamptz,
 summary jsonb,
 updated_at timestamptz not null default now()
);

create table public.traffic_commands (
 actor text not null,
 command_id uuid not null,
 credential_id uuid not null references public.traffic_credentials(id),
 candidate_id uuid not null references public.traffic_candidates(id),
 request jsonb not null,
 result jsonb not null,
 created_at timestamptz not null default now(),
 primary key (actor,command_id)
);

create index traffic_commands_candidate_idx on public.traffic_commands(candidate_id,created_at desc,command_id);

create table public.traffic_preparations (
 candidate_id uuid not null references public.traffic_candidates(id),
 kind text not null check (kind in ('crm','outreach')),
 status text not null default 'prepared' check (status in ('prepared','cancelled')),
 owner_actor text not null,
 command_id uuid not null,
 adapter text not null,
 event_id text not null,
 created_at timestamptz not null default now(),
 primary key (candidate_id,kind),
 foreign key (owner_actor,command_id) references public.traffic_commands(actor,command_id),
 foreign key (adapter,event_id) references public.traffic_observations(adapter,event_id)
);

do $$
declare relation text;
begin
 foreach relation in array array['traffic_credentials','traffic_observations','traffic_subject_keys',
   'traffic_exceptions','traffic_qualifications','traffic_commands','traffic_preparations'] loop
  execute format('alter table public.%I enable row level security',relation);
  execute format('revoke all on public.%I from public,anon,authenticated,service_role',relation);
 end loop;
end $$;

-- Keep legacy ingest and stop available for its historical records.
create or replace function public.traffic_stop_candidate_v1(p_candidate_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
 update public.traffic_candidates set stopped = true
 where id = p_candidate_id and exists (select from public.traffic_identities where candidate_id = p_candidate_id);
 return found;
end $$;

create function public.traffic_authorize(p_digest text, p_scope text) returns public.traffic_credentials
language plpgsql set search_path = '' as $$
declare credential public.traffic_credentials;
begin
 if p_digest is null or p_digest collate "C" !~ '^[0-9a-f]{64}$' then
  raise exception 'unauthorized' using errcode = '28000';
 end if;
 select * into credential from public.traffic_credentials
 where token_digest = decode(p_digest,'hex') and revoked_at is null for share;
 if not found then raise exception 'unauthorized' using errcode = '28000'; end if;
 if credential.scope <> p_scope then raise exception 'forbidden' using errcode = '42501'; end if;
 return credential;
end $$;

create function public.traffic_bounded_text(p jsonb, maximum integer) returns boolean
language sql immutable set search_path = '' as $$
 select coalesce(jsonb_typeof(p) = 'string' and char_length(p #>> '{}') between 1 and maximum
   and (p #>> '{}') = btrim(p #>> '{}') and (p #>> '{}') collate "C" !~ '[[:cntrl:]]', false)
$$;

create function public.traffic_validate_observation(p jsonb) returns void
language plpgsql set search_path = '' as $$
declare item jsonb;
declare keys constant text[] := array['schemaVersion','eventId','channel','subjectId','observedAt','evidenceUrl','signals','verified'];
begin
 if jsonb_typeof(p) is distinct from 'object' or not (p ?& keys) or p - keys <> '{}'::jsonb
    or p->'schemaVersion' <> '1'::jsonb
    or not public.traffic_bounded_text(p->'eventId',128)
    or not public.traffic_bounded_text(p->'subjectId',256)
    or jsonb_typeof(p->'channel') is distinct from 'string'
    or (p->>'channel') collate "C" !~ '^[a-z0-9][a-z0-9._-]{0,63}$'
    or not public.traffic_bounded_text(p->'evidenceUrl',2048)
    or (p->>'evidenceUrl') collate "C" !~ '^https://[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?(/[a-zA-Z0-9._~/%!+=:@&,-]*)?$'
    or (p->>'evidenceUrl') collate "C" ~ '%(?![0-9a-fA-F]{2})'
    or not public.traffic_bounded_text(p->'observedAt',24)
    or (p->>'observedAt') collate "C" !~
       '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
    or jsonb_typeof(p->'signals') is distinct from 'array' or jsonb_typeof(p->'verified') is distinct from 'array' then
  raise exception 'invalid_observation' using errcode = '22023';
 end if;
 perform (p->>'observedAt')::timestamptz;
 if jsonb_array_length(p->'signals') > 12 or jsonb_array_length(p->'verified') > 4 then
  raise exception 'invalid_observation' using errcode = '22023';
 end if;
 for item in select value from jsonb_array_elements(p->'signals') loop
  if jsonb_typeof(item) is distinct from 'object' or not (item ?& array['code','quote'])
     or item - array['code','quote'] <> '{}'::jsonb
     or jsonb_typeof(item->'code') is distinct from 'string' or item->>'code' not in
        ('consulting_need','education_need','partnership_offer','request_contact','contact_permission','do_not_contact')
     or not public.traffic_bounded_text(item->'quote',500) then
   raise exception 'invalid_signal' using errcode = '22023';
  end if;
 end loop;
 for item in select value from jsonb_array_elements(p->'verified') loop
  if jsonb_typeof(item) is distinct from 'object' or not (item ?& array['platform','id','verificationRef'])
     or item - array['platform','id','verificationRef'] <> '{}'::jsonb
     or jsonb_typeof(item->'platform') is distinct from 'string'
     or (item->>'platform') collate "C" !~ '^[a-z0-9][a-z0-9._-]{0,63}$'
     or not public.traffic_bounded_text(item->'id',256) or not public.traffic_bounded_text(item->'verificationRef',512) then
   raise exception 'invalid_verified_identifier' using errcode = '22023';
  end if;
 end loop;
exception when datetime_field_overflow or invalid_datetime_format then
 raise exception 'invalid_observed_at' using errcode = '22023';
end $$;

-- Migration 020 rejects control characters in adapter IDs. Keep this storage key private.
create function public.traffic_observation_adapter(p_source text) returns text
language sql immutable strict set search_path = '' as $$
 select chr(31) || 'observations:' || p_source
$$;

create function public.traffic_receive_observations(p_digest text, p jsonb) returns jsonb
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
  if exists (select from jsonb_array_elements(event->'signals') s where s->>'code' = 'do_not_contact') then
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
-- Do not let an older writer reinterpret an already certified key as an unverified legacy account.
create function public.traffic_protect_verified_namespace() returns trigger
language plpgsql set search_path = '' as $$
begin
 if exists (select from public.traffic_subject_keys
   where realm = 'verified' and namespace = new.platform and subject_id = new.external_id) then
  raise exception 'certified_identity_requires_observation' using errcode = '22023';
 end if;
 return new;
end $$;
create trigger traffic_protect_verified_namespace before insert on public.traffic_identities
 for each row execute function public.traffic_protect_verified_namespace();

create function public.traffic_route_proposal(p_candidate uuid, p_direction text) returns jsonb
language sql stable set search_path = '' as $$
 with verified_events as (
  select o.source,e.adapter,e.event_id,e.received_at,e.payload->>'channel' as channel,e.payload->>'evidenceUrl' as evidence_url,
    o.permission_at_ingest
    and exists (select from jsonb_array_elements(e.payload->'signals') s where s->>'code' = 'contact_permission')
    and exists (
      select from public.traffic_subject_keys k join jsonb_array_elements(e.payload->'verified') v
        on k.namespace = v->>'platform' and k.subject_id = v->>'id'
      where k.candidate_id = p_candidate and k.realm = 'verified' and k.namespace = e.payload->>'channel'
    ) as outreach_permission
  from public.traffic_events e join public.traffic_observations o using (adapter,event_id)
  where e.candidate_id = p_candidate and o.qualification->>'role' = 'lead'
   and exists (
    select from public.traffic_subject_keys k join jsonb_array_elements(e.payload->'verified') v
      on k.namespace = v->>'platform' and k.subject_id = v->>'id'
    where k.candidate_id = p_candidate and k.realm = 'verified'
   )
 )
 select jsonb_build_object(
  'route',p_direction,
  'crm',(select jsonb_build_object('source',source,'eventId',event_id,'evidenceUrl',evidence_url)
    from verified_events order by received_at desc,adapter,event_id limit 1),
  'outreach',(select jsonb_build_object('source',source,'eventId',event_id,'channel',channel,'evidenceUrl',evidence_url)
    from verified_events where outreach_permission order by received_at desc,adapter,event_id limit 1),
  'externalActionsEnabled',false
 )
$$;

-- The worker and suppression path take the candidate lock before changing jobs or preparations.
create index traffic_qualification_jobs_idx on public.traffic_jobs(adapter,event_id)
 where kind = 'qualify' and status = 'pending';

create function public.traffic_cancel_preparations() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
 update public.traffic_preparations set status = 'cancelled' where candidate_id = new.id and status = 'prepared';
 return new;
end $$;
create trigger traffic_cancel_preparations after update of stopped on public.traffic_candidates
 for each row when (new.stopped and not old.stopped) execute function public.traffic_cancel_preparations();

create function public.traffic_process_observation() returns text
language plpgsql security definer set search_path = '' as $$
declare
 job record;
 claimed_id uuid;
 tags text[];
 all_tags text[];
 event_role text;
 candidate_role text;
 candidate_direction text;
 issue text;
 failed_state text;
 retries integer;
begin
 select j.id into claimed_id
 from public.traffic_observations o join public.traffic_jobs j using (adapter,event_id)
 join public.traffic_events e using (adapter,event_id)
 join public.traffic_candidates c on c.id = e.candidate_id
 where j.kind = 'qualify' and j.status = 'pending' and o.qualification is null
   and o.available_at <= clock_timestamp()
 order by o.available_at,o.adapter,o.event_id limit 1 for update of c skip locked;
 if not found then return 'idle'; end if;
 -- The other joined rows may have been read before a concurrent worker released this lock.
 select j.id,j.attempts,o.adapter,o.event_id,e.candidate_id,e.payload,c.stopped into job
 from public.traffic_observations o join public.traffic_jobs j using (adapter,event_id)
 join public.traffic_events e using (adapter,event_id)
 join public.traffic_candidates c on c.id = e.candidate_id
 where j.id = claimed_id and j.status = 'pending' and o.qualification is null
   and o.available_at <= clock_timestamp();
 if not found then return 'skipped'; end if;
 if job.stopped then
  update public.traffic_jobs set status = 'blocked' where id = job.id;
  return 'blocked';
 end if;

 begin
  select array(select distinct s->>'code' from jsonb_array_elements(job.payload->'signals') s order by 1) into tags;
  event_role := case when tags && array['consulting_need','education_need'] then
    case when 'partnership_offer' = any(tags) then 'unclear' else 'lead' end
    when 'partnership_offer' = any(tags) then 'partner' else 'unclear' end;
  update public.traffic_observations
   set available_at = clock_timestamp(), qualification = jsonb_build_object('role',event_role,'reasons',tags)
   where adapter = job.adapter and event_id = job.event_id;
  select array(
   select distinct r.value from public.traffic_events e join public.traffic_observations o using (adapter,event_id)
    cross join lateral jsonb_array_elements_text(o.qualification->'reasons') r
    where e.candidate_id = job.candidate_id and r.value in
      ('education_need','consulting_need','partnership_offer','request_contact') order by 1
  ) into all_tags;
  candidate_direction := case
   when all_tags @> array['education_need','consulting_need'] then 'both'
   when 'consulting_need' = any(all_tags) then 'consulting'
   when 'education_need' = any(all_tags) then 'education'
   else 'unknown' end;
  candidate_role := case
   when 'partnership_offer' = any(all_tags) then case when candidate_direction = 'unknown' then 'partner' else 'unclear' end
   when candidate_direction <> 'unknown' then 'lead' else 'unclear' end;
  if candidate_role = 'unclear' and candidate_direction <> 'unknown' then
   issue := 'conflicting_roles';
  elsif event_role = 'unclear' then
   issue := 'insufficient_evidence';
  end if;
  if issue is not null then
   insert into public.traffic_exceptions(adapter,event_id,code) values (job.adapter,job.event_id,issue);
  end if;
  update public.traffic_candidates set direction = candidate_direction where id = job.candidate_id;
  insert into public.traffic_qualifications(candidate_id,summary) values (
   job.candidate_id,jsonb_build_object(
    'direction',candidate_direction,
    'role',candidate_role,
    'reasons',all_tags,
    'proposal',case when candidate_role = 'lead' then public.traffic_route_proposal(job.candidate_id,candidate_direction) end,
    'needs',array(select unnest(all_tags) intersect select unnest(array['education_need','consulting_need']) order by 1),
    'priority',case when candidate_role = 'lead' and 'request_contact' = any(all_tags) then 'high'
      when candidate_role in ('lead','partner') then 'normal' else 'review' end,
    'nextAction',case candidate_role when 'lead' then 'review_' || candidate_direction
      when 'partner' then 'review_partnership' else 'review_evidence' end
   )
  ) on conflict (candidate_id) do update set summary = excluded.summary,updated_at = clock_timestamp();
  if candidate_role <> 'lead' or issue is not null then
   update public.traffic_preparations set status = 'cancelled' where candidate_id = job.candidate_id and status = 'prepared';
  end if;
  update public.traffic_jobs set status = 'done',attempts = attempts + 1,last_error = null where id = job.id;
  return 'done';
 exception when others then
  -- A failed attempt rolls its business writes back before the job is rescheduled.
  get stacked diagnostics failed_state = returned_sqlstate;
  retries := job.attempts + 1;
  update public.traffic_jobs set attempts = retries,last_error = failed_state,
   status = case when retries >= 5 then 'failed' else 'pending' end where id = job.id;
  update public.traffic_observations set available_at = clock_timestamp() + make_interval(mins => (1 << retries))
   where adapter = job.adapter and event_id = job.event_id;
  if retries >= 5 then
   insert into public.traffic_exceptions(adapter,event_id,code,details)
    values (job.adapter,job.event_id,'worker_exhausted',jsonb_build_object('attempts',retries,'sqlState',failed_state));
   return 'failed';
  end if;
  return 'retry';
 end;
end $$;

create function public.traffic_preparation_gate(p_candidate uuid, p_stopped boolean, p_paused timestamptz, p_role text)
returns text language sql stable set search_path = '' as $$
 select case
  when p_stopped then 'suppressed'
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

create function public.traffic_read_operations(p_digest text, p_candidate uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
 perform public.traffic_authorize(p_digest,'read');
 if p_candidate is not null then
  return (select jsonb_build_object(
    'candidateId',c.id,'firstSource',c.first_source,'firstObservedAt',c.first_observed_at,
    'direction',c.direction,'suppressed',c.stopped,'paused',q.paused_at is not null,'owner',q.owner_actor,
    'qualification',case when gate.state in ('qualified','review') then q.summary
      else q.summary || jsonb_build_object('proposal',null,'nextAction',gate.state) end,
    'preparationGate',gate.state,
    'observations',(select coalesce(jsonb_agg(to_jsonb(o) order by o."receivedAt" desc,o."eventId"),'[]'::jsonb)
     from (select source.actor,source.source,e.event_id as "eventId",e.received_at as "receivedAt",
       e.payload as "evidence",source.receipt,source.qualification
       from public.traffic_events e join public.traffic_observations source using (adapter,event_id)
       where e.candidate_id = c.id order by e.received_at desc,e.adapter,e.event_id limit 25) o),
    'exceptions',(select coalesce(jsonb_agg(to_jsonb(x) order by x."createdAt" desc,x.id),'[]'::jsonb)
     from (select t.id,t.code,t.details,t.created_at as "createdAt",t.resolved_at as "acknowledgedAt",
       t.resolved_by as "acknowledgedBy" from public.traffic_exceptions t join public.traffic_events e using (adapter,event_id)
       where e.candidate_id = c.id or t.details->'matchedCandidates' ? c.id::text
       order by t.created_at desc,t.id limit 25) x),
    'commands',(select coalesce(jsonb_agg(to_jsonb(x) order by x."createdAt" desc,x."commandId"),'[]'::jsonb)
     from (select cmd.command_id as "commandId",cmd.actor,cmd.request->>'action' as action,
       cmd.result->>'status' as outcome,cmd.created_at as "createdAt"
       from public.traffic_commands cmd where cmd.candidate_id = c.id
       order by cmd.created_at desc,cmd.command_id limit 25) x),
    'preparations',(select coalesce(jsonb_agg(jsonb_build_object('kind',p.kind,'status',p.status)
      order by p.kind),'[]'::jsonb) from public.traffic_preparations p where p.candidate_id = c.id)
   ) from public.traffic_candidates c left join public.traffic_qualifications q on q.candidate_id = c.id
   cross join lateral (select public.traffic_preparation_gate(c.id,c.stopped,q.paused_at,q.summary->>'role') as state) gate
   where c.id = p_candidate and exists (select from public.traffic_events e
    join public.traffic_observations o using (adapter,event_id) where e.candidate_id = c.id));
 end if;
 return jsonb_build_object(
  'outboundEnabled',false,
  'queue',(select jsonb_build_object(
    'pending',count(*) filter (where j.status = 'pending'),
    'oldestPendingAt',min(j.created_at) filter (where j.status = 'pending'),
    'retrying',count(*) filter (where j.status = 'pending' and j.attempts > 0),
    'failed',count(*) filter (where j.status = 'failed'),
    'processedLast24h',count(*) filter (where j.status = 'done' and o.available_at >= now() - interval '24 hours'),
    'suppressed',count(*) filter (where j.status = 'blocked'))
   from public.traffic_jobs j join public.traffic_observations o using (adapter,event_id) where j.kind = 'qualify'),
  'recentCandidates',(select coalesce(jsonb_agg(to_jsonb(x) order by x."updatedAt" desc,x."candidateId"),'[]'::jsonb)
   from (select c.id as "candidateId",c.first_source as "firstSource",c.direction,q.summary->>'role' as role,
      case when gate.state in ('qualified','review') then q.summary->>'nextAction' else gate.state end as "nextAction",
      gate.state as "preparationGate",c.stopped as suppressed,q.paused_at is not null as paused,
      q.owner_actor as owner,q.updated_at as "updatedAt"
     from public.traffic_qualifications q join public.traffic_candidates c on c.id = q.candidate_id
     cross join lateral (select public.traffic_preparation_gate(c.id,c.stopped,q.paused_at,q.summary->>'role') as state) gate
     where q.summary is not null order by q.updated_at desc,c.id limit 25) x),
  'openExceptions',(select count(*) from public.traffic_exceptions where resolved_at is null),
  'criticalExceptions',(select count(*) from public.traffic_exceptions where resolved_at is null
    and code in ('event_conflict','identity_conflict','legacy_identity_overlap','verification_not_authorized','worker_exhausted')),
  'exceptions',(select coalesce(jsonb_agg(to_jsonb(x) order by x.critical desc,x."createdAt",x.id),'[]'::jsonb)
   from (select t.id,e.candidate_id as "candidateId",o.receipt->>'eventId' as "eventId",t.code,t.created_at as "createdAt",
      t.code in ('event_conflict','identity_conflict','legacy_identity_overlap','verification_not_authorized','worker_exhausted') as critical
     from public.traffic_exceptions t join public.traffic_events e using (adapter,event_id)
     join public.traffic_observations o using (adapter,event_id)
     where t.resolved_at is null order by critical desc,t.created_at,t.id limit 25) x)
 );
end $$;

create function public.traffic_operate(p_digest text, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 credential public.traffic_credentials;
 action text;
 keys constant text[] := array['commandId','candidateId','action'];
 id uuid;
 candidate uuid;
 previous record;
 stopped_candidate boolean;
 owner text;
 paused timestamptz;
 summary jsonb;
 outcome text;
 result jsonb;
 observed record;
 preparation text;
 gate text;
 issue_id uuid;
begin
 credential := public.traffic_authorize(p_digest,'operate');
 if jsonb_typeof(p) is distinct from 'object' or not (p ?& keys) then
  raise exception 'invalid_command' using errcode = '22023';
 end if;
 action := p->>'action';
 if action in ('prepare_crm','prepare_outreach') then
  if p - (keys || array['source','eventId']) <> '{}'::jsonb or not public.traffic_bounded_text(p->'eventId',128)
    or not public.traffic_bounded_text(p->'source',64) then raise exception 'invalid_command' using errcode = '22023'; end if;
 elsif action = 'acknowledge_exception' then
  if p - (keys || array['exceptionId','reason']) <> '{}'::jsonb or not public.traffic_bounded_text(p->'reason',500)
    or not public.traffic_bounded_text(p->'exceptionId',36) then raise exception 'invalid_command' using errcode = '22023'; end if;
 else
  if action is null or action not in ('claim','suppress','pause','resume') or p - keys <> '{}'::jsonb then
   raise exception 'invalid_command' using errcode = '22023';
  end if;
 end if;
 if not public.traffic_bounded_text(p->'commandId',36) or not public.traffic_bounded_text(p->'candidateId',36) then
  raise exception 'invalid_command' using errcode = '22023';
 end if;
 id := (p->>'commandId')::uuid;
 candidate := (p->>'candidateId')::uuid;
 issue_id := (p->>'exceptionId')::uuid;
 perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('traffic-command',credential.actor,id)::text,0));
 select request,traffic_commands.result into previous from public.traffic_commands
  where actor = credential.actor and command_id = id;
 if found then
  if previous.request <> p then return '{"status":"command_conflict"}'::jsonb; end if;
  return previous.result || '{"replayed":true}'::jsonb;
 end if;
 select stopped into stopped_candidate from public.traffic_candidates c where c.id = candidate and exists (
   select from public.traffic_events e join public.traffic_observations o using (adapter,event_id) where e.candidate_id = c.id)
  for update;
 if not found then return '{"status":"not_found"}'::jsonb; end if;
 select owner_actor,q.paused_at,q.summary into owner,paused,summary from public.traffic_qualifications q where candidate_id = candidate;
 if action = 'suppress' then
  update public.traffic_candidates set stopped = true where traffic_candidates.id = candidate and not stopped;
  outcome := 'suppressed';
 elsif action = 'acknowledge_exception' then
  update public.traffic_exceptions t set resolved_at = clock_timestamp(),resolved_by = credential.actor
   from public.traffic_events e where t.id = issue_id and t.resolved_at is null
    and t.adapter = e.adapter and t.event_id = e.event_id and e.candidate_id = candidate;
  outcome := case when found then 'acknowledged' else 'exception_not_open' end;
 elsif stopped_candidate then
  outcome := 'candidate_suppressed';
 elsif action = 'claim' then
  if owner is null then
   insert into public.traffic_qualifications(candidate_id,owner_actor) values (candidate,credential.actor)
    on conflict (candidate_id) do update set owner_actor = excluded.owner_actor,updated_at = clock_timestamp();
  end if;
  outcome := case when owner is null or owner = credential.actor then 'claimed' else 'owned_by_another_actor' end;
 elsif owner is distinct from credential.actor then
  outcome := 'owner_required';
 elsif action in ('pause','resume') then
  update public.traffic_qualifications set
    paused_at = case when action = 'pause' then coalesce(paused_at,clock_timestamp()) end,
    updated_at = clock_timestamp() where candidate_id = candidate;
  if action = 'pause' then
   update public.traffic_preparations set status = 'cancelled' where candidate_id = candidate and status = 'prepared';
  end if;
  outcome := case when action = 'pause' then 'paused' else 'resumed' end;
 elsif paused is not null then
  outcome := 'candidate_paused';
 else
  gate := public.traffic_preparation_gate(candidate,stopped_candidate,paused,summary->>'role');
  if gate <> 'qualified' then
   outcome := case when gate = 'review' then 'qualified_lead_required' else gate end;
  else
   select e.adapter,e.event_id,o.qualification, e.payload,o.permission_at_ingest into observed
    from public.traffic_events e join public.traffic_observations o using (adapter,event_id)
    where e.adapter = public.traffic_observation_adapter(p->>'source') and e.event_id = p->>'eventId' and e.candidate_id = candidate;
   if not found or observed.qualification->>'role' is distinct from 'lead' then
    outcome := 'confirmed_evidence_required';
   elsif not exists (select from public.traffic_subject_keys k
     where k.candidate_id = candidate and k.realm = 'verified'
      and exists (select from jsonb_array_elements(observed.payload->'verified') v
        where v->>'platform' = k.namespace and v->>'id' = k.subject_id)) then
    outcome := 'verified_identity_required';
   elsif action = 'prepare_outreach' and (
      not observed.permission_at_ingest or not exists (
        select from jsonb_array_elements(observed.payload->'signals') s where s->>'code' = 'contact_permission')
      or not exists (select from public.traffic_subject_keys k
        where k.candidate_id = candidate and k.realm = 'verified'
        and exists (select from jsonb_array_elements(observed.payload->'verified') v
           where v->>'platform' = k.namespace and v->>'id' = k.subject_id and k.namespace = observed.payload->>'channel'))
    ) then
    outcome := 'confirmed_contact_permission_required';
   else
    preparation := case when action = 'prepare_crm' then 'crm' else 'outreach' end;
    if exists(select from public.traffic_preparations where candidate_id = candidate and kind = preparation and status = 'prepared') then
     outcome := 'already_recorded';
    else
     outcome := 'prepared';
    end if;
   end if;
  end if;
 end if;
 result := jsonb_build_object('status',outcome,'candidateId',candidate,'replayed',false);
 insert into public.traffic_commands(actor,command_id,credential_id,candidate_id,request,result)
  values (credential.actor,id,credential.id,candidate,p,result);
 if outcome = 'prepared' then
  insert into public.traffic_preparations(candidate_id,kind,owner_actor,command_id,adapter,event_id)
   values(candidate,preparation,credential.actor,id,observed.adapter,observed.event_id)
   on conflict (candidate_id,kind) do update set status = 'prepared', owner_actor = excluded.owner_actor,
    command_id = excluded.command_id,adapter = excluded.adapter,event_id = excluded.event_id,created_at = excluded.created_at;
 end if;
 return result;
exception when invalid_text_representation then
 raise exception 'invalid_command_id' using errcode = '22023';
end $$;

revoke all on function public.traffic_authorize(text,text), public.traffic_bounded_text(jsonb,integer),
 public.traffic_validate_observation(jsonb), public.traffic_observation_adapter(text), public.traffic_receive_observations(text,jsonb),
 public.traffic_protect_verified_namespace(), public.traffic_route_proposal(uuid,text),
 public.traffic_cancel_preparations(), public.traffic_process_observation(),
 public.traffic_preparation_gate(uuid,boolean,timestamptz,text), public.traffic_read_operations(text,uuid),
 public.traffic_operate(text,jsonb)
 from public,anon,authenticated,service_role;

commit;
