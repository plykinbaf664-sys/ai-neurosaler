begin;
create table public.traffic_candidates (
 id uuid primary key default gen_random_uuid(),
 first_source text not null,
 first_observed_at timestamptz not null,
 direction text not null check(direction in ('education','consulting','both','unknown')),
 stopped boolean not null default false,
 person_id text unique
);
create table public.traffic_identities (
 platform text not null, external_id text not null,
 candidate_id uuid not null references public.traffic_candidates(id),
 primary key(platform,external_id)
);
create table public.traffic_events (
 adapter text not null, event_id text not null,
 candidate_id uuid not null references public.traffic_candidates(id),
 payload jsonb not null, received_at timestamptz not null default now(),
 primary key(adapter,event_id)
);
create index traffic_events_candidate_id_idx on public.traffic_events(candidate_id);
create table public.traffic_jobs (
 id uuid primary key default gen_random_uuid(),
 adapter text not null, event_id text not null,
 kind text not null check(kind = 'review'),
 status text not null default 'pending' check(status in ('pending','done','failed','blocked')),
 attempts integer not null default 0 check(attempts >= 0),
 last_error text,
 created_at timestamptz not null default now(),
 foreign key(adapter,event_id) references public.traffic_events(adapter,event_id),
 unique(adapter,event_id,kind)
);
alter table public.traffic_candidates enable row level security;
alter table public.traffic_identities enable row level security;
alter table public.traffic_events enable row level security;
alter table public.traffic_jobs enable row level security;
revoke all on public.traffic_candidates,public.traffic_identities,public.traffic_events,public.traffic_jobs
 from public,anon,authenticated,service_role;
grant select on public.traffic_candidates,public.traffic_identities,public.traffic_events,public.traffic_jobs to service_role;

