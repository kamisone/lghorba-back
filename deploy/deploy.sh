#!/usr/bin/env bash
# Deploys one version of the back on this server. CI runs it after copying this
# folder and .env to /srv/vitecamion/back:
#
#   ./deploy.sh <image-tag>          e.g. ./deploy.sh v142
#
# Steps: check .env, pull, start db + redis, refuse an empty database, back up,
# start the new back and wait for /health, roll back to the previous tag if it
# does not become healthy.
#
# Environment: ALLOW_EMPTY_DB=1 to start on an empty database on purpose (a brand-new
# install; migrations then create the schema). DEPLOY_SKIP_PULL=1 to use local images.
set -Eeuo pipefail
cd "$(dirname "$0")"

TAG="${1:?usage: deploy.sh <image-tag>}"
log() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }
fail() { echo "[deploy] ERROR: $*" >&2; exit 1; }

[[ -f .env ]] || fail ".env is missing in $(pwd)"
[[ "$(stat -c %a .env 2>/dev/null || stat -f %Lp .env)" == "600" ]] || fail ".env must be mode 600"
mkdir -p backups && chmod 700 backups

HOST_UID="$(id -u)"; HOST_GID="$(id -g)"
export BACK_TAG="$TAG" HOST_UID HOST_GID
PREVIOUS_TAG="$(cat .deployed-tag 2>/dev/null || true)"
compose() { docker compose "$@"; }

docker network inspect vitecamion > /dev/null 2>&1 || { log "creating network vitecamion"; docker network create vitecamion > /dev/null; }
docker volume inspect vitecamion_db_data > /dev/null 2>&1 || { log "creating volume vitecamion_db_data"; docker volume create vitecamion_db_data > /dev/null; }
docker volume inspect vitecamion_redis_data > /dev/null 2>&1 || { log "creating volume vitecamion_redis_data"; docker volume create vitecamion_redis_data > /dev/null; }

if [[ "${DEPLOY_SKIP_PULL:-0}" != "1" ]]; then
  log "pulling images (back $TAG)"
  compose pull --quiet
fi

log "starting db and redis"
compose up -d --quiet-pull --wait --wait-timeout 120 db redis

# The back runs its migrations at boot. On an empty database they would create a
# fresh schema, and restoring the real data on top of it would then fail: stop here.
has_schema="$(compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select to_regclass('"'"'public.migrations'"'"') is not null"')"
if [[ "$has_schema" != "t" && "${ALLOW_EMPTY_DB:-0}" != "1" ]]; then
  fail "the database is empty. Restore the data first (./restore-db.sh <file.dump>), then run this again." \
       " For a brand-new install on purpose: ALLOW_EMPTY_DB=1 ./deploy.sh $TAG"
fi

if [[ "$has_schema" == "t" ]]; then
  log "backing up before the deploy"
  compose run --rm --no-deps --entrypoint /bin/sh db-backup /scripts/backup.sh --once "predeploy-$TAG"
fi

log "starting back $TAG (migrations run at boot; waiting for /health)"
if ! compose up -d --quiet-pull --wait --wait-timeout 300 back db-backup; then
  log "back $TAG did not become healthy. Last logs:"
  compose logs --no-color --tail 80 back || true
  if [[ -n "$PREVIOUS_TAG" && "$PREVIOUS_TAG" != "$TAG" ]]; then
    log "rolling back to $PREVIOUS_TAG"
    BACK_TAG="$PREVIOUS_TAG" compose up -d --quiet-pull --wait --wait-timeout 300 back \
      && log "rolled back to $PREVIOUS_TAG (note: migrations of $TAG, if any, are still applied)" \
      || log "ROLLBACK FAILED too: check 'docker compose logs back'"
  fi
  fail "deploy of $TAG failed"
fi

echo "$TAG" > .deployed-tag
log "back $TAG is healthy"
# The backup loop keeps the backup.sh it read at start: restart it so a new one applies.
compose restart db-backup > /dev/null 2>&1 || log "warning: could not restart db-backup"
curl -fsS --max-time 5 http://127.0.0.1:3000/health | head -c 300 || true
echo

# Old back images: keep a week of them for rollbacks; never touch other projects' images.
docker image prune -af --filter "label=com.vitecamion.app=back" --filter "until=168h" > /dev/null || true
log "done"
