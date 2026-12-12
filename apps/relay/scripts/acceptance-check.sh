#!/usr/bin/env bash
# MVP acceptance checks against production (spec section 9). Sends TWO real questions to the Bot.
# Checks: same client_request_id does not create a second request; a second request is refused while one
# is in flight; a follow-up question is answered with the context of the previous one.
# Usage: scripts/acceptance-check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DEV=$(grep -E '^DEVICE_TOKEN=' .dev.vars.production | cut -d= -f2-)
BASE=${BASE:-https://grokeven-production.na2kera.workers.dev}
CONV="accept-$(date +%s)"
WORD="みかん$(( (RANDOM % 90) + 10 ))"
post() { # $1 client_request_id, $2 text -> "<http status> <json>"
  local body; body=$(node -e 'console.log(JSON.stringify({conversation_id:process.argv[1],client_request_id:process.argv[2],text:process.argv[3]}))' "$CONV" "$1" "$2")
  curl -s -m 30 -w '\n%{http_code}' -X POST "$BASE/v1/requests" -H "authorization: Bearer $DEV" -H "content-type: application/json" -d "$body" | node -e 'const t=require("fs").readFileSync(0,"utf8").trim().split("\n");const code=t.pop();console.log(code+" "+t.join(""))'
}
field() { node -e 'const j=JSON.parse(process.argv[1]);const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],j);console.log(v==null?"":v)' "$1" "$2"; }
wait_done() { # $1 request id -> final json
  local s st start; start=$(date +%s)
  while :; do
    s=$(curl -s -m 30 "$BASE/v1/requests/$1" -H "authorization: Bearer $DEV"); st=$(field "$s" status)
    [ "$st" != "accepted" ] && [ "$st" != "processing" ] && break
    [ $(( $(date +%s) - start )) -ge 180 ] && break
    sleep 2
  done
  echo "$s"
}

echo "1) first question"
R1=$(post "$CONV-a" "これは動作確認です。合言葉は「${WORD}」です。次の質問で聞くので覚えておいてください。返事は「了解」だけで構いません。")
C1=${R1%% *}; J1=${R1#* }; ID1=$(field "$J1" request_id)
echo "   status=$C1 request_id=${ID1:0:8}…"
[ "$C1" = "202" ] || { echo "   UNEXPECTED: $J1"; exit 1; }

echo "2) the same send again (same client_request_id)"
R1b=$(post "$CONV-a" "これは動作確認です。合言葉は「${WORD}」です。次の質問で聞くので覚えておいてください。返事は「了解」だけで構いません。")
C1b=${R1b%% *}; ID1b=$(field "${R1b#* }" request_id)
echo "   status=$C1b same_request=$([ "$ID1" = "$ID1b" ] && echo yes || echo NO)"

echo "3) a different question while the first is still in flight"
R2x=$(post "$CONV-x" "これは送られないはずの質問です")
echo "   status=${R2x%% *} code=$(field "${R2x#* }" error.code)"

echo "4) wait for the first answer"
F1=$(wait_done "$ID1"); echo "   status=$(field "$F1" status) answer=$(field "$F1" answer | head -c 60)"

echo "5) follow-up question that needs the context"
R3=$(post "$CONV-b" "さっき伝えた合言葉は何でしたか？合言葉だけを答えてください。")
C3=${R3%% *}; ID3=$(field "${R3#* }" request_id)
echo "   status=$C3 request_id=${ID3:0:8}…"
F3=$(wait_done "$ID3"); A3=$(field "$F3" answer)
echo "   status=$(field "$F3" status) answer=$(echo "$A3" | head -c 80)"
echo "   context_carried=$(echo "$A3" | grep -qF "$WORD" && echo yes || echo NO) (expected word: $WORD)"

echo "6) sending either question once more still returns the existing request (no third request)"
for k in a b; do
  c=$(post "$CONV-$k" "これは送られないはずの文です"); echo "   key $k -> status=${c%% *} same_request=$([ "$(field "${c#* }" request_id)" = "$( [ $k = a ] && echo "$ID1" || echo "$ID3" )" ] && echo yes || echo NO)"
done
