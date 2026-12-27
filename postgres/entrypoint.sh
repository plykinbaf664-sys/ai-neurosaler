#!/bin/sh
set -eu
install -m 0644 -o postgres -g postgres /run/secrets/server-cert.pem /run/revenue-postgres/server-cert.pem
install -m 0600 -o postgres -g postgres /run/secrets/server-key.pem /run/revenue-postgres/server-key.pem
exec docker-entrypoint.sh "$@"
