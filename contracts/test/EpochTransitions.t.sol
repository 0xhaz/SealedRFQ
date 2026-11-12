// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ConcordiumEpochRegistry} from "../src/concordium/ConcordiumEpochRegistry.sol";

/// @notice Reward period boundaries, where a certificate and the chain's clock disagree about
///         which committee is in force.
///
/// `verifyCertificate` reads two different periods: `requireFresh` asks about the period the
/// *clock* is in, and the committee lookup asks about the period the *certificate* is in. For most
/// of a period those are the same number and nothing distinguishes them. The suites below put the
/// two apart deliberately, which is the only way to find out whether both are being consulted.
///
/// The real mainnet fixture is reused with a shorter reward period, because the quorum signature
/// commits to the block hash, round and epoch and to nothing about period length. Epoch 5865 is
/// the *last* epoch of period 837 when a period is 7 epochs, and the *first* epoch of period 1173
/// when a period is 5, so one signature reaches both sides of a boundary.
abstract contract TransitionFixture is Test {
    ConcordiumEpochRegistry reg;

    bytes32 blockHash;
    uint64 round;
    uint64 epoch;
    bytes members;
    bytes signerBits;
    bytes signature;
    bytes32 membersHash;
    uint128 totalStake;
    uint64 eraMs;

    uint32 constant EPOCH_MS = 3_600_000;
    uint32 constant MAX_AGE = 2;

    function deployWith(uint32 rewardPeriodEpochs) internal {
        string memory qc = vm.readFile("test/fixtures/concordium-qc.json");
        blockHash = vm.parseJsonBytes32(qc, ".blockHash");
        round = uint64(vm.parseJsonUint(qc, ".round"));
        epoch = uint64(vm.parseJsonUint(qc, ".epoch"));
        members = vm.parseJsonBytes(qc, ".members");
        signerBits = vm.parseJsonBytes(qc, ".signerBits");
        signature = vm.parseJsonBytes(qc, ".signature");
        membersHash = vm.parseJsonBytes32(qc, ".membersHash");
        totalStake = uint128(vm.parseJsonUint(qc, ".totalStake"));
        eraMs = uint64(vm.parseJsonUint(qc, ".eraGenesisMs"));

        reg = new ConcordiumEpochRegistry(
            vm.parseJsonBytes32(qc, ".genesis"),
            eraMs,
            EPOCH_MS,
            rewardPeriodEpochs,
            MAX_AGE,
            vm.parseJsonBytes(vm.readFile("test/fixtures/bls-concordium.json"), ".negG2Generator"),
            1,
            address(this)
        );
    }

    /// Put the chain clock inside `atEpoch`, a minute in so nothing lands on a boundary instant.
    function warpToEpoch(uint64 atEpoch) internal {
        vm.warp((uint256(eraMs) + uint256(atEpoch) * EPOCH_MS) / 1000 + 60);
    }

    function verify() internal view returns (bool) {
        return reg.verifyCertificate(blockHash, round, epoch, members, signerBits, signature);
    }

    /// A placeholder for a period whose real committee this fixture does not carry. Only its
    /// presence matters to the tests that use it; no certificate is verified against it.
    function registerPlaceholder(uint64 period) internal {
        reg.proposeCommittee(period, keccak256(abi.encode("placeholder", period)), 1);
    }
}

