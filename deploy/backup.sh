#!/bin/sh
# PostgreSQL backups, run inside the db-backup container (postgres image, so
# pg_dump matches the server's major version).
#
#   backup.sh --daily          loop: one dump a day at BACKUP_HOUR_UTC (or later that day if missed), prune old ones
#   backup.sh --once [label]   one dump now (deploy.sh and restore-db.sh use this)
#
# A dump is written as *.partial, checked with pg_restore --list, then renamed, so a
# file named *.dump is always complete. Connection comes from PGHOST/PGUSER/
# PGPASSWORD/PGDATABASE.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
HOUR="${BACKUP_HOUR_UTC:-2}"

log() { echo "[backup $(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }

dump_once() {
  label="$1"
  umask 077
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  file="$BACKUP_DIR/${PGDATABASE}-${label}-${ts}.dump"
  pg_dump --format=custom --file="$file.partial"
  pg_restore --list "$file.partial" > /dev/null
  mv "$file.partial" "$file"
  log "OK $file ($(du -h "$file" | cut -f1))"
}

prune() {
  find "$BACKUP_DIR" -maxdepth 1 -name "${PGDATABASE}-*.dump" -mtime +"$KEEP_DAYS" -print -delete \
    | while read -r f; do log "pruned $f"; done
  find "$BACKUP_DIR" -maxdepth 1 -name '*.partial' -mmin +120 -delete
}

case "${1:-}" in
  --once)
    dump_once "${2:-manual}"
    ;;
  --daily)
    log "daily backups at ${HOUR}:00 UTC, kept ${KEEP_DAYS} days, in $BACKUP_DIR"
    while true; do
      today="$(date -u +%Y%m%d)"
      # At HOUR or later: a server that was down at HOUR still gets its dump that day.
      if [ "$(date -u +%H | sed 's/^0//')" -ge "$HOUR" ] && ! ls "$BACKUP_DIR/${PGDATABASE}-daily-${today}T"*.dump > /dev/null 2>&1; then
        # A failed dump is logged and retried at the next check, never fatal.
        if dump_once daily; then prune; else log "FAILED, retrying in 10 minutes"; fi
      fi
      sleep 600
    done
    ;;
  *)
    echo "usage: backup.sh --daily | --once [label]" >&2
    exit 2
    ;;
esac
