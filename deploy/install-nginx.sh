#!/usr/bin/env bash
# Installs the host nginx config from ./nginx/ (copied here by CI) and reloads nginx.
# CI runs it after each deploy with `sudo -n`; by hand: sudo ./install-nginx.sh
#
# Safe by design:
#   - nothing changes when the files are already installed;
#   - the previous files are saved first, in /var/backups/vitecamion-nginx/<time>/;
#   - if `nginx -t` rejects the new config, the previous files are put back and
#     nginx is NOT reloaded, so the running site is never touched by a bad config.
# It also removes, once, the old minikube default.conf (upstream 192.168.49.x), kept in the backup.
set -euo pipefail
cd "$(dirname "$0")"

log() { echo "[nginx $(date -u +%H:%M:%S)] $*"; }
fail() { echo "[nginx] ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run as root: sudo $0"

FILES=(vitecamion.conf vitecamion-proxy.conf)
dest() {
  case "$1" in
    vitecamion.conf) echo /etc/nginx/conf.d/vitecamion.conf ;;
    vitecamion-proxy.conf) echo /etc/nginx/vitecamion-proxy.conf ;;
  esac
}
OLD_DEFAULT=/etc/nginx/conf.d/default.conf
BACKUP_ROOT=/var/backups/vitecamion-nginx

for f in "${FILES[@]}"; do [ -s "nginx/$f" ] || fail "nginx/$f is missing"; done

changed=0
for f in "${FILES[@]}"; do cmp -s "nginx/$f" "$(dest "$f")" || changed=1; done
minikube=0
if [ -f "$OLD_DEFAULT" ] && grep -q 'server 192\.168\.49\.' "$OLD_DEFAULT"; then minikube=1; fi

if [ "$changed" -eq 0 ] && [ "$minikube" -eq 0 ]; then
  log "config already up to date, nothing to do"
  exit 0
fi

BK="$BACKUP_ROOT/$(date -u +%Y%m%dT%H%M%SZ)"
install -d -m 700 "$BACKUP_ROOT" "$BK"
for f in "${FILES[@]}"; do
  if [ -f "$(dest "$f")" ]; then cp -p "$(dest "$f")" "$BK/$f"; fi
done
if [ "$minikube" -eq 1 ]; then cp -p "$OLD_DEFAULT" "$BK/default.conf"; fi

restore() {
  for f in "${FILES[@]}"; do
    if [ -f "$BK/$f" ]; then cp -p "$BK/$f" "$(dest "$f")"; else rm -f "$(dest "$f")"; fi
  done
  if [ -f "$BK/default.conf" ]; then cp -p "$BK/default.conf" "$OLD_DEFAULT"; fi
}

for f in "${FILES[@]}"; do install -m 644 -o root -g root "nginx/$f" "$(dest "$f")"; done
if [ "$minikube" -eq 1 ]; then
  rm -f "$OLD_DEFAULT"
  log "removed the old minikube default.conf"
fi

if ! out="$(nginx -t 2>&1)"; then
  restore
  echo "$out" >&2
  fail "nginx -t rejected the new config: previous files put back, nginx not reloaded"
fi

systemctl reload nginx
log "nginx config installed and reloaded (previous files in $BK)"

# Keep the 20 most recent backups.
find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | sort | head -n -20 | xargs -r rm -rf
