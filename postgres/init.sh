#!/bin/sh
# Docker runs this once, with the bootstrap superuser available via the local socket.
(
set -eu
for name in NEUROSELLER_MIGRATOR_PASSWORD NEUROSELLER_APP_PASSWORD NEUROSELLER_BACKUP_PASSWORD TRAFFIC_APP_PASSWORD TG_SECRETARY_MIGRATOR_PASSWORD TG_SECRETARY_APP_PASSWORD TG_SECRETARY_BACKUP_PASSWORD; do
  value="$(cat "/run/secrets/$name")"
  test -n "$value"
  export "$name=$value"
done
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -f /bootstrap/bootstrap-roles.sql

psql_owner() {
  PGUSER="$POSTGRES_USER" PGDATABASE=neuroseller psql -X -v ON_ERROR_STOP=1 "$@"
}
migration_count=0
for migration in /migrations/[0-9][0-9][0-9]_*.sql; do
  {
    printf 'set role neuroseller_migrator;\n'
    # Migration transaction wrappers are applied inside the transaction owned by this runner.
    sed -e 's/\r$//' -e '/^begin;$/d' -e '/^commit;$/d' "$migration"
    printf '\n'
  } | psql_owner --single-transaction --file=-
  migration_count=$((migration_count + 1))
done
psql_owner -v migration_count="$migration_count" --single-transaction --file=- <<'SQL'
set role neuroseller_migrator;
create table public.neuroseller_schema_migrations (version integer primary key);
insert into public.neuroseller_schema_migrations select generate_series(1,:migration_count);
\i /bootstrap/neuroseller-acl.sql
SQL

)
