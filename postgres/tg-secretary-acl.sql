-- Run as tg_secretary_migrator after the Secretary's own Alembic migrations or a restore.
revoke all on schema public from public;
grant usage on schema public to tg_secretary_app, tg_secretary_backup;
revoke execute on all functions in schema public from public;
alter default privileges revoke execute on functions from public;
grant select, insert, update, delete on all tables in schema public to tg_secretary_app;
grant usage on all sequences in schema public to tg_secretary_app;
grant select on all tables in schema public to tg_secretary_backup;
grant select on all sequences in schema public to tg_secretary_backup;
alter default privileges in schema public grant select, insert, update, delete on tables to tg_secretary_app;
alter default privileges in schema public grant usage on sequences to tg_secretary_app;
alter default privileges in schema public grant select on tables to tg_secretary_backup;
alter default privileges in schema public grant select on sequences to tg_secretary_backup;
-- The Secretary owns the deletion registry and restore barrier. Apply its barrier before granting CONNECT.
do $$
declare relation record;
begin
  for relation in
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relrowsecurity
  loop
    execute format('drop policy if exists native_backup_read on public.%I', relation.relname);
    execute format('create policy native_backup_read on public.%I for select to tg_secretary_backup using (true)', relation.relname);
  end loop;
end;
$$;
