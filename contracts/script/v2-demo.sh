#!/usr/bin/env bash
# Carries a tender already published on QualifiedRFQRegistryV2 through to completion, one real
# transaction per lifecycle step. The buyer creates the tender in the application; this takes it
# from there, so RFQ_ID is required and nothing here creates a tender.
#
#   RFQ_ID=7 ./script/v2-demo.sh testnet            # uses ../.env.testnet
#   RFQ_ID=7 BIDDERS=3 ./script/v2-demo.sh testnet  # three bidders instead of two
#   RPC_URL=http://127.0.0.1:8545 RFQ_ID=1 ./script/v2-demo.sh local
#
# Two bidders by default, because the live policy's minRevealedBids is 2 and a tender with one
# revealed bid cannot be awarded at all.
#
# Waits are on chain time (block.timestamp), never wall-clock: a live chain cannot be warped and
# wall-clock arithmetic drifts against the clock the contracts actually read. Transaction hashes
# are printed per stage and recorded in deployments/v2-demo-<chainId>.json; the full receipts land
# in broadcast/V2Lifecycle.s.sol/<chainId>/.
#
# Every stage is idempotent, so a run interrupted halfway can be restarted with the same RFQ_ID.
set -euo pipefail

NET=${1:-testnet}
cd "$(dirname "$0")/.."
# local runs on the anvil dev keys written by tools/local.sh, not the testnet keys
ENV_FILE=../.env.${NET}
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

case "$NET" in
  mainnet) RPC_URL=${RPC_URL:-$ARC_MAINNET_RPC_URL} ;;
  testnet) RPC_URL=${RPC_URL:-$ARC_TESTNET_RPC_URL} ;;
  local) RPC_URL=${RPC_URL:-http://127.0.0.1:8545} ;;
esac
FORGE=${FORGE:-arc-forge}
CAST=${CAST:-cast}
CHAIN=$($CAST chain-id --rpc-url "$RPC_URL")
DEPLOY=deployments/$CHAIN.json
DEPLOY_V2=deployments/$CHAIN-v2.json
STATE=deployments/v2-demo-$CHAIN.json

[ -f "$DEPLOY" ] || { echo "no $DEPLOY: deploy V1 on chain $CHAIN first" >&2; exit 1; }
[ -f "$DEPLOY_V2" ] || { echo "no $DEPLOY_V2: run script/DeployV2.s.sol on chain $CHAIN first" >&2; exit 1; }

# The registry the application publishes to. V1's .RFQRegistry is a different contract with its own
# tender ids, and a V2 tender id means nothing to it.
REGISTRY=$(jq -r .QualifiedRFQRegistryV2 "$DEPLOY_V2")
ADAPTER=$(jq -r .SealedRFQAdapter "$DEPLOY")
ADMIN=$($CAST wallet address --private-key "$ADMIN_PK")

RFQ=${RFQ_ID:-}
if [ -z "$RFQ" ]; then
  echo "set RFQ_ID to the tender the buyer published from the application, e.g. RFQ_ID=7 $0 $NET" >&2
  echo "the V2 registry at $REGISTRY currently holds" \
    "$($CAST call "$REGISTRY" 'rfqCount()(uint256)' --rpc-url "$RPC_URL") tenders" >&2
  exit 1
fi
export RFQ_ID=$RFQ
export BIDDERS=${BIDDERS:-2}

LOG=${LOG:-/tmp/sealedrfq-v2-demo.log}
BROADCAST=broadcast/V2Lifecycle.s.sol/$CHAIN/run-latest.json

phase() { $CAST call "$REGISTRY" "phase(uint256)(uint8)" "$RFQ" --rpc-url "$RPC_URL"; }
chain_now() { $CAST block latest -f timestamp --rpc-url "$RPC_URL"; }

# Records this stage's transaction hashes without disturbing what the forge script wrote. The
# script seeds the file with every key it will ever set and then updates keys in place, so merging
# here is safe in either order.
record_txs() {
  local name=$1 tmp
  shift
  [ -f "$STATE" ] || return 0
  tmp=$(mktemp)
  jq --arg s "$name" --argjson t "$(printf '%s\n' "$@" | jq -R . | jq -sc .)" \
    '.txs = ((.txs // {}) + {($s): $t})' "$STATE" >"$tmp" && mv "$tmp" "$STATE"
}

broadcast_hashes() {
  jq -r '[.transactions[].hash] | join(",")' "$BROADCAST" 2>/dev/null || true
}

# Runs one stage. A stage that fails is fatal: silently skipping a failed stage is how a run ends
# up with money committed and no idea where it stopped. The script's own refusals are sentences,
# so they are printed in full rather than grepped down to a selector.
#
# A stage that found its work already done sends nothing and leaves run-latest.json as it was, so
# the hashes are compared with the previous stage's rather than taken on trust — otherwise a
# resumed stage would report the transactions of the one before it.
stage() {
  echo "── $1"
  local before after
  before=$(broadcast_hashes)
  if ! STAGE=$1 $FORGE script script/V2Lifecycle.s.sol --rpc-url "$RPC_URL" --broadcast --slow \
      >"$LOG" 2>&1; then
    echo "   STAGE $1 FAILED:"
    grep -E "revert:|Error|revert|panic|\[Revert\]" "$LOG" | head -8
    echo "   full output: $LOG"
    exit 1
  fi
  awk '/^== Logs ==$/{f=1;next} f&&/^$/{exit} f' "$LOG" || true
  after=$(broadcast_hashes)
  if [ -n "$after" ] && [ "$after" != "$before" ]; then
    echo "$after" | tr ',' '\n' | sed 's/^/   tx /'
    # shellcheck disable=SC2046,SC2086
    record_txs "$1" $(echo "$after" | tr ',' ' ')
  else
    echo "   (no transaction sent)"
  fi
}

# A local chain has no reason to make anyone wait: push its clock instead of sleeping.
local_warp() {
  [ "$NET" = "local" ] || return 1
  $CAST rpc evm_increaseTime "${1:-60}" --rpc-url "$RPC_URL" >/dev/null 2>&1 || return 1
  $CAST rpc evm_mine --rpc-url "$RPC_URL" >/dev/null 2>&1
  echo "   (local) chain clock +${1:-60}s"
}

wait_for_phase() {
  local want=$1 now
  while :; do
    now=$(phase)
    [ "$now" = "$want" ] && return 0
    if [ "$now" -gt "$want" ]; then
      # A run resumed after a window closed arrives here. The stage that follows checks its own
      # preconditions and reports what it found, which is more use than stopping on a window the
      # tender will never return to.
      echo "   phase $now is already past $want"
      return 0
    fi
    local_warp 70 && continue
    echo "   … waiting for phase $want (chain time $(chain_now))"
    sleep 5
  done
}

# Poll until `cast call` of the given signature/args succeeds (i.e. the action is allowed on-chain).
# Bounded, because a call that reverts for a reason other than the clock never starts succeeding
# and an unbounded wait would look like a hung run rather than a wrong one.
wait_until_callable() {
  local sig=$1 target=$2 tries=0
  shift 2
  until $CAST call "$target" "$sig" "$@" --from "$ADMIN" --rpc-url "$RPC_URL" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -gt 240 ]; then
      echo "   gave up waiting for $sig on $target to become callable:" >&2
      $CAST call "$target" "$sig" "$@" --from "$ADMIN" --rpc-url "$RPC_URL" >&2 || true
      exit 1
    fi
    local_warp 120 && continue
    echo "   … waiting for chain time (now $(chain_now))"
    sleep 5
  done
}

