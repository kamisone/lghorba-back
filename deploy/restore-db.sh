#!/usr/bin/env bash
# Restores a pg_dump custom-format file (pg_dump -Fc) into this stack's database.
#
#   ./restore-db.sh <file.dump>             only into an empty database
#   ./restore-db.sh <file.dump> --replace   replace existing data (backed up first)
#
# The back is stopped during the restore; start it again with ./deploy.sh <tag>.
set -Eeuo pipefail
cd "$(dirname "$0")"

DUMP="${1:?usage: restore-db.sh <file.dump> [--replace]}"
MODE="${2:-}"
log() { echo "[restore-db] $*"; }
fail() { echo "[restore-db] ERROR: $*" >&2; exit 1; }

[[ -f "$DUMP" ]] || fail "no such file: $DUMP"
[[ "$(head -c 5 "$DUMP")" == "PGDMP" ]] || fail "$DUMP is not a pg_dump custom-format file"
HOST_UID="$(id -u)"; HOST_GID="$(id -g)"; BACK_TAG="${BACK_TAG:-$(cat .deployed-tag 2>/dev/null || echo none)}"
export HOST_UID HOST_GID BACK_TAG
compose() { docker compose "$@"; }
psql_db() { compose exec -T db sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -v ON_ERROR_STOP=1 -At -c \"$1\""; }

docker network inspect vitecamion > /dev/null 2>&1 || docker network create vitecamion > /dev/null
docker volume inspect vitecamion_db_data > /dev/null 2>&1 || docker volume create vitecamion_db_data > /dev/null
docker volume inspect vitecamion_redis_data > /dev/null 2>&1 || docker volume create vitecamion_redis_data > /dev/null
compose up -d --quiet-pull --wait --wait-timeout 120 db

tables="$(psql_db "select count(*) from information_schema.tables where table_schema='public'")"
if [[ "$tables" != "0" && "$MODE" != "--replace" ]]; then
  fail "the database already has $tables tables. To replace them: ./restore-db.sh $DUMP --replace"
fi

log "stopping the back during the restore"
compose stop back > /dev/null 2>&1 || true

if [[ "$tables" != "0" ]]; then
  log "backing up the current data first"
  mkdir -p backups && chmod 700 backups
  compose run --rm --no-deps --entrypoint /bin/sh db-backup /scripts/backup.sh --once pre-restore
  log "emptying the database"
  compose exec -T db sh -c 'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" -O "$POSTGRES_USER" "$POSTGRES_DB"'
fi

log "restoring $DUMP"
compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --exit-on-error' < "$DUMP"

log "checking"
compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "ANALYZE"' > /dev/null
psql_db "select count(*) || ' tables' from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"
psql_db "select 'migrations: ' || count(*) || ', latest: ' || coalesce(max(name), 'none') from migrations"
log "done. Start the back with ./deploy.sh <tag>"
