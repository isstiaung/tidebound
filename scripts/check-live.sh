#!/usr/bin/env bash
# Check that a deploy is really live: the site serves the expected commit, and
# the page and every file it needs to start (scripts, styles, offline cache) load.
#
#   scripts/check-live.sh https://tidebound.isstiaung.me/ <commit>
#
# WAIT_SECONDS (default 180) is how long to wait for the new version to appear.
set -euo pipefail

site="${1:?usage: check-live.sh <site url> <commit>}"
want="${2:?usage: check-live.sh <site url> <commit>}"
site="${site%/}/"
wait_seconds="${WAIT_SECONDS:-180}"

# Three tries, without curl's own --retry: some versions (8.14 for one) then
# report success for a missing file, even with --fail.
get() {
  local try
  for try in 1 2 3; do
    curl --fail --silent --show-error --location --max-time 20 "$1" && return 0
    [ "$try" = 3 ] || sleep 2
  done
  return 1
}

deadline=$((SECONDS + wait_seconds))
while :; do
  # The query string avoids an old copy from a cache.
  live="$(curl --fail --silent --location --max-time 20 "${site}version.txt?t=$(date +%s)" || true)"
  [ "$live" = "$want" ] && break
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "The new version isn't live after ${wait_seconds}s: wanted ${want}, got '${live:0:60}'." >&2
    exit 1
  fi
  sleep 5
done
echo "Live version: $live"

page="$(get "${site}?t=$(date +%s)")"
case "$page" in
  *'id="app"'*) ;;
  *) echo "The page loaded, but it isn't the game." >&2; exit 1 ;;
esac

files="$(grep -oE '(src|href)="\./assets/[^"]+\.(js|css)"' <<<"$page" | sed -E 's/^[a-z]+="\.\/(.*)"$/\1/' | sort -u)"
grep -q '\.js$' <<<"$files" && grep -q '\.css$' <<<"$files" || { echo "The page doesn't link its script and styles." >&2; exit 1; }
for file in $files sw.js manifest.webmanifest; do
  get "${site}${file}" >/dev/null || { echo "Couldn't load ${file}." >&2; exit 1; }
  echo "Loaded $file"
done
echo "The site is up."