/// @notice A certificate signed under one period's committee, verified while the clock is in the
///         next. A 7-epoch reward period puts the fixture's epoch 5865 at the end of period 837.
contract CertificateFromThePreviousPeriodTest is TransitionFixture {
    uint32 constant RPE = 7;
    uint64 constant CERT_PERIOD = 837; // 5865 / 7
    uint64 constant NEXT_PERIOD = 838;

    function setUp() public {
        deployWith(RPE);
        assertEq(epoch / RPE, CERT_PERIOD, "fixture epoch is not the last of its period");
        assertEq((epoch + 1) / RPE, NEXT_PERIOD, "the next epoch is not in the next period");
    }

    /// The case that happens every reward period and that a happy-path test never reaches: the
    /// committee rolled over while a certificate was in flight. Both committees have to be held,
    /// and the certificate has to be checked against its own rather than against the current one.
    function test_verifiesAcrossARewardPeriodBoundary() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        registerPlaceholder(NEXT_PERIOD);
        warpToEpoch(epoch + 1);

        assertEq(reg.currentPeriod(), NEXT_PERIOD);
        assertTrue(reg.isFresh(), "the clock's period is registered, so the gate is open");
        assertTrue(verify(), "a certificate from the previous period must verify against it");
    }

    /// Still true at the far edge of the age bound, two epochs and a period boundary away.
    function test_verifiesAtTheAgeBoundAcrossTheBoundary() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        registerPlaceholder(NEXT_PERIOD);
        warpToEpoch(epoch + MAX_AGE);
        assertEq(reg.currentPeriod(), NEXT_PERIOD);
        assertTrue(verify());
    }

    /// The certificate's age is bounded in epochs, so crossing a boundary does not extend it.
    function test_theBoundaryDoesNotExtendTheAgeBound() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        registerPlaceholder(NEXT_PERIOD);
        warpToEpoch(epoch + MAX_AGE + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ConcordiumEpochRegistry.CertificateTooOld.selector, epoch, epoch + MAX_AGE + 1
            )
        );
        verify();
    }

    /// Written to check the diagnostic, which was wrong.
    ///
    /// With the clock's period registered and the certificate's missing, `requireFresh` passes and
    /// the committee lookup fails. The old revert reported `StaleRegistry(currentPeriod,
    /// latestPeriod)` — two numbers that are both the *present* period, so an operator reading it
    /// saw a complaint about a period that was registered and nothing about the one that was not.
    /// Fail-closed was correct here; the explanation was not, and an unexplained refusal is
    /// indistinguishable from a broken contract.
    function test_namesTheCertificatesPeriodWhenThatCommitteeIsMissing() public {
        registerPlaceholder(NEXT_PERIOD);
        warpToEpoch(epoch + 1);
        assertTrue(reg.isFresh(), "the clock's period is registered");

        vm.expectRevert(
            abi.encodeWithSelector(ConcordiumEpochRegistry.NoCommitteeForEpoch.selector, epoch, CERT_PERIOD)
        );
        verify();
    }

    /// The converse, and the one that matters for the fail-closed property: holding the
    /// certificate's own committee must not open the gate when the clock's period is unregistered.
    /// Otherwise a registry that stopped updating would keep answering from the last committee it
    /// happened to hold.
    function test_theCertificatesOwnCommitteeDoesNotOpenAStaleGate() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        warpToEpoch(epoch + 1);

        assertFalse(reg.isFresh());
        assertEq(reg.periodsBehind(), 1);
        vm.expectRevert(
            abi.encodeWithSelector(ConcordiumEpochRegistry.StaleRegistry.selector, NEXT_PERIOD, CERT_PERIOD)
        );
        verify();
    }

    /// A proof produced under one committee and offered against the next one's members.
    ///
    /// The committee is stored as a hash, so supplying the wrong period's members is caught before
    /// any pairing happens. Worth pinning because the submitter chooses these bytes, and the
    /// failure it prevents — verifying a genuine signature against a committee that did not make
    /// it — is the one that would let a rolled-over committee be ignored.
    function test_refusesTheWrongPeriodsMembers() public {
        // Period 838's committee is registered under the *certificate's* period, as a swap would
        // look. The members the certificate needs no longer hash to what is stored.
        registerPlaceholder(CERT_PERIOD);
        registerPlaceholder(NEXT_PERIOD);
        warpToEpoch(epoch + 1);
        vm.expectRevert(ConcordiumEpochRegistry.CommitteeMismatch.selector);
        verify();
    }
}

