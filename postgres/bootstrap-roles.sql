\set ON_ERROR_STOP on
\getenv ns_migrator NEUROSELLER_MIGRATOR_PASSWORD
\getenv ns_app NEUROSELLER_APP_PASSWORD
\getenv ns_backup NEUROSELLER_BACKUP_PASSWORD
\getenv traffic_app TRAFFIC_APP_PASSWORD
\getenv tg_migrator TG_SECRETARY_MIGRATOR_PASSWORD
\getenv tg_app TG_SECRETARY_APP_PASSWORD
\getenv tg_backup TG_SECRETARY_BACKUP_PASSWORD

-- Compatibility principals for the unmodified Supabase migration history.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create role neuroseller_migrator login password :'ns_migrator' connection limit 3;
create role neuroseller_app login password :'ns_app' connection limit 24;
create role neuroseller_backup login password :'ns_backup' connection limit 3;
create role traffic_app login password :'traffic_app' connection limit 6;
create role tg_secretary_migrator login password :'tg_migrator' connection limit 3;
create role tg_secretary_app login password :'tg_app' connection limit 16;
create role tg_secretary_backup login password :'tg_backup' connection limit 3;

revoke all on database postgres, template0, template1 from public;
create database neuroseller owner neuroseller_migrator encoding 'UTF8' template template0;
create database tg_secretary owner tg_secretary_migrator encoding 'UTF8' template template0;
alter database neuroseller set timezone to 'UTC';
alter database tg_secretary set timezone to 'UTC';
revoke all on database neuroseller, tg_secretary from public;
grant connect on database neuroseller to neuroseller_app, neuroseller_backup, traffic_app;
grant connect on database tg_secretary to tg_secretary_app, tg_secretary_backup;

\connect neuroseller
revoke all on schema public from public;
set role neuroseller_migrator;
create schema extensions;
revoke all on schema extensions from public;
create extension pgcrypto schema extensions;
alter default privileges revoke execute on functions from public;
reset role;

\connect tg_secretary
revoke all on schema public from public;
set role tg_secretary_migrator;
\ir tg-secretary-acl.sql
