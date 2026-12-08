#!/usr/bin/env bash
# Drive the seeded tenders through the phases that only the chain's own clock can reach.
#
# Arc cannot be warped, so each step waits on `block.timestamp` rather than on wall-clock
# arithmetic, which would drift against the clock the contracts actually read.
set -uo pipefail
cd "$(dirname "$0")/.."

RPC=${RPC:-https://rpc.testnet.arc.io}
STATE=scripts/seed-demo-state.json

chain_now() { cast block latest --field timestamp --rpc-url "$RPC" 2>/dev/null; }

wait_until() { # $1 = unix seconds, $2 = label
  local target=$1 label=$2 now
  while :; do
    now=$(chain_now)
    if [ -z "$now" ]; then echo "  (rpc unreachable, retrying)"; sleep 20; continue; fi
    if [ "$now" -ge "$target" ]; then
      echo "── chain reached $target ($label)"
      return 0
    fi
    echo "   waiting for $label: $(( target - now ))s of chain time left"
    sleep 30
  done
}

BID_DEADLINE=$(node -e "const s=require('./$STATE');console.log(s.requests.award.deadlineAt)")
BASE=$(( BID_DEADLINE - 600 ))
REVEAL_DEADLINE=$(( BASE + 18 * 60 ))
NOAWARD_DEADLINE=$(( BASE + 26 * 60 ))

echo "bid deadline    $BID_DEADLINE"
echo "reveal deadline $REVEAL_DEADLINE"
echo "noaward expiry  $NOAWARD_DEADLINE"

wait_until "$BID_DEADLINE" "bidding to close"
echo "── revealing"
KEYS=award,awarded,noaward STAGE=reveal node scripts/seed-demo.mjs

wait_until "$REVEAL_DEADLINE" "the reveal window to close"
echo "── awarding"
STAGE=award node scripts/seed-demo.mjs

wait_until "$NOAWARD_DEADLINE" "the no-award tender to expire"
echo "── final state"
STAGE=status node scripts/seed-demo.mjs
echo "── seed complete"