# The adapter's engagement status word (field 3 of the Engagement struct, so the third 32-byte word
# of the returned data). 0 none, 1 active, 2 completed, 3 rejected, 4 disputed, 5 resolved,
# 6 abandoned.
engagement_status() {
  $CAST call "$ADAPTER" "getEngagement(uint256)" "$RFQ" --rpc-url "$RPC_URL" \
    | cut -c131-194 | sed 's/^0*//; s/^$/0/'
}

echo "chain $CHAIN · registry $REGISTRY · rfq $RFQ · $BIDDERS bidders"
if [ "$(phase)" = "0" ]; then
  echo "RFQ $RFQ does not exist on the V2 registry at $REGISTRY (it holds" \
    "$($CAST call "$REGISTRY" 'rfqCount()(uint256)' --rpc-url "$RPC_URL") tenders)." >&2
  echo "Check RFQ_ID, and that the tender was published to V2 rather than to V1." >&2
  exit 1
fi
if [ "$($CAST call "$REGISTRY" "requiresConcordium(uint256)(bool)" "$RFQ" --rpc-url "$RPC_URL")" = "true" ]; then
  echo "note: this tender demands a Concordium check, so every bidder needs a current"
  echo "      qualification on $(jq -r .ConcordiumQualifier "$DEPLOY_V2") before it can bid."
fi
# V1 and V2 share this adapter and it keys engagements by RFQ id alone, so a V2 tender whose id a
# V1 tender already awarded cannot be awarded at all. Said here rather than at the award, which is
# three windows and two deposits later.
if [ "$(engagement_status)" != "0" ] && [ "$(phase)" != "4" ]; then
  echo "the shared escrow adapter $ADAPTER already has an engagement for RFQ id $RFQ, and this" >&2
  echo "tender is not the one that opened it. V1 and V2 share that adapter and it keys engagements" >&2
  echo "by RFQ id alone, so awarding this tender would revert AlreadyStarted. Use a V2 tender whose" >&2
  echo "id no V1 tender has awarded." >&2
  exit 1
fi

stage status
# The status stage seeds the run's state file with the tender's own shape, which is where the
# bidding mode and the milestone count come from below.
BID_MODE=$(jq -r .bidMode "$STATE")
MILESTONES=$(jq -r .milestones "$STATE")

stage commit

if [ "$BID_MODE" = "1" ]; then
  echo "── open tender: the prices were public when they were placed, so there is no reveal"
else
  wait_for_phase 2 # Reveal
  stage reveal
fi

wait_for_phase 3 # Award
stage award

# The buyer chose the milestone split when they published the tender, so the number of rounds is
# the tender's, not this script's.
if [ "$(engagement_status)" = "2" ]; then
  echo "── milestones already settled"
else
  echo "── $MILESTONES milestone(s) to run"
  for i in $(seq 1 "$MILESTONES"); do
    [ "$(engagement_status)" = "1" ] || break
    stage submit
    if [ "$i" = "2" ] && [ "$MILESTONES" -ge 3 ]; then
      # One milestone the buyer ignores, to exercise the clock that pays a supplier anyway.
      wait_until_callable "autoRelease(uint256)" "$ADAPTER" "$RFQ"
      stage autorelease
    else
      stage accept
    fi
  done
fi

stage withdraw
stage status
echo "done. State: $STATE  Receipts: broadcast/V2Lifecycle.s.sol/$CHAIN/"
