"use client";

import { chain } from "@/lib/chain";
import { describeTxError } from "@/lib/txError";
import { useCallback, useState } from "react";
import type { Hex } from "viem";
import { useAccount, useConfig, useConnect, useSwitchChain, useWriteContract } from "wagmi";
import { waitForTransactionReceipt } from "wagmi/actions";

/**
 * Sending one transaction and saying what happened, for every write surface in this application.
 *
 * WHY THIS IS ITS OWN MODULE. It began inside `AwardControls.tsx`, whose own docstring argues that
 * the four tender transactions belong in one file because they share exactly one thing and it is
 * the thing that is easy to get wrong once per file: a write has to reach the right chain from the
 * right account, and every failure along the way has to arrive as a sentence rather than as a viem
 * error. The engagement surface then needed nine more transactions with the same requirement, and
 * at that point the argument points one level up — two copies of this would be two places where a
 * reverted receipt could come to be read as a success, and only one of them would be under test.
 *
 * WHAT STAYS WITH EACH CONTROL is everything that is not alike: who may send it, what it needs, and
 * what it does to whose money. This module knows about wallets and receipts and nothing about
 * tenders.
 */

export type SendState = {
  busy: boolean;
  /** The last thing that happened, as a sentence. Never a raw error. */
  message: string | null;
  /** A confirmed transaction, for the explorer link the caller renders. */
  hash: Hex | null;
};

const IDLE: SendState = { busy: false, message: null, hash: null };

/**
 * Send one transaction and report what happened in words.
 *
 * THE RECEIPT IS AWAITED AND ITS STATUS IS CHECKED. `writeContractAsync` resolving means the
 * wallet accepted the transaction, not that the chain did: a reverted transaction resolves with a
 * hash and a `status` of "reverted". Treating the hash as success is how a surface comes to tell a
 * buyer their tender is awarded when the registry threw `EvaluationNotAttested` — which is exactly
 * the failure the seeded fixture hit against `settleDeposit` and `WrongPhase`.
 *
 * `describeTxError` is reached only for a throw, never for a reverted receipt. Its job is decoding
 * a custom error out of a revert the RPC reported at simulation; a receipt that came back reverted
 * carries no reason the wallet gave us, so the honest sentence names the transaction and sends the
 * reader to it rather than guessing why.
 */
export function useSend() {
  const config = useConfig();
  const { isConnected, chainId: walletChain } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const [state, setState] = useState<SendState>(IDLE);

  const send = useCallback(
    async (
      request: Parameters<typeof writeContractAsync>[0],
      /**
       * What to say once the chain has accepted it.
       *
       * ASYNC IS PERMITTED, so a caller can write a record back before reporting success — the
       * award closing its staged decision is the case. It runs only after the receipt confirms,
       * never on a revert, and anything it throws is reported as the unknown-receipt state below
       * rather than as a failed transaction, because by then the transaction has succeeded.
       */
      done: (hash: Hex) => string | Promise<string>,
    ) => {
      setState({ busy: true, message: null, hash: null });
      let hash: Hex;
      try {
        hash = await writeContractAsync(request);
      } catch (e) {
        setState({ busy: false, message: describeTxError(e), hash: null });
        return;
      }
      try {
        const receipt = await waitForTransactionReceipt(config, {
          hash,
          chainId: chain.id as never,
        });
        if (receipt.status === "reverted") {
          setState({
            busy: false,
            hash,
            message:
              "The chain rejected that transaction. It was sent and it cost gas, and nothing it " +
              "would have changed has changed. The transaction's own trace says why; this page " +
              "will not guess.",
          });
          return;
        }
        setState({ busy: false, message: await done(hash), hash });
      } catch {
        // THE TRANSACTION WAS SENT. Whatever happened to our reading of the receipt, it is on its
        // way or already in a block, and telling the reader it failed would be worse than saying
        // we do not know: the one action they must not take is sending it again.
        setState({
          busy: false,
          hash,
          message:
            "The transaction was sent but its receipt could not be read, so whether the chain " +
            "accepted it is not known here. Do not send it again — reload this page in a moment, " +
            "or follow the hash to the explorer.",
        });
      }
    },
    [config, writeContractAsync],
  );

  /** The wallet problems a server cannot see, each said as itself. */
  const walletBlocked: string | null = !isConnected
    ? "connect"
    : walletChain !== chain.id
      ? "network"
      : null;

  return { state, send, walletBlocked };
}

/**
 * The wallet prompt every control shares: connect, or come to the right network.
 *
 * IT CALLS THE HOOKS RATHER THAN TAKING THEM AS PROPS. Passing `connect` down typed as
 * `ReturnType<typeof useConnect>["connect"]` erases the config's chain union, so the narrowed
 * `chainId` wagmi derives from `lib/wagmi.ts` no longer matches and every caller fails to compile.
 * Calling the hook here keeps the inference where wagmi put it, and costs nothing: this is a client
 * component either way and the hooks read the same provider.
 */
export function WalletGate({ blocked }: { blocked: string }) {
  const { connect, connectors } = useConnect();
  const { switchChain } = useSwitchChain();

  if (blocked === "connect") {
    return (
      <div className="panel-body">
        {connectors.map((c) => (
          <button
            key={c.uid}
            type="button"
            className="btn"
            onClick={() => connect({ connector: c })}
          >
            Connect {c.name}
          </button>
        ))}
        <span className="under-button">
          This transaction is signed by you and sent from your own wallet. Nothing is sent on your
          behalf, and no key this application holds could send it.
        </span>
      </div>
    );
  }
  return (
    <div className="panel-body">
      <button type="button" className="btn" onClick={() => switchChain({ chainId: chain.id })}>
        Switch to {chain.name}
      </button>
      <span className="under-button">
        Your wallet is on another network. The tender lives on {chain.name} and a transaction sent
        anywhere else would reach a different contract or none at all.
      </span>
    </div>
  );
}

/** What happened, once something has. Rendered identically by every control. */
export function Outcome({ state }: { state: SendState }) {
  if (!state.message) return null;
  return (
    <div className="note">
      {state.message}
      {state.hash && (
        <>
          {" "}
          <span className="mono">{state.hash}</span>
        </>
      )}
    </div>
  );
}

/**
 * The address a control was told to expect, against the one that is connected.
 *
 * NULL MEANS "NOTHING TO SAY", AND THAT INCLUDES A WALLET THAT IS NOT CONNECTED YET — the gate
 * above handles that case and this must not pre-empt it with a complaint about an address nobody
 * has offered. Compared case-insensitively because a wallet may hand back either spelling and
 * EIP-55 checksumming is not what a contract compares.
 */
export function wrongAccount(connected: string | undefined, expected: string): string | null {
  if (connected === undefined) return null;
  return connected.toLowerCase() === expected.toLowerCase() ? null : connected;
}
