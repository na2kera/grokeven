#!/usr/bin/env bash
# Sends one question to the Bot through production and prints every change of status and of the interim
# update, with elapsed seconds, until the request finishes. For checking the Bot side of interim updates
# (routine -> progress post -> hand-off -> final post) from the Mac instead of the glasses.
#
# Usage: scripts/ask-watch.sh "<text>" [max_seconds]     (default 900)
# If the time runs out, or the script is interrupted, the request is abandoned so that it does not keep
# the single in-flight slot (the glasses would otherwise say "前の依頼がまだ処理中です").
set -euo pipefail
cd "$(dirname "$0")/.."
DEV=$(grep -E '^DEVICE_TOKEN=' .dev.vars.production | cut -d= -f2-)
BASE=${BASE:-https://grokeven-production.na2kera.workers.dev}
TEXT="$1"; MAX="${2:-900}"
BODY=$(node -e 'console.log(JSON.stringify({conversation_id:"watch-"+Date.now(),client_request_id:"watch-"+Date.now(),text:process.argv[1]}))' "$TEXT")
R=$(curl -s -m 30 -w '\n%{http_code}' -X POST "$BASE/v1/requests" -H "authorization: Bearer $DEV" -H "content-type: application/json" -d "$BODY")
CODE=$(echo "$R" | tail -1); JSON=$(echo "$R" | sed '$d')
ID=$(node -e 'try{console.log(JSON.parse(process.argv[1]).request_id||"")}catch{console.log("")}' "$JSON")
if [ "$CODE" != "202" ] || [ -z "$ID" ]; then echo "could not create the request: http=$CODE $JSON"; exit 1; fi
echo "request_id=$ID"
DONE=0
cleanup() {
  if [ "$DONE" = "0" ]; then
    echo "abandoning the request so it does not hold the slot"
    curl -s -m 30 -o /dev/null -X POST "$BASE/v1/requests/$ID/abandon" -H "authorization: Bearer $DEV" || true
  fi
}
trap cleanup EXIT
START=$(date +%s); LAST=""
while :; do
  S=$(curl -s -m 30 "$BASE/v1/requests/$ID" -H "authorization: Bearer $DEV" || echo '{}')
  LINE=$(node -e '
    let j={};try{j=JSON.parse(process.argv[1])}catch{}
    const p=j.progress;
    const cut=(s,n)=>s==null?"":(s.length>n?s.slice(0,n)+"…":s).replace(/\n/g," ");
    console.log("status="+(j.status||"?")+(p?" | progress#"+p.seq+" message=\""+cut(p.message,60)+"\""+(p.partial_answer?" partial=\""+cut(p.partial_answer,80)+"\"":""):"")+(j.answer?" | answer=\""+cut(j.answer,120)+"\"":"")+(j.error?" | error="+j.error:""))' "$S")
  EL=$(( $(date +%s) - START ))
  if [ "$LINE" != "$LAST" ]; then echo "[$(printf '%4d' "$EL")s] $LINE"; LAST="$LINE"; fi
  case "$LINE" in status=completed*|status=failed*) DONE=1; break;; esac
  if [ "$EL" -ge "$MAX" ]; then echo "[$(printf '%4d' "$EL")s] gave up waiting after ${MAX}s"; break; fi
  sleep 3
done
