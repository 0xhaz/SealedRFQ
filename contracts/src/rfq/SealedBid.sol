// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BidDeposit} from "./BidDeposit.sol";

/// @title SealedBid
/// @notice Commit-reveal sealed bids. During Bidding a supplier posts only
///         `computeCommitment(rfqId, bidder, price, deliverySeconds, salt)` plus the deposit, so no
///         price is visible on-chain until the reveal window. The salt is generated client-side
///         (never `block.prevrandao`, which is 0 on Arc). A bid that is not revealed in time forfeits
///         its deposit.
abstract contract SealedBid is BidDeposit {
    function computeCommitment(
        uint256 rfqId,
        address bidder,
        uint128 price,
        uint32 deliverySeconds,
        bytes32 proposalHash,
        bytes32 salt
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                address(this), block.chainid, rfqId, bidder, price, deliverySeconds, proposalHash, salt
            )
        );
    }

    function commitBid(uint256 rfqId, bytes32 commitHash) external nonReentrant {
        _commit(rfqId, commitHash);
    }

    function commitBidWithPermit(
        uint256 rfqId,
        bytes32 commitHash,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        _permit(_rfq(rfqId).depositAmount, deadline, v, r, s);
        _commit(rfqId, commitHash);
    }

    /// @notice Reveal a committed bid. Only the bidder can reveal, only in the reveal window.
    /// @dev `proposalHash` is bound into the commitment, so an RFP proposal cannot be rewritten
    ///      after seeing the competition any more than the price can.
    function revealBid(
        uint256 rfqId,
        uint128 price,
        uint32 deliverySeconds,
        bytes32 proposalHash,
        bytes32 salt
    ) external {
        RFQ storage r = _rfq(rfqId);
        _requirePhase(r, Phase.Reveal);
        Bid storage b = _bids[rfqId][msg.sender];
        if (b.commitHash == bytes32(0)) revert NoCommitment(msg.sender);
        if (b.revealed) revert AlreadyRevealed(msg.sender);
        if (price == 0) revert ZeroPrice();
        if (r.requiresProposal && proposalHash == bytes32(0)) revert ProposalRequired();
        if (computeCommitment(rfqId, msg.sender, price, deliverySeconds, proposalHash, salt) != b.commitHash)
        {
            revert CommitmentMismatch();
        }

        b.revealed = true;
        b.price = price;
        b.deliverySeconds = deliverySeconds;
        b.proposalHash = proposalHash;
        r.revealCount++;
        _trackCheapest(r, price);
        emit BidRevealed(rfqId, msg.sender, price, deliverySeconds, proposalHash);
    }

    /**
     * @notice Bid on an open tender, in the clear.
     * @dev The whole of the difference between the two modes. There is no commitment and nothing to
     *      reveal later: the price is public the moment it is placed, which is what makes an open
     *      tender open and what costs it the integrity claim a sealed one carries. A bidder may
     *      improve their own bid while bidding is open — that is the point of an open auction — and
     *      the deposit is taken once, exactly as `_commit` does.
     */
    function placeOpenBid(uint256 rfqId, uint128 price, uint32 deliverySeconds, bytes32 proposalHash)
        external
        nonReentrant
    {
        RFQ storage r = _rfq(rfqId);
        if (r.bidMode != BidMode.Open) revert WrongBidMode();
        _requirePhase(r, Phase.Bidding);
        if (price == 0) revert ZeroPrice();
        if (r.requiresProposal && proposalHash == bytes32(0)) revert ProposalRequired();
        _screenBidder(r, rfqId);

        Bid storage b = _bids[rfqId][msg.sender];
        if (b.deposit == DepositState.None) {
            b.deposit = DepositState.Held;
            r.commitCount++;
            r.revealCount++;
            _takeDeposit(r, msg.sender);
        }
        b.price = price;
        b.deliverySeconds = deliverySeconds;
        b.proposalHash = proposalHash;
        b.revealed = true;
        _trackCheapest(r, price);
        emit BidPlaced(rfqId, msg.sender, price, deliverySeconds, proposalHash, r.depositAmount);
    }

    /**
     * @dev The two cheapest revealed prices, updated in place as bids arrive.
     *
     * Bids live in a mapping and this contract refuses to loop over bidders anywhere, so the
     * cheapest alternative to a winner has to be known by the time it is needed rather than
     * searched for afterwards. Used to measure what a default actually costs the buyer.
     *
     * A bidder improving their own open bid can only lower these, never raise them, so the figure
     * stays a floor on what re-procuring would have cost.
     */
    function _trackCheapest(RFQ storage r, uint128 price) internal {
        if (r.lowestRevealed == 0 || price < r.lowestRevealed) {
            r.secondLowestRevealed = r.lowestRevealed;
            r.lowestRevealed = price;
        } else if (r.secondLowestRevealed == 0 || price < r.secondLowestRevealed) {
            r.secondLowestRevealed = price;
        }
    }

    /// @dev Who may bid at all: not the buyer, invited if invite-only, qualified if required.
    /// @dev `virtual` so a V2 registry can tighten it. The deployed V1 contracts are immutable and
    ///      unaffected: this only changes what a future deployment can inherit. The checks here are
    ///      the floor, and an override is expected to add to them rather than replace them.
    function _screenBidder(RFQ storage r, uint256 rfqId) internal view virtual {
        if (msg.sender == r.buyer) revert BuyerCannotBid();
        if (r.inviteOnly && !_invited[rfqId][msg.sender]) revert NotInvited(msg.sender);
        if (
            r.requiresQualification
                && (address(qualifier) == address(0) || !qualifier.isQualified(msg.sender))
        ) {
            revert NotQualified(msg.sender);
        }
    }

    /// @dev Re-committing before the deadline replaces the hash without a second deposit.
    function _commit(uint256 rfqId, bytes32 commitHash) internal {
        RFQ storage r = _rfq(rfqId);
        if (r.bidMode != BidMode.Sealed) revert WrongBidMode();
        _requirePhase(r, Phase.Bidding);
        if (commitHash == bytes32(0)) revert CommitmentMismatch();
        _screenBidder(r, rfqId);

        Bid storage b = _bids[rfqId][msg.sender];
        if (b.deposit == DepositState.None) {
            b.deposit = DepositState.Held;
            r.commitCount++;
            _takeDeposit(r, msg.sender);
        }
        b.commitHash = commitHash;
        emit BidCommitted(rfqId, msg.sender, commitHash, r.depositAmount);
    }
}
