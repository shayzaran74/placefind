#!/bin/bash
# Deletes old PlaceFind backups; they hold phones and e-mails, so the KVKK
# notice's 12 months apply to them too. Run daily from cron.
#   older than KEEP_DAYS -> deleted, except the newest backup
#   older than MAX_DAYS  -> deleted, the newest included
# Age comes from the folder name, placefind-backup-YYYYMMDD[-HHMM].
set -euo pipefail

ROOT="${BACKUP_ROOT:-$HOME}"
KEEP_DAYS="${KEEP_DAYS:-30}"
MAX_DAYS="${MAX_DAYS:-365}"

keep_from=$(date -d "-$KEEP_DAYS days" +%Y%m%d)
max_from=$(date -d "-$MAX_DAYS days" +%Y%m%d)

mapfile -t backups < <(find "$ROOT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' |
  grep -E '^placefind-backup-[0-9]{8}(-[0-9]{4})?$' | sort -r)

failed=0
for i in "${!backups[@]}"; do
  name="${backups[$i]}"
  day="${name#placefind-backup-}"; day="${day%%-*}"
  limit="$keep_from"; [ "$i" -eq 0 ] && limit="$max_from"
  if [ "$day" -lt "$limit" ]; then
    if rm -rf -- "${ROOT:?}/$name"; then echo "$(date '+%F %T') deleted $name"
    else echo "$(date '+%F %T') FAILED $name"; failed=1; fi
  fi
done
exit "$failed"
