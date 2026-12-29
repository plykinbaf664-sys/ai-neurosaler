-- Apply as neuroseller_migrator to a migrated or restored database.
revoke all on schema public from public;
revoke all on all tables in schema public from public, anon, authenticated, service_role,
  neuroseller_app, traffic_app, neuroseller_backup;
revoke all on all sequences in schema public from public, anon, authenticated, service_role,
  neuroseller_app, traffic_app, neuroseller_backup;
revoke all on all functions in schema public from public, anon, authenticated, service_role,
  neuroseller_app, traffic_app, neuroseller_backup;
alter default privileges revoke execute on functions from public;

grant usage on schema public to neuroseller_app, traffic_app, neuroseller_backup;
grant select on public.expert_profile, public.expert_offers, public.expert_faq, public.expert_objections,
  public.leads, public.messages, public.lead_materials, public.runtime_settings, public.library_materials,
  public.library_progress, public.user_events, public.user_library_profiles, public.telegram_visual_assets,
  public.broadcast_jobs to neuroseller_app;
grant insert, update on public.leads, public.lead_materials, public.library_progress,
  public.user_library_profiles, public.runtime_settings, public.telegram_visual_assets to neuroseller_app;
grant insert on public.user_events to neuroseller_app;
grant insert, delete on public.messages to neuroseller_app;

grant execute on function public.mark_broadcast_notified(uuid), public.fail_broadcast(uuid,text),
  public.resume_broadcast(uuid), public.create_broadcast(bigint,bigint), public.patch_broadcast(uuid,integer,jsonb),
  public.enqueue_broadcast(uuid,integer,bigint[]), public.claim_broadcast_batch(text,timestamptz,uuid),
  public.settle_broadcast_batch(uuid,text,jsonb,boolean,timestamptz),
  public.save_ai_map(uuid,text,jsonb,timestamptz), public.stop_ai_map_followups(uuid),
  public.claim_ai_map_followup(uuid,text,integer,timestamptz,timestamptz),
  public.claim_visual_asset(text,text,timestamptz,timestamptz), public.claim_prediction_ball_spin(uuid,text),
  public.record_user_activity(uuid), public.complete_library_material(uuid,uuid),
  public.grant_user_reward(uuid,text,jsonb), public.claim_library_followup(uuid,timestamptz,timestamptz,timestamptz),
  public.threads_agent_commerce(text,text,bigint,uuid,integer,text,text,text,uuid,uuid,boolean,text,text,bigint,bigint,bigint,text)
  to neuroseller_app;

do $$
begin
  -- Historical logical archives can be restored on their original schema.
  if to_regclass('public.traffic_candidates') is not null then
    grant select on public.traffic_candidates, public.traffic_identities, public.traffic_events, public.traffic_jobs to traffic_app;
    grant execute on function public.traffic_ingest_v1(jsonb), public.traffic_stop_candidate_v1(uuid) to traffic_app;
  end if;
  if to_regclass('public.traffic_observations') is not null then
    grant execute on function public.traffic_receive_observations(text,jsonb), public.traffic_process_observation(),
      public.traffic_read_operations(text,uuid), public.traffic_operate(text,jsonb) to traffic_app;
  end if;
  if to_regclass('public.engagement_cases') is not null then
    -- Includes Stage 5 admissions through the same two RPCs. Lifecycle tables and helpers stay private.
    grant execute on function public.engagement_read(text,text,text),
      public.engagement_operate(text,jsonb) to traffic_app;
  end if;
end;
$$;

drop policy if exists native_app_assets on public.telegram_visual_assets;
create policy native_app_assets on public.telegram_visual_assets to neuroseller_app using (true) with check (true);
drop policy if exists native_app_broadcast_read on public.broadcast_jobs;
create policy native_app_broadcast_read on public.broadcast_jobs for select to neuroseller_app using (true);
do $$
declare table_name text;
begin
  if to_regclass('public.traffic_candidates') is null then return; end if;
  foreach table_name in array array['traffic_candidates','traffic_identities','traffic_events','traffic_jobs'] loop
    execute format('drop policy if exists native_traffic_read on public.%I', table_name);
    if to_regclass('public.traffic_observations') is null or table_name = 'traffic_identities' then
      execute format('create policy native_traffic_read on public.%I for select to traffic_app using (true)', table_name);
    elsif table_name = 'traffic_candidates' then
      create policy native_traffic_read on public.traffic_candidates for select to traffic_app using (
        exists (select from public.traffic_identities i where i.candidate_id = traffic_candidates.id)
      );
    else
      execute format(
        'create policy native_traffic_read on public.%I for select to traffic_app using (left(adapter, 1) <> chr(31))',
        table_name
      );
    end if;
  end loop;
end;
$$;

grant select on all tables in schema public to neuroseller_backup;
grant select on all sequences in schema public to neuroseller_backup;
do $$
declare relation record;
begin
  for relation in
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relrowsecurity
  loop
    execute format('drop policy if exists native_backup_read on public.%I', relation.relname);
    execute format('create policy native_backup_read on public.%I for select to neuroseller_backup using (true)', relation.relname);
  end loop;
end;
$$;
