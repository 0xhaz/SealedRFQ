// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ConcordiumQualifier} from "../src/concordium/ConcordiumQualifier.sol";
import {AgenticCommerce} from "../src/core/AgenticCommerce.sol";
import {AttestationLog} from "../src/governance/AttestationLog.sol";
import {AttestationKinds, Roles} from "../src/governance/Roles.sol";
import {IProcurementPolicy} from "../src/interfaces/IProcurementPolicy.sol";
import {IRFQRegistry} from "../src/interfaces/IRFQRegistry.sol";
import {ISealedRFQAdapter} from "../src/interfaces/ISealedRFQAdapter.sol";
import {ArcUsdc} from "../src/lib/ArcUsdc.sol";
import {QualifiedRFQRegistryV2} from "../src/rfq/QualifiedRFQRegistryV2.sol";
import {SealedRFQAdapter} from "../src/rfq/SealedRFQAdapter.sol";

/// @notice Carries a tender that already exists on `QualifiedRFQRegistryV2` through to completion,
///         one real transaction per step, on a live Arc network.
///
/// `DemoLifecycle.s.sol` is the reference and this follows it; the differences are the ones the V2
/// stack forces:
///
///   * The registry is `QualifiedRFQRegistryV2`, read from `deployments/<chainId>-v2.json`. The
///     escrow adapter, attestation log, policy and AgenticCommerce are the V1 deployment's, which
///     is what that file's `reused` key records.
///   * **The tender is an input.** `RFQ_ID` names a tender the buyer already published from the
///     application; nothing here creates one. Every figure that has to agree between commit and
///     reveal — budget, deposit, delivery window, rubric — is therefore read off the chain rather
///     than chosen here.
///   * Two bidders by default, because the live policy's `minRevealedBids` is 2. `BIDDERS=3` uses
///     the third supplier key when it is present; one bidder can never be awarded, so 2 is the
///     floor rather than a default worth overriding downwards.
///
///   STAGE=status       print the tender, the bidders, the qualification gate and the engagement
///   STAGE=commit       each bidder posts a sealed bid with a permit (one deposit each)
///   STAGE=reveal       each bidder reveals the price and delivery it committed to
///   STAGE=award        EVALUATOR attests an AWARD_RECOMMENDATION, AWARDER awards, losers settle
///   STAGE=submit       the winner submits the current milestone on ERC-8183
///   STAGE=accept       the buyer accepts it (or an attested VERIFIER, when the buyer is a wallet
///                      this run does not hold)
///   STAGE=autorelease  anyone releases a milestone the buyer ignored for the acceptance window
///   STAGE=withdraw     everyone pulls what they are owed
///
/// Every stage is resumable: it reads what the chain already says and leaves alone anything that
/// is already done, so re-running a finished stage costs nothing and cannot double-commit a
/// deposit. Every stage that cannot proceed says which precondition failed, because this spends
/// real testnet USDC and a bare `revert` leaves money committed and nobody any the wiser.
///
/// Deadlines and windows are chain time (`block.timestamp`) throughout. A live chain cannot warp,
/// so `script/v2-demo.sh` sequences the stages and waits on the chain's own clock; wall-clock
/// arithmetic would drift against it and skip a window.
contract V2Lifecycle is Script {
    /// Bid prices as a share of the tender's published budget, so the cheapest bid wins and every
    /// bid is comfortably inside the budget cap whatever the buyer set it to.
    uint16[3] private priceBps = [uint16(8_500), 9_000, 9_500];

    /// Delivery quotes as a share of the tender's own delivery window, in seconds — the unit a bid
    /// is stored in. A quote longer than the window makes the bid unawardable (`DeliveryExceedsWindow`),
    /// and a fraction of the real window cannot be wrong however the buyer configured it.
    uint32[3] private deliveryFractionBps = [uint32(6_600), 5_000, 3_300];

    QualifiedRFQRegistryV2 private registry;
    SealedRFQAdapter private adapter;
    AgenticCommerce private acp;
    AttestationLog private attestationLog;
    IProcurementPolicy private policy;
    IERC20 private usdc = IERC20(ArcUsdc.ADDRESS);

    uint256 private buyerPk;
    uint256[3] private supplierPk;
    uint256 private bidderCount;

    function run() external {
        _load();
        // The whole point of this script: continue the tender the application published.
        uint256 id = vm.envUint("RFQ_ID");
        bytes32 stage = keccak256(bytes(vm.envString("STAGE")));
        if (stage == keccak256("status")) return _status(id);
        if (stage == keccak256("commit")) return _commit(id);
        if (stage == keccak256("reveal")) return _reveal(id);
        if (stage == keccak256("award")) return _award(id);
        if (stage == keccak256("submit")) return _submit(id);
        if (stage == keccak256("accept")) return _accept(id);
        if (stage == keccak256("autorelease")) return _autorelease(id);
        if (stage == keccak256("withdraw")) return _withdraw(id);
        revert("unknown STAGE: one of status|commit|reveal|award|submit|accept|autorelease|withdraw");
    }

    // ───────────── stages ─────────────

    function _commit(uint256 id) internal {
        IRFQRegistry.RFQ memory r = _rfq(id);
        // Asked before the phase, so a run resumed after the bidding window closed reports work
        // already done and lets the next stage carry on, rather than stopping on a window that
        // will never come round again.
        if (_allBidsPlaced(id)) {
            console2.log("  nothing to do: every bidder had already bid");
            return;
        }
        _requirePhase(id, r, IRFQRegistry.Phase.Bidding, "bids can only be placed in the bidding window");
        _requireBiddable(id, r);
        _requireQualified(id, _bidders(), "commit");

        bool openTender = r.bidMode == IRFQRegistry.BidMode.Open;
        uint256 placed;
        for (uint256 i; i < bidderCount; ++i) {
            address bidder = vm.addr(supplierPk[i]);
            // A held deposit means this bidder's money is already in. Committing again would
            // replace the hash the reveal stage is about to be asked to match, and on an open
            // tender it would re-price a bid nobody asked to change.
            if (registry.getBid(id, bidder).deposit != IRFQRegistry.DepositState.None) {
                console2.log("  already bid, left alone:", bidder);
                continue;
            }
            uint128 price = _price(i, r.budget);
            uint32 delivery = _delivery(i, r.deliveryWindow);
            bytes32 proposal = r.requiresProposal ? _proposal(id, bidder) : bytes32(0);
            if (openTender) {
                _bidInTheClear(id, i, r.depositAmount, price, delivery, proposal);
            } else {
                _bidSealed(id, i, r.depositAmount, price, delivery, proposal);
            }
            console2.log("  bid placed:", bidder, price);
            ++placed;
        }

        _stamp(id, "commit");
        console2.log("  bids:", placed);
        if (openTender) {
            console2.log("  open tender: the prices are public already, so there is no reveal stage");
        } else {
            console2.log("  reveal opens at chain time", r.bidDeadline, "(now)", block.timestamp);
        }
    }

    function _reveal(uint256 id) internal {
        IRFQRegistry.RFQ memory r = _rfq(id);
        if (r.bidMode == IRFQRegistry.BidMode.Open) {
            console2.log("  open tender: bids were published when they were placed, nothing to reveal");
            return;
        }
        // Same reason as the commit stage: a resumed run should report and move on, not stop on a
        // window it is already past.
        if (_allRevealed(id)) {
            console2.log("  nothing to do: every committed bid was already revealed");
            return;
        }
        _requirePhase(id, r, IRFQRegistry.Phase.Reveal, "a bid can only be revealed in the reveal window");

        uint256 revealed;
        for (uint256 i; i < bidderCount; ++i) {
            address bidder = vm.addr(supplierPk[i]);
            IRFQRegistry.Bid memory b = registry.getBid(id, bidder);
            if (b.commitHash == bytes32(0)) {
                console2.log("  never committed, skipped:", bidder);
                continue;
            }
            if (b.revealed) {
                console2.log("  already revealed, left alone:", bidder);
                continue;
            }
            // Budget, delivery window and salt are all fixed before bidding opened, so what is
            // recomputed here is bit-for-bit what the commitment was built from.
            vm.startBroadcast(supplierPk[i]);
            registry.revealBid(
                id,
                _price(i, r.budget),
                _delivery(i, r.deliveryWindow),
                r.requiresProposal ? _proposal(id, bidder) : bytes32(0),
                _salt(i, id)
            );
            vm.stopBroadcast();
            console2.log("  revealed:", bidder, _price(i, r.budget));
            ++revealed;
        }

        if (revealed == 0) return;
        _stamp(id, "reveal");
        uint16 required = policy.policy().minRevealedBids;
        uint32 total = registry.getRFQ(id).revealCount;
        console2.log("  revealed bids now", total, "of the", required);
        if (total < required) {
            console2.log("  WARNING: policy needs more revealed bids than this; the award will be refused");
        }
    }

    function _award(uint256 id) internal {
        IRFQRegistry.RFQ memory r = _rfq(id);
        if (r.status == IRFQRegistry.Status.Awarded) {
            console2.log("  already awarded to", r.winner, r.awardPrice);
            return;
        }
        _requirePhase(id, r, IRFQRegistry.Phase.Award, "an award is only possible in the award window");

        (address winner, uint128 price) = _cheapestRevealed(id);
        _checkAwardable(id, r, winner, price);
        _requireQualified(id, _one(winner), "award");

        string memory memo = _memo(id, "AWARD_RECOMMENDATION", winner, "cheapest compliant revealed bid");
        bytes32 memoHash = sha256(bytes(memo));
        uint256 subject = registry.awardSubject(id, winner);
        // The awarder can only award the bidder an evaluator actually recommended, so the
        // recommendation has to be anchored before the award is sent, in that order.
        vm.startBroadcast(_evaluatorPk());
        attestationLog.attest(
            AttestationKinds.AWARD_RECOMMENDATION, subject, memoHash, "v2-lifecycle-cheapest"
        );
        vm.stopBroadcast();
        vm.startBroadcast(vm.envUint("AWARDER_PK"));
        registry.award(id, winner, memoHash, r.rubricHash);
        vm.stopBroadcast();
        console2.log("  awarded:", winner, price);

        _settleLosers(id, winner);

        _stamp(id, "award");
        _put("winner", string.concat('"', vm.toString(winner), '"'));
        _put("awardPrice", vm.toString(price));
        _put("rubricHash", string.concat('"', vm.toString(r.rubricHash), '"'));
        _put("awardMemo", string.concat('"', memo, '"'));
        _put("awardMemoHash", string.concat('"', vm.toString(memoHash), '"'));
    }

    function _submit(uint256 id) internal {
        ISealedRFQAdapter.Engagement memory e = _engagement(id);
        if (_finished(id, e)) return;
        _requireActive(id, e, "submit");
        if (e.submittedAt != 0) {
            console2.log("  milestone", e.currentMilestone + 1, "was already submitted at");
            console2.log("  ", e.submittedAt, "- accept it or auto-release it instead");
            return;
        }
        require(
            block.timestamp < e.deliveryDeadline,
            string.concat(
                "the delivery deadline for milestone ",
                vm.toString(uint256(e.currentMilestone) + 1),
                " passed at chain time ",
                vm.toString(uint256(e.deliveryDeadline)),
                " (now ",
                vm.toString(block.timestamp),
                "): nothing can be submitted, the engagement can only be settled with settleExpired"
            )
        );
        uint256 i = _keyIndexOf(e.supplier);
        require(
            i < bidderCount,
            string.concat(
                "the engagement's supplier is ",
                vm.toString(e.supplier),
                ", which is none of the SUPPLIER_*_PK keys in this environment: submit from that key"
            )
        );

        bytes32 deliverable = sha256(
            abi.encodePacked("v2 lifecycle deliverable, milestone ", vm.toString(e.currentMilestone + 1))
        );
        vm.startBroadcast(supplierPk[i]);
        acp.submit(e.currentJobId, deliverable, "");
        vm.stopBroadcast();
        _stamp(id, "submit");
        console2.log("  submitted milestone", e.currentMilestone + 1, "job");
        console2.log("  ", e.currentJobId);
    }

    function _accept(uint256 id) internal {
        ISealedRFQAdapter.Engagement memory e = _engagement(id);
        if (_finished(id, e)) return;
        _requireActive(id, e, "accept");
        if (e.submittedAt == 0) {
            console2.log(
                "  nothing submitted for milestone", e.currentMilestone + 1, "- run STAGE=submit first"
            );
            return;
        }
        bytes32 reason =
            sha256(abi.encodePacked("v2 lifecycle: accept milestone ", vm.toString(e.currentMilestone + 1)));

        if (vm.addr(buyerPk) == e.buyer) {
            vm.startBroadcast(buyerPk);
            adapter.acceptMilestone(id, reason);
            vm.stopBroadcast();
        } else {
            // The tender was published from the application by a wallet this run does not hold.
            // The adapter's second reviewer exists for exactly that: a VERIFIER may accept, but
            // only on a reason an attested MILESTONE_ACCEPT memo already covers, so the acceptance
            // is still a recorded decision rather than an unexplained release of escrow.
            uint256 verifierPk = vm.envUint("VERIFIER_PK");
            address verifier = vm.addr(verifierPk);
            require(
                adapter.hasRole(Roles.VERIFIER, verifier) && attestationLog.hasRole(Roles.VERIFIER, verifier),
                string.concat(
                    "the tender's buyer is ",
                    vm.toString(e.buyer),
                    " and BUYER_PK is ",
                    vm.toString(vm.addr(buyerPk)),
                    ", so this run can only accept as a VERIFIER - but ",
                    vm.toString(verifier),
                    " does not hold VERIFIER on both the adapter and the attestation log. Accept from the",
                    " buyer's own wallet, or grant that role with script/Configure.s.sol"
                )
            );
            vm.startBroadcast(verifierPk);
            attestationLog.attest(AttestationKinds.MILESTONE_ACCEPT, id, reason, "v2-lifecycle-verifier");
            adapter.acceptMilestone(id, reason);
            vm.stopBroadcast();
        }
        _stamp(id, "accept");
        console2.log("  accepted milestone", e.currentMilestone + 1);
    }

    function _autorelease(uint256 id) internal {
        ISealedRFQAdapter.Engagement memory e = _engagement(id);
        if (_finished(id, e)) return;
        _requireActive(id, e, "autorelease");
        if (e.submittedAt == 0) {
            console2.log(
                "  nothing submitted for milestone", e.currentMilestone + 1, "- there is nothing to release"
            );
            return;
        }
        // Mirrors the adapter's own clock: a buyer who never confirms receipt still starts the
        // inspection window once the transit allowance has run, so silence delays payment and
        // cannot withhold it.
        uint64 from = e.receivedAt == 0 ? e.submittedAt + e.transitWindow : e.receivedAt;
        uint64 releasesAt = from + e.acceptanceWindow;
        require(
            block.timestamp >= releasesAt,
            string.concat(
                "the buyer still has until chain time ",
                vm.toString(uint256(releasesAt)),
                " to accept or reject milestone ",
                vm.toString(uint256(e.currentMilestone) + 1),
                " (chain time is ",
                vm.toString(block.timestamp),
                "): wait out the acceptance window, or accept it as the buyer"
            )
        );
        vm.startBroadcast(vm.envUint("ADMIN_PK")); // permissionless: anyone may release it
        adapter.autoRelease(id);
        vm.stopBroadcast();
        _stamp(id, "autorelease");
        console2.log("  auto-released milestone", e.currentMilestone + 1);
    }

    function _withdraw(uint256 id) internal {
        uint256 pulled;
        for (uint256 i; i <= bidderCount; ++i) {
            uint256 pk = i == 0 ? buyerPk : supplierPk[i - 1];
            address who = vm.addr(pk);
            uint256 fromRegistry = registry.withdrawable(who);
            uint256 fromAdapter = adapter.withdrawable(who);
            if (fromRegistry == 0 && fromAdapter == 0) {
                console2.log("  nothing owed:", who);
                continue;
            }
            if (fromRegistry > 0) {
                vm.startBroadcast(pk);
                registry.withdraw();
                vm.stopBroadcast();
            }
            if (fromAdapter > 0) {
                vm.startBroadcast(pk);
                adapter.withdraw();
                vm.stopBroadcast();
            }
            console2.log("  withdrew:", who, fromRegistry + fromAdapter);
            ++pulled;
        }
        // A tender published from the application belongs to whoever was signed in, and every
        // payout here is pull-only. Saying what is still sitting there is the difference between
        // a buyer who collects their unspent budget and one who never learns it is waiting.
        address buyer = registry.getRFQ(id).buyer;
        if (buyer != vm.addr(buyerPk)) {
            uint256 owed = registry.withdrawable(buyer) + adapter.withdrawable(buyer);
            console2.log("  this tender's buyer", buyer, "is owed", owed);
            console2.log("  this run does not hold that key: they must call withdraw() themselves");
        }
        if (pulled > 0) _stamp(id, "withdraw");
    }

    /// @dev Not `view`: this is where a run's state file is seeded, so the wrapper can read the
    ///      tender's own shape (bidding mode, milestone count) out of it instead of slicing ABI
    ///      words out of `cast call` output.
    function _status(uint256 id) internal {
        IRFQRegistry.RFQ memory r = registry.getRFQ(id);
        console2.log("registry", address(registry));
        console2.log("rfq", id, "phase", _phaseName(registry.phase(id)));
        if (r.buyer == address(0)) {
            console2.log("  this tender does not exist on the V2 registry");
            return;
        }
        console2.log("  buyer", r.buyer, "budget", r.budget);
        console2.log("  deposit", r.depositAmount, "deliveryWindow", r.deliveryWindow);
        console2.log("  commits / reveals", r.commitCount, r.revealCount);
        console2.log("  winner", r.winner, "price", r.awardPrice);
        console2.log("  requiresConcordium", registry.requiresConcordium(id));
        console2.log(
            "  sealed (0) or open (1) bidding", uint8(r.bidMode), "proposal required", r.requiresProposal
        );
        for (uint256 i; i < bidderCount; ++i) {
            address bidder = vm.addr(supplierPk[i]);
            IRFQRegistry.Bid memory b = registry.getBid(id, bidder);
            console2.log("  bidder", bidder, "revealed", b.revealed);
            console2.log("    price", b.price, "deposit state", uint8(b.deposit));
            if (registry.requiresConcordium(id)) {
                console2.log("    qualified", registry.qualifierV2().isQualified(bidder, id));
            }
        }
        ISealedRFQAdapter.Engagement memory e = adapter.getEngagement(id);
        console2.log("  engagement status", uint8(e.status), "milestone", e.currentMilestone);
        console2.log("  job", e.currentJobId, "submittedAt", e.submittedAt);
        console2.log("  retention held", e.retentionHeld);
        console2.log("  chain time", block.timestamp);
        _initState(id);
    }

    // ───────────── preconditions ─────────────

    /// @dev Everything the registry will check at commit time, checked here first so the operator
    ///      gets a sentence instead of a four-byte error selector after the gas is spent.
    function _requireBiddable(uint256 id, IRFQRegistry.RFQ memory r) internal view {
        IProcurementPolicy.Policy memory p = policy.policy();
        for (uint256 i; i < bidderCount; ++i) {
            address bidder = vm.addr(supplierPk[i]);
            require(
                bidder != r.buyer,
                string.concat(
                    "supplier key ",
                    vm.toString(i + 1),
                    " is ",
                    vm.toString(bidder),
                    ", which is this tender's own buyer: a buyer cannot bid on their own tender"
                )
            );
            require(
                !r.inviteOnly || registry.isInvited(id, bidder),
                string.concat(
                    "tender ",
                    vm.toString(id),
                    " is invite-only and ",
                    vm.toString(bidder),
                    " is not on the list: the buyer must addInvitees before this key can bid"
                )
            );
            require(
                !r.requiresQualification
                    || (address(registry.qualifier()) != address(0)
                        && registry.qualifier().isQualified(bidder)),
                string.concat(
                    "tender ",
                    vm.toString(id),
                    " requires V1 supplier qualification and ",
                    vm.toString(bidder),
                    " does not have it from the qualifier set on the registry"
                )
            );
            // Arc pays gas in USDC, so a bidder holding exactly the deposit cannot pay for the
            // transaction that posts it. One USDC of headroom is the cheapest way to say so now
            // rather than after a half-run commit stage.
            uint256 need = uint256(r.depositAmount) + ArcUsdc.ONE;
            require(
                usdc.balanceOf(bidder) >= need,
                string.concat(
                    vm.toString(bidder),
                    " holds ",
                    vm.toString(usdc.balanceOf(bidder)),
                    " of the ",
                    vm.toString(need),
                    " USDC units it needs (deposit plus gas, both in USDC on Arc): fund it first"
                )
            );
            _requirePriceFits(id, r, p, _price(i, r.budget));
        }
    }

    function _requirePriceFits(
        uint256 id,
        IRFQRegistry.RFQ memory r,
        IProcurementPolicy.Policy memory p,
        uint128 price
    ) internal pure {
        require(
            price > 0, string.concat("tender ", vm.toString(id), " has a budget too small to bid against")
        );
        uint256 cap = (uint256(r.budget) * p.maxAwardBps) / 10_000;
        require(
            price <= cap,
            string.concat("bid ", vm.toString(price), " is over the policy award cap ", vm.toString(cap))
        );
        // Rounded up exactly as ProcurementPolicy rounds it, so this agrees with the award.
        uint256 required = (uint256(price) * p.minDepositBps + 9_999) / 10_000;
        require(
            r.depositAmount >= required,
            string.concat(
                "tender ",
                vm.toString(id),
                " takes a deposit of ",
                vm.toString(r.depositAmount),
                " but policy needs at least ",
                vm.toString(required),
                " against a bid of ",
                vm.toString(price),
                ": this tender's deposit is too small for a bid this size and the award would be refused"
            )
        );
    }

    /// @dev The qualification gate. `QualifiedRFQRegistryV2._screenBidder` asks the qualifier
    ///      `requireQualified(bidder, rfqId)` on every commit when the buyer set
    ///      `requiresConcordium`, and `_screenWinner` asks it again at the award, so an
    ///      unqualified address reverts. A tender published without the gate needs nothing here,
    ///      which is the configuration most runs will be against.
    function _requireQualified(uint256 id, address[] memory who, string memory stage) internal view {
        if (!registry.requiresConcordium(id)) return;
        ConcordiumQualifier q = registry.qualifierV2();
        require(
            address(q) != address(0),
            string.concat(
                "tender ",
                vm.toString(id),
                " demands a Concordium check but no qualifier is set on the registry, so it fails closed and",
                " takes no bids at all (ConcordiumQualifierNotSet): an admin must call setQualifierV2"
            )
        );
        for (uint256 i; i < who.length; ++i) {
            if (q.isQualified(who[i], id)) continue;
            ConcordiumQualifier.Qualification memory held = q.qualificationOf(who[i], id);
            require(
                !held.present,
                string.concat(
                    "the Concordium qualification for ",
                    vm.toString(who[i]),
                    " on tender ",
                    vm.toString(id),
                    " expired at chain time ",
                    vm.toString(uint256(held.expiresAt)),
                    " (now ",
                    vm.toString(block.timestamp),
                    "): re-run scripts/concordium/record-qualification.mjs for that address and tender"
                )
            );
            revert(
                string.concat(
                    vm.toString(who[i]),
                    " is not qualified for tender ",
                    vm.toString(id),
                    ", and that tender demands a Concordium check, so the ",
                    stage,
                    " would revert NotQualified. Record a qualification with",
                    " scripts/concordium/record-qualification.mjs (it needs QUALIFIER_ROLE on ",
                    vm.toString(address(q)),
                    ", and the committee for the current reward period must be registered), or run this against",
                    " a tender published without the gate"
                )
            );
        }
    }

    function _checkAwardable(uint256 id, IRFQRegistry.RFQ memory r, address winner, uint128 price)
        internal
        view
    {
        IProcurementPolicy.Policy memory p = policy.policy();
        require(
            r.revealCount >= p.minRevealedBids,
            string.concat(
                "tender ",
                vm.toString(id),
                " has ",
                vm.toString(uint256(r.revealCount)),
                " revealed bids and policy needs ",
                vm.toString(uint256(p.minRevealedBids)),
                ": it cannot be awarded and will close with closeNoAward. Run with BIDDERS=",
                vm.toString(uint256(p.minRevealedBids)),
                " on the next tender"
            )
        );
        require(
            winner != address(0),
            string.concat(
                "none of the supplier keys in this environment has a revealed bid on tender ",
                vm.toString(id),
                ": this script can only award a bid it placed itself"
            )
        );
        IRFQRegistry.Bid memory b = registry.getBid(id, winner);
        require(
            r.deliveryWindow == 0 || b.deliverySeconds <= r.deliveryWindow,
            string.concat(
                "the winning bid quotes ",
                vm.toString(uint256(b.deliverySeconds)),
                " seconds of delivery against a window of ",
                vm.toString(uint256(r.deliveryWindow)),
                ": the award would revert DeliveryExceedsWindow"
            )
        );
        _requirePriceFits(id, r, p, price);
        require(
            price <= p.agentAwardCap,
            string.concat(
                "the winning bid is ",
                vm.toString(price),
                " and policy caps what an AWARDER key may commit unattended at ",
                vm.toString(p.agentAwardCap),
                ": award from the buyer's own wallet, which is never capped, or raise agentAwardCap"
            )
        );
        _requireConcentrationFits(r.buyer, winner, price, p);
        _requireAdapterSlotFree(id);
    }

    /// @dev One supplier's share of this buyer's cumulative spend, computed the way
    ///      `ProcurementPolicy.checkAward` computes it so the two cannot disagree.
    function _requireConcentrationFits(
        address buyer,
        address winner,
        uint128 price,
        IProcurementPolicy.Policy memory p
    ) internal view {
        if (p.maxSupplierShareBps >= 10_000) return;
        uint256 newTotal = registry.buyerAwardedTotal(buyer) + price;
        if (newTotal < p.concentrationFloor) return;
        uint256 shareBps = ((registry.buyerSupplierAwarded(buyer, winner) + price) * 10_000) / newTotal;
        require(
            shareBps <= p.maxSupplierShareBps,
            string.concat(
                "this award would take ",
                vm.toString(winner),
                " to ",
                vm.toString(shareBps),
                " bps of this buyer's awarded spend, over the concentration cap of ",
                vm.toString(uint256(p.maxSupplierShareBps)),
                " bps: award a different bidder, or use a buyer account with a shorter history"
            )
        );
    }

    /// @dev The V1 and V2 registries share one escrow adapter, and the adapter keys engagements by
    ///      RFQ id with no record of which registry opened them. So a V2 tender whose id a V1
    ///      tender already used cannot be awarded: the adapter refuses the second engagement and
    ///      the whole award reverts. Worth catching before the award is broadcast, because the
    ///      revert comes from inside `award` with the escrow already moved in the same call.
    function _requireAdapterSlotFree(uint256 id) internal view {
        ISealedRFQAdapter.Engagement memory e = adapter.getEngagement(id);
        require(
            e.status == ISealedRFQAdapter.EngagementStatus.None,
            string.concat(
                "the escrow adapter at ",
                vm.toString(address(adapter)),
                " already holds an engagement for RFQ id ",
                vm.toString(id),
                " (buyer ",
                vm.toString(e.buyer),
                ", supplier ",
                vm.toString(e.supplier),
                "). V1 and V2 share that adapter and it keys engagements by RFQ id alone, so this award would",
                " revert AlreadyStarted. Use a V2 tender whose id no V1 tender has awarded"
            )
        );
    }

    function _requirePhase(uint256 id, IRFQRegistry.RFQ memory r, IRFQRegistry.Phase want, string memory why)
        internal
        view
    {
        IRFQRegistry.Phase now_ = registry.phase(id);
        if (now_ == want) return;
        revert(
            string.concat(
                "tender ",
                vm.toString(id),
                " is in phase ",
                _phaseName(now_),
                " and this stage needs ",
                _phaseName(want),
                ": ",
                why,
                ". Its deadlines in chain time are bid ",
                vm.toString(uint256(r.bidDeadline)),
                ", reveal ",
                vm.toString(uint256(r.revealDeadline)),
                ", award ",
                vm.toString(uint256(r.awardDeadline)),
                "; chain time is now ",
                vm.toString(block.timestamp)
            )
        );
    }

    function _requireActive(uint256 id, ISealedRFQAdapter.Engagement memory e, string memory stage)
        internal
        pure
    {
        require(
            e.status == ISealedRFQAdapter.EngagementStatus.Active,
            string.concat(
                "the engagement for tender ",
                vm.toString(id),
                " is in status ",
                vm.toString(uint256(uint8(e.status))),
                " (0 none, 1 active, 2 completed, 3 rejected, 4 disputed, 5 resolved, 6 abandoned) and ",
                stage,
                " needs an active one: award the tender first, or the milestones are already finished"
            )
        );
    }

    // ───────────── helpers ─────────────

    function _load() internal {
        string memory v1 = vm.readFile(_deployment(""));
        string memory v2 = vm.readFile(_deployment("-v2"));

        // The application publishes to V2; V1's registry is a different contract with its own
        // tender ids, and reading `.RFQRegistry` here is exactly the bug this script exists to fix.
        registry = QualifiedRFQRegistryV2(vm.parseJsonAddress(v2, ".QualifiedRFQRegistryV2"));
        adapter = SealedRFQAdapter(vm.parseJsonAddress(v1, ".SealedRFQAdapter"));
        acp = AgenticCommerce(vm.parseJsonAddress(v1, ".AgenticCommerce"));
        attestationLog = AttestationLog(vm.parseJsonAddress(v1, ".AttestationLog"));
        policy = IProcurementPolicy(vm.parseJsonAddress(v1, ".ProcurementPolicy"));

        // V2 deployed three contracts and recorded what it kept under `reused`. Checking the V1
        // file against that list catches the failure that would otherwise be silent: a V1 redeploy
        // that rewrote one file and left V2 bound to the old adapter, which is where the escrow
        // would actually go.
        _same("SealedRFQAdapter", address(adapter), vm.parseJsonAddress(v2, ".reused.SealedRFQAdapter"));
        _same("AttestationLog", address(attestationLog), vm.parseJsonAddress(v2, ".reused.AttestationLog"));
        _same("ProcurementPolicy", address(policy), vm.parseJsonAddress(v2, ".reused.ProcurementPolicy"));
        // AgenticCommerce is not in `reused` because V2 never calls it: it reaches ERC-8183 only
        // through the adapter, so the adapter's own immutable is the authority on which one.
        _same("AgenticCommerce", address(acp), address(adapter.acp()));
        // Constructor arguments, so these are the addresses the escrow moves through whatever a
        // deployment file has been edited to say.
        _same("registry.adapter", address(adapter), address(registry.adapter()));
        _same("registry.attestationLog", address(attestationLog), address(registry.attestationLog()));
        _same("registry.policy", address(policy), address(registry.policy()));

        buyerPk = vm.envUint("BUYER_PK");
        _loadSupplierKeys();
    }

    /// @dev Two bidders, because the live policy's `minRevealedBids` is 2 and a run with one
    ///      revealed bid cannot be awarded at all. A third is available where a third key is, and
    ///      is the only thing `BIDDERS` is for: below two there is nothing to award.
    function _loadSupplierKeys() internal {
        supplierPk[0] = vm.envOr("SUPPLIER_1_PK", uint256(0));
        supplierPk[1] = vm.envOr("SUPPLIER_2_PK", uint256(0));
        supplierPk[2] = vm.envOr("SUPPLIER_3_PK", uint256(0));
        uint256 present;
        while (present < 3 && supplierPk[present] != 0) ++present;

        bidderCount = vm.envOr("BIDDERS", uint256(2));
        require(
            bidderCount >= 2,
            "BIDDERS must be at least 2: the live policy needs 2 revealed bids before any award"
        );
        require(bidderCount <= 3, "BIDDERS must be 2 or 3: there are only three supplier keys");
        require(
            present >= bidderCount,
            string.concat(
                "BIDDERS is ",
                vm.toString(bidderCount),
                " but only ",
                vm.toString(present),
                " SUPPLIER_*_PK keys are set, counting from SUPPLIER_1_PK: set the missing ones or lower BIDDERS"
            )
        );
    }

    function _bidSealed(
        uint256 id,
        uint256 i,
        uint128 deposit,
        uint128 price,
        uint32 delivery,
        bytes32 proposal
    ) internal {
        address bidder = vm.addr(supplierPk[i]);
        bytes32 h = registry.computeCommitment(id, bidder, price, delivery, proposal, _salt(i, id));
        (uint8 v, bytes32 r, bytes32 s) = _permit(supplierPk[i], address(registry), deposit);
        vm.startBroadcast(supplierPk[i]);
        registry.commitBidWithPermit(id, h, block.timestamp + 1 hours, v, r, s);
        vm.stopBroadcast();
    }

    /// @dev An open tender has no permit variant, because there is no commitment to bundle the
    ///      approval with: the permit is its own transaction and the bid follows it.
    function _bidInTheClear(
        uint256 id,
        uint256 i,
        uint128 deposit,
        uint128 price,
        uint32 delivery,
        bytes32 proposal
    ) internal {
        (uint8 v, bytes32 r, bytes32 s) = _permit(supplierPk[i], address(registry), deposit);
        vm.startBroadcast(supplierPk[i]);
        IERC20Permit(address(usdc))
            .permit(vm.addr(supplierPk[i]), address(registry), deposit, block.timestamp + 1 hours, v, r, s);
        registry.placeOpenBid(id, price, delivery, proposal);
        vm.stopBroadcast();
    }

    /// @dev Refunds the losers. Permissionless, and skipped for any deposit the chain already
    ///      settled, so re-running the award stage cannot refund twice.
    function _settleLosers(uint256 id, address winner) internal {
        for (uint256 i; i < bidderCount; ++i) {
            address bidder = vm.addr(supplierPk[i]);
            if (bidder == winner) continue;
            IRFQRegistry.DepositState state = registry.getBid(id, bidder).deposit;
            if (state != IRFQRegistry.DepositState.Held) {
                console2.log("  deposit already settled, left alone:", bidder, uint8(state));
                continue;
            }
            vm.startBroadcast(vm.envUint("ADMIN_PK"));
            registry.settleDeposit(id, bidder);
            vm.stopBroadcast();
            console2.log("  deposit settled:", bidder);
        }
    }

    /// @dev The cheapest revealed bid among the keys this run controls, which is the award this
    ///      script can justify: it placed those bids and knows what they say.
    function _cheapestRevealed(uint256 id) internal view returns (address winner, uint128 price) {
        for (uint256 i; i < bidderCount; ++i) {
            address bidder = vm.addr(supplierPk[i]);
            IRFQRegistry.Bid memory b = registry.getBid(id, bidder);
            if (!b.revealed) continue;
            if (winner == address(0) || b.price < price) {
                winner = bidder;
                price = b.price;
            }
        }
    }

    /// @dev Both of these ask whether a stage's work is already on the chain, which is a
    ///      different question from whether the stage could run now: a run resumed after a window
    ///      closed has nothing left to do and should say so rather than stop the sequence.
    function _allBidsPlaced(uint256 id) internal view returns (bool) {
        for (uint256 i; i < bidderCount; ++i) {
            if (registry.getBid(id, vm.addr(supplierPk[i])).deposit == IRFQRegistry.DepositState.None) {
                return false;
            }
        }
        return true;
    }

    /// @dev False when nothing was committed at all, so an empty tender still reports the phase
    ///      problem that is the real reason there is nothing to reveal.
    function _allRevealed(uint256 id) internal view returns (bool) {
        uint256 committed;
        for (uint256 i; i < bidderCount; ++i) {
            IRFQRegistry.Bid memory b = registry.getBid(id, vm.addr(supplierPk[i]));
            if (b.commitHash == bytes32(0)) continue;
            ++committed;
            if (!b.revealed) return false;
        }
        return committed > 0;
    }

    function _finished(uint256 id, ISealedRFQAdapter.Engagement memory e) internal pure returns (bool) {
        if (e.status != ISealedRFQAdapter.EngagementStatus.Completed) return false;
        console2.log("  nothing to do: every milestone of tender", id, "is already settled");
        return true;
    }

    function _keyIndexOf(address who) internal view returns (uint256) {
        for (uint256 i; i < bidderCount; ++i) {
            if (vm.addr(supplierPk[i]) == who) return i;
        }
        return type(uint256).max;
    }

    function _bidders() internal view returns (address[] memory who) {
        who = new address[](bidderCount);
        for (uint256 i; i < bidderCount; ++i) {
            who[i] = vm.addr(supplierPk[i]);
        }
    }

    function _one(address who) internal pure returns (address[] memory out) {
        out = new address[](1);
        out[0] = who;
    }

    function _rfq(uint256 id) internal view returns (IRFQRegistry.RFQ memory r) {
        r = registry.getRFQ(id);
        require(
            r.buyer != address(0),
            string.concat(
                "RFQ ",
                vm.toString(id),
                " does not exist on the V2 registry at ",
                vm.toString(address(registry)),
                ", which holds ",
                vm.toString(registry.rfqCount()),
                " tenders: check RFQ_ID, and that the tender was published to V2 rather than V1"
            )
        );
    }

    function _engagement(uint256 id) internal view returns (ISealedRFQAdapter.Engagement memory) {
        return adapter.getEngagement(id);
    }

    /// @dev The V2 evaluator is the key bound in Concordium CIS-8, which is what makes the agent's
    ///      badge claim true; the V1 evaluator also holds EVALUATOR on the shared log, so it is
    ///      the fallback for a deployment where the Concordium binding was never set up.
    function _evaluatorPk() internal view returns (uint256 pk) {
        pk = vm.envOr("CCD_EVALUATOR_PK", uint256(0));
        if (pk == 0) pk = vm.envUint("EVALUATOR_PK");
        require(
            attestationLog.hasRole(Roles.EVALUATOR, vm.addr(pk)),
            string.concat(
                vm.toString(vm.addr(pk)),
                " does not hold EVALUATOR on the attestation log at ",
                vm.toString(address(attestationLog)),
                ", so it cannot anchor the award recommendation the award is checked against:",
                " grant it with script/ConfigureV2.s.sol"
            )
        );
    }

    function _price(uint256 i, uint128 budget) internal view returns (uint128) {
        return uint128((uint256(budget) * priceBps[i]) / 10_000);
    }

    function _delivery(uint256 i, uint32 window) internal view returns (uint32) {
        return uint32((uint256(window) * deliveryFractionBps[i]) / 10_000);
    }

    /// @dev Client-side salt (never prevrandao). Derived from the supplier's own key, so only that
    ///      key can reveal the bid it committed.
    function _salt(uint256 i, uint256 id) internal view returns (bytes32) {
        return keccak256(abi.encode("sealedrfq.salt", supplierPk[i], id));
    }

    /// @dev Stands in for the proposal document an RFP demands. Deterministic, so commit and
    ///      reveal hash the same thing without either stage storing it anywhere.
    function _proposal(uint256 id, address bidder) internal pure returns (bytes32) {
        return sha256(abi.encodePacked("sealedrfq.v2-lifecycle.proposal", id, bidder));
    }

    function _permit(uint256 pk, address spender, uint256 value)
        internal
        view
        returns (uint8, bytes32, bytes32)
    {
        address owner = vm.addr(pk);
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"
                ),
                owner,
                spender,
                value,
                IERC20Permit(address(usdc)).nonces(owner),
                block.timestamp + 1 hours
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", IERC20Permit(address(usdc)).DOMAIN_SEPARATOR(), structHash)
        );
        return vm.sign(pk, digest);
    }

    /// @dev Keys in sorted order, no whitespace: already RFC 8785 canonical for these values.
    function _memo(uint256 id, string memory kind, address bidder, string memory rationale)
        internal
        pure
        returns (string memory)
    {
        return string.concat(
            '{"bidder":"',
            vm.toString(bidder),
            '","kind":"',
            kind,
            '","rationale":"',
            rationale,
            '","rfqId":"',
            vm.toString(id),
            '","schema":"sealedrfq.demo-memo.v0"}'
        );
    }

    function _same(string memory what, address fromV1, address expected) internal pure {
        require(
            fromV1 == expected,
            string.concat(
                "deployment files disagree about ",
                what,
                ": ",
                vm.toString(fromV1),
                " against ",
                vm.toString(expected),
                ". One of them is stale; fix it before spending anything"
            )
        );
    }

    function _phaseName(IRFQRegistry.Phase p) internal pure returns (string memory) {
        if (p == IRFQRegistry.Phase.Bidding) return "Bidding";
        if (p == IRFQRegistry.Phase.Reveal) return "Reveal";
        if (p == IRFQRegistry.Phase.Award) return "Award";
        if (p == IRFQRegistry.Phase.Awarded) return "Awarded";
        if (p == IRFQRegistry.Phase.NoAward) return "NoAward";
        if (p == IRFQRegistry.Phase.Cancelled) return "Cancelled";
        return "None";
    }

    // ───────────── run state ─────────────

    function _deployment(string memory suffix) internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), suffix, ".json");
    }

    function _statePath() internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/deployments/v2-demo-", vm.toString(block.chainid), ".json");
    }

    /// @dev Written once per tender with every key the run will ever set, so later stages update
    ///      keys in place and leave the rest — including the transaction hashes the wrapper records
    ///      — intact across a resumed run.
    function _initState(uint256 id) internal {
        string memory path = _statePath();
        if (vm.isFile(path)) {
            string memory existing = vm.readFile(path);
            if (vm.keyExistsJson(existing, ".rfqId") && vm.parseJsonUint(existing, ".rfqId") == id) return;
        }
        string memory k = "v2demo";
        vm.serializeUint(k, "rfqId", id);
        vm.serializeAddress(k, "registry", address(registry));
        vm.serializeAddress(k, "adapter", address(adapter));
        vm.serializeUint(k, "bidders", bidderCount);
        vm.serializeBool(k, "requiresConcordium", registry.requiresConcordium(id));
        vm.serializeUint(k, "bidMode", uint8(registry.getRFQ(id).bidMode));
        vm.serializeUint(k, "milestones", registry.milestoneBps(id).length);
        vm.serializeAddress(k, "winner", address(0));
        vm.serializeUint(k, "awardPrice", 0);
        vm.serializeBytes32(k, "rubricHash", bytes32(0));
        vm.serializeBytes32(k, "awardMemoHash", bytes32(0));
        vm.serializeString(k, "awardMemo", "");
        vm.serializeString(k, "stage", "");
        // Chain time. Everything else in this file is measured against block.timestamp, and a file
        // mixing the two would be unreadable afterwards — which is the whole point of writing it.
        string memory json = vm.serializeUint(k, "updatedAt", 0);
        vm.writeJson(json, path);
    }

    function _stamp(uint256 id, string memory stage) internal {
        _initState(id);
        _put("stage", string.concat('"', stage, '"'));
        _put("updatedAt", vm.toString(block.timestamp));
    }

    function _put(string memory key, string memory jsonValue) internal {
        vm.writeJson(jsonValue, _statePath(), string.concat(".", key));
    }
}
