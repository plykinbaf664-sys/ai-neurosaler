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
revoke all on public.traffic_candidates,public.traffic_identities,public.traffic_events,public.traffic_jobs from public,anon,authenticated;
grant select on public.traffic_candidates,public.traffic_identities,public.traffic_events,public.traffic_jobs to service_role;
create function public.traffic_ingest_v1(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
 c uuid;
 old_payload jsonb;
 a text := p->>'adapter';
 e text := p->>'eventId';
 pl text := p#>>'{identity,platform}';
 ext text := p#>>'{identity,externalId}';
 d text := p->>'direction';
begin
 if p->>'schemaVersion' is distinct from '1' or a is null or e is null or pl is null or ext is null or d is null
 or d not in ('education','consulting','both','unknown') or p->>'source' is null or p->>'evidenceUrl' is null
 or p->>'observedAt' is null then raise exception 'invalid_event'; end if;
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
  values(p->>'source',(p->>'observedAt')::timestamptz,d) returning id into c;
  insert into public.traffic_identities values(pl,ext,c);
 else
  update public.traffic_candidates set direction=case when direction='unknown' then d when d='unknown' or direction=d then direction else 'both' end where id=c;
 end if;
 insert into public.traffic_events(adapter,event_id,candidate_id,payload) values(a,e,c,p);
 insert into public.traffic_jobs(adapter,event_id,kind,status)
 select a,e,'review',case when stopped then 'blocked' else 'pending' end from public.traffic_candidates where id=c;
 return jsonb_build_object('candidateId',c,'replayed',false);
end $$;
revoke all on function public.traffic_ingest_v1(jsonb) from public,anon,authenticated;
grant execute on function public.traffic_ingest_v1(jsonb) to service_role;
commit;