create function public.traffic_ingest_v1(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 c uuid;
 old_payload jsonb;
 a text;
 e text;
 pl text;
 ext text;
 d text;
 stopped_candidate boolean;
 observed_at timestamptz;
 observed_text text;
 evidence_url text;
 url_parts text[];
 host text;
 last_label text;
 field_value jsonb;
 field_text text;
 max_units integer;
 -- ECMAScript trim characters other than controls, which are rejected anywhere.
 whitespace constant text := U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
 event_keys constant text[] := array['schemaVersion','adapter','eventId','identity','source','observedAt','evidenceUrl','direction'];
 identity_keys constant text[] := array['platform','externalId'];
begin
 if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(p->'identity') is distinct from 'object' then
  raise exception 'invalid_event' using errcode = '22023';
 end if;
 if not (p ?& event_keys) or p - event_keys <> '{}'::jsonb or p->'schemaVersion' <> '1'::jsonb
    or not ((p->'identity') ?& identity_keys) or (p->'identity') - identity_keys <> '{}'::jsonb then
  raise exception 'invalid_event' using errcode = '22023';
 end if;
 for field_value, max_units in
  values (p->'adapter',256), (p->'eventId',256), (p#>'{identity,platform}',256), (p#>'{identity,externalId}',256),
         (p->'source',256), (p->'observedAt',256), (p->'evidenceUrl',2048), (p->'direction',256)
 loop
  if jsonb_typeof(field_value) is distinct from 'string' then
   raise exception 'invalid_event' using errcode = '22023';
  end if;
  field_text := field_value #>> '{}';
  -- PostgreSQL counts code points. Each supplementary code point adds a second UTF-16 code unit.
  if field_text = '' or field_text <> btrim(field_text, whitespace)
     or field_text collate "C" ~ U&'[\0001-\001F\007F-\009F]'
     or char_length(field_text) > max_units
     or char_length(field_text) + char_length(regexp_replace(field_text collate "C", U&'[\0001-\FFFF]', '', 'g')) > max_units then
   raise exception 'invalid_event' using errcode = '22023';
  end if;
 end loop;

 a := p->>'adapter';
 e := p->>'eventId';
 pl := p#>>'{identity,platform}';
 ext := p#>>'{identity,externalId}';
 d := p->>'direction';
 if d not in ('education','consulting','both','unknown') then
  raise exception 'invalid_event' using errcode = '22023';
 end if;

 observed_text := p->>'observedAt';
 if observed_text like '0000%' or observed_text collate "C" !~
    '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$' then
  raise exception 'invalid_event' using errcode = '22023';
 end if;
 begin
  observed_at := observed_text::timestamptz;
 exception when datetime_field_overflow or invalid_datetime_format then
  raise exception 'invalid_event' using errcode = '22023';
 end;

 evidence_url := p->>'evidenceUrl';
 url_parts := regexp_match(evidence_url collate "C",
  '^https://(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(?:/.*)?$', 'i');
 if url_parts is null or url_parts[2]::integer > 65535
    or translate(evidence_url, whitespace || E'\\?#<>"{}|^' || chr(96), '') <> evidence_url
    or evidence_url collate "C" ~ '%(?![0-9a-fA-F]{2})' then
  raise exception 'invalid_event' using errcode = '22023';
 end if;
 host := url_parts[1];
 if left(host,1) = '[' then
  if strpos(host,'.') > 0 and host collate "C" !~ ':(0|[1-9][0-9]{0,2})([.](0|[1-9][0-9]{0,2})){3}\]$' then
   raise exception 'invalid_event' using errcode = '22023';
  end if;
  begin
   if family(substr(host, 2, length(host) - 2)::inet) <> 6 then
    raise exception 'invalid_event' using errcode = '22023';
   end if;
  exception when invalid_text_representation then
   raise exception 'invalid_event' using errcode = '22023';
  end;
 else
  host := regexp_replace(host, '[.]$', '');
  last_label := split_part(host, '.', -1);
  if last_label collate "C" ~* '^([0-9]+|0x[0-9a-f]*)$' then
   if host collate "C" !~ '^(0|[1-9][0-9]{0,2})([.](0|[1-9][0-9]{0,2})){3}$' then
    raise exception 'invalid_event' using errcode = '22023';
   end if;
   begin
    perform host::inet;
   exception when invalid_text_representation then
    raise exception 'invalid_event' using errcode = '22023';
   end;
  elsif length(host) > 253 or host collate "C" !~*
    '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$' then
   raise exception 'invalid_event' using errcode = '22023';
  end if;
 end if;

 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(jsonb_build_array('traffic-event',a,e)::text,0));
 select payload,candidate_id into old_payload,c from public.traffic_events where adapter=a and event_id=e;
 if found then
  if old_payload <> p then raise exception 'event_conflict' using errcode='23505'; end if;
  return jsonb_build_object('candidateId',c,'replayed',true);
 end if;

 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(jsonb_build_array('traffic-identity',pl,ext)::text,0));
 select candidate_id into c from public.traffic_identities where platform=pl and external_id=ext;
 if not found then
  insert into public.traffic_candidates(first_source,first_observed_at,direction)
  values(p->>'source',observed_at,d) returning id,stopped into c,stopped_candidate;
  insert into public.traffic_identities values(pl,ext,c);
 else
  -- Stop and intake both write this row before touching jobs.
  update public.traffic_candidates
  set direction=case when direction='unknown' then d when d='unknown' or direction=d then direction else 'both' end
  where id=c returning stopped into stopped_candidate;
 end if;
 insert into public.traffic_events(adapter,event_id,candidate_id,payload) values(a,e,c,p);
 insert into public.traffic_jobs(adapter,event_id,kind,status)
 values(a,e,'review',case when stopped_candidate then 'blocked' else 'pending' end);
 return jsonb_build_object('candidateId',c,'replayed',false);
end $$;

create function public.traffic_block_pending_jobs() returns trigger
language plpgsql set search_path = '' as $$
begin
 update public.traffic_jobs j
 set status = 'blocked'
 from public.traffic_events e
 where e.candidate_id = new.id and e.adapter = j.adapter and e.event_id = j.event_id and j.status = 'pending';
 return new;
end $$;
create trigger traffic_block_pending_jobs
 after update of stopped on public.traffic_candidates
 for each row when (new.stopped and not old.stopped)
 execute function public.traffic_block_pending_jobs();

create function public.traffic_stop_candidate_v1(p_candidate_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
 update public.traffic_candidates set stopped = true where id = p_candidate_id;
 return found;
end $$;

revoke all on function public.traffic_ingest_v1(jsonb),public.traffic_stop_candidate_v1(uuid),public.traffic_block_pending_jobs()
 from public,anon,authenticated,service_role;
grant execute on function public.traffic_ingest_v1(jsonb),public.traffic_stop_candidate_v1(uuid) to service_role;
commit;
