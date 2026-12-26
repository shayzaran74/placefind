#!/bin/bash
# Nightly PlaceFind backup: the database and .env, into
# ~/placefind-backup-YYYYMMDD-HHMM. Run from cron; prune-backups.sh removes old ones.
# Images (uploads/) are not included: they can be downloaded again.
set -euo pipefail
umask 077

APP_DIR="${APP_DIR:-/opt/placefind}"
ROOT="${BACKUP_ROOT:-$HOME}"
name="placefind-backup-$(date +%Y%m%d-%H%M)"
# Built under another name, so a failed run never passes for the newest backup.
partial="$ROOT/.$name.partial"

log() { echo "$(date '+%F %T') $*"; }
trap 'log "FAILED $name"; rm -rf -- "$partial"' ERR

cd "$APP_DIR"
mkdir "$partial"
docker compose exec -T mongo mongodump --quiet --archive --gzip --db placefind_db </dev/null > "$partial/mongo.gz"
gzip -t "$partial/mongo.gz"
# An empty or wrong database dumps without an error.
docker compose exec -T mongo mongorestore --archive --gzip --dryRun -v < "$partial/mongo.gz" 2>&1 |
  grep 'placefind_db.venues' > /dev/null
cp .env "$partial/env"
mv "$partial" "$ROOT/$name"
log "ok $name $(du -sh "$ROOT/$name" | cut -f1)"
