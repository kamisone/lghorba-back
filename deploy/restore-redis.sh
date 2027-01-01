#!/usr/bin/env bash
# Loads a Redis snapshot (dump.rdb, e.g. from `redis-cli --rdb`) into this stack's
# Redis. BullMQ keeps delayed jobs there (booking expirations, reminders), so a move
# to a new server must bring them along.
#
#   ./restore-redis.sh <dump.rdb>             only into an empty Redis
#   ./restore-redis.sh <dump.rdb> --replace   replace what is there
#
# Why not just copy dump.rdb into the volume: with --appendonly yes, Redis ignores
# dump.rdb and starts EMPTY, silently. So the snapshot is loaded with append-only off,
# then append-only is switched on, which makes Redis write its AOF from memory.
# The back is stopped meanwhile; start it again with ./deploy.sh <tag>.
set -Eeuo pipefail
cd "$(dirname "$0")"

RDB="${1:?usage: restore-redis.sh <dump.rdb> [--replace]}"
MODE="${2:-}"
log() { echo "[restore-redis] $*"; }
fail() { echo "[restore-redis] ERROR: $*" >&2; exit 1; }

[[ -f "$RDB" ]] || fail "no such file: $RDB"
[[ "$(head -c 5 "$RDB")" == "REDIS" ]] || fail "$RDB is not a Redis RDB file"
RDB_ABS="$(cd "$(dirname "$RDB")" && pwd)/$(basename "$RDB")"
HOST_UID="$(id -u)"; HOST_GID="$(id -g)"; BACK_TAG="${BACK_TAG:-$(cat .deployed-tag 2>/dev/null || echo none)}"
export HOST_UID HOST_GID BACK_TAG
compose() { docker compose "$@"; }
IMAGE="redis:7.4-alpine"
VOLUME="vitecamion_redis_data"
TMP="vitecamion-redis-import"

docker network inspect vitecamion > /dev/null 2>&1 || docker network create vitecamion > /dev/null
docker volume inspect vitecamion_db_data > /dev/null 2>&1 || docker volume create vitecamion_db_data > /dev/null
docker volume inspect "$VOLUME" > /dev/null 2>&1 || docker volume create "$VOLUME" > /dev/null
compose up -d --quiet-pull --wait --wait-timeout 60 redis
keys="$(compose exec -T redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning dbsize')"
if [[ "$keys" != "0" && "$MODE" != "--replace" ]]; then
  fail "Redis already holds $keys keys. To replace them: ./restore-redis.sh $RDB --replace"
fi

log "stopping the back and redis"
compose stop back redis > /dev/null 2>&1 || true
docker rm -f "$TMP" > /dev/null 2>&1 || true

log "loading $RDB with append-only off"
docker run --rm -v "$VOLUME":/data -v "$RDB_ABS":/in.rdb:ro --entrypoint sh "$IMAGE" -c \
  'rm -rf /data/appendonlydir /data/dump.rdb && cp /in.rdb /data/dump.rdb && chown redis:redis /data/dump.rdb'
docker run -d --name "$TMP" --network none -v "$VOLUME":/data "$IMAGE" redis-server --appendonly no > /dev/null
for _ in $(seq 1 30); do [[ "$(docker exec "$TMP" redis-cli ping 2> /dev/null)" == "PONG" ]] && break; sleep 1; done
loaded="$(docker exec "$TMP" redis-cli dbsize)"
log "loaded $loaded keys; writing the append-only file"
docker exec "$TMP" redis-cli config set appendonly yes > /dev/null
persistence() { docker exec "$TMP" redis-cli info persistence | tr -d '\r'; }
for _ in $(seq 1 120); do
  info="$(persistence)"
  grep -q 'aof_rewrite_in_progress:0' <<< "$info" && grep -q 'aof_last_bgrewrite_status:ok' <<< "$info" && break
  sleep 1
done
grep -q 'aof_last_bgrewrite_status:ok' <<< "$(persistence)" || fail "the AOF rewrite did not finish"
docker exec "$TMP" redis-cli shutdown > /dev/null 2>&1 || true
docker rm -f "$TMP" > /dev/null 2>&1 || true

log "starting redis normally"
compose up -d --quiet-pull --wait --wait-timeout 60 redis
now="$(compose exec -T redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning dbsize')"
[[ "$now" == "$loaded" ]] || fail "redis holds $now keys after restart, expected $loaded"
log "done: $now keys. Start the back with ./deploy.sh <tag>"