/// @notice The other direction: a certificate from the period the clock has not reached yet.
///
/// A 5-epoch reward period makes the fixture's epoch 5865 the first of period 1173, so with one
/// epoch of permitted skew the clock can still be in 1172 when the certificate arrives. This is
/// what a boundary looks like when Arc's derived clock trails Concordium slightly.
contract CertificateFromTheNextPeriodTest is TransitionFixture {
    uint32 constant RPE = 5;
    uint64 constant CERT_PERIOD = 1173; // 5865 / 5, exactly
    uint64 constant CLOCK_PERIOD = 1172;

    function setUp() public {
        deployWith(RPE);
        assertEq(epoch / RPE, CERT_PERIOD, "fixture epoch is not the first of its period");
        assertEq((epoch - 1) / RPE, CLOCK_PERIOD);
    }

    function test_verifiesWithinTheOneEpochOfSkewAcrossABoundary() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        registerPlaceholder(CLOCK_PERIOD);
        warpToEpoch(epoch - 1);

        assertEq(reg.currentPeriod(), CLOCK_PERIOD);
        assertEq(reg.currentEpoch(), epoch - 1);
        assertTrue(verify(), "one epoch of skew is tolerated, boundary or not");
    }

    /// Both periods are needed, and the clock's one is not optional just because the certificate
    /// is from the future side of the boundary.
    function test_refusesWhenTheClocksPeriodIsUnregistered() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        warpToEpoch(epoch - 1);
        vm.expectRevert(
            abi.encodeWithSelector(ConcordiumEpochRegistry.StaleRegistry.selector, CLOCK_PERIOD, CERT_PERIOD)
        );
        verify();
    }

    /// Beyond the one epoch of tolerance it is a certificate from a period that has not happened.
    function test_refusesTwoEpochsOfSkew() public {
        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        registerPlaceholder(CLOCK_PERIOD);
        warpToEpoch(epoch - 2);
        vm.expectRevert(
            abi.encodeWithSelector(
                ConcordiumEpochRegistry.CertificateFromTheFuture.selector, epoch, epoch - 2
            )
        );
        verify();
    }
}

/// @notice A registry that falls behind and then catches up, over several periods.
contract RegistryCatchUpTest is TransitionFixture {
    uint32 constant RPE = 7;
    uint64 constant CERT_PERIOD = 837;

    function setUp() public {
        deployWith(RPE);
    }

    /// `latestPeriod` tracks the highest period registered, so filling an *older* gap must not
    /// move it backwards and must not make the registry read fresh when it is not.
    function test_backfillingAnOldPeriodDoesNotMakeTheRegistryLookCurrent() public {
        warpToEpoch(epoch + 3 * RPE);
        uint64 nowPeriod = reg.currentPeriod();
        assertEq(nowPeriod, CERT_PERIOD + 3);

        reg.proposeCommittee(CERT_PERIOD, membersHash, totalStake);
        assertEq(reg.latestPeriod(), CERT_PERIOD);
        assertEq(reg.periodsBehind(), 3);
        assertFalse(reg.isFresh(), "an old period was registered, not the current one");

        registerPlaceholder(nowPeriod);
        assertEq(reg.latestPeriod(), nowPeriod);
        assertEq(reg.periodsBehind(), 0);
        assertTrue(reg.isFresh());

        // Now current, but the three-period-old certificate is still refused on its own age.
        vm.expectRevert(
            abi.encodeWithSelector(
                ConcordiumEpochRegistry.CertificateTooOld.selector, epoch, reg.currentEpoch()
            )
        );
        verify();
    }

    /// Registering a period the clock has not reached is allowed and does not open the gate early.
    function test_registeringAheadDoesNotOpenTheGateEarly() public {
        warpToEpoch(epoch);
        registerPlaceholder(CERT_PERIOD + 1);
        assertEq(reg.latestPeriod(), CERT_PERIOD + 1);
        assertEq(reg.periodsBehind(), 0, "the clock is not behind the latest registered period");
        assertFalse(reg.isFresh(), "the clock's own period is still unregistered");
        vm.expectRevert(
            abi.encodeWithSelector(
                ConcordiumEpochRegistry.StaleRegistry.selector, CERT_PERIOD, CERT_PERIOD + 1
            )
        );
        reg.requireFresh();
    }
}
