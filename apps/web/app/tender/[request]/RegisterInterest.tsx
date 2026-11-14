"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type RegisterResult, registerInterestAction } from "./actions";

/**
 * The control that puts a company on an open tender — the one thing a stranger reading this notice
 * can actually do.
 *
 * ONE BUTTON FOR BOTH VISITOR STATES, which is the decision worth reading before changing it. The
 * notice is a public page, so the reader may have no session at all; `signedIn` says which of the
 * two the server believes, and the label is the only thing that changes. A visitor with no session
 * is sent to sign in and brought back to this notice, where the button then registers them. The
 * alternative — two surfaces, one of which says "go to the application and do it there" — is the
 * sentence this control exists to replace, because there was no "there".
 *
 * `signedIn` IS A LABEL AND NOT A GATE. The action resolves the session itself and ignores
 * everything this component sends except the tender id, so a visitor who tampers with the prop gets
 * the same two outcomes in the same order. The reason to pass it at all is that a button reading
 * "Register this company" is a lie to somebody who will be bounced to a sign-in page by it.
 *
 * WHY A CLIENT COMPONENT RATHER THAN A `<form action={…}>` ON THE PAGE ITSELF. Two reasons, and the
 * second is the one that would not be guessed. The first is that the three outcomes — registered,
 * already registered, refused — are sentences a reader needs beside the button rather than a
 * navigation. The second is that `test/publicTenderSurface.test.ts` forbids the notice page from
 * giving `href`, `src`, `action`, `formAction` or `dangerouslySetInnerHTML` a dynamic value at all,
 * on the argument that an unauthenticated page rendering buyer-authored prose should have no
 * attribute of that family taking an expression. A form on the page would need `action={…}`. Keeping
 * the action behind a component prop leaves that rule intact and does not weaken it: this file is
 * not that page, and it renders no buyer-authored text.
 *
 * NO REFUSAL IS COMPOSED HERE. Every sentence a reader sees on a failure is the data layer's own —
 * `registerInterest`'s one shared refusal for an invite-only tender, an unpublished one and one that
 * does not exist, and its separate sentence for a buyer looking at its own tender. A sentence
 * written here would be a second account of a rule whose whole design is that three of its four
 * states are indistinguishable, and this component cannot tell which state it is in.
 */
export function RegisterInterest({
  requestId,
  signedIn,
}: {
  requestId: string;
  signedIn: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RegisterResult | null>(null);

  async function run() {
    setBusy(true);
    setResult(null);
    try {
      const r = await registerInterestAction(requestId);
      setResult(r);
      /*
       * The action revalidates this path, so the server has already re-rendered the page by the time
       * this resolves. `refresh` is here for the case the revalidation and this component disagree —
       * a second click after a success — so the panel the page draws is what a reader ends on rather
       * than this component's memory of one request.
       */
      if (r.ok) router.refresh();
    } catch {
      // A thrown action is a transport or deployment failure rather than a refusal: the action
      // returns its refusals. "Failed to find Server Action" after a redeploy is the realistic one,
      // and a retry is what fixes it.
      setResult({ ok: false, error: "that could not be sent. Try again." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="btn-primary" disabled={busy} onClick={run}>
        {busy
          ? "Registering…"
          : signedIn
            ? "Register this company for the documents"
            : "Sign in to register this company"}
      </button>
      <span className="under-button">
        {signedIn
          ? "Registers the organisation you are signed in as. There is no acceptance step: you are a participant from that moment, and your company's name is on this tender's participant list."
          : "You need an account and an organisation to act for. Signing in brings you back to this notice."}
      </span>
      {result?.ok === true && (
        <div className="note">
          {result.registered
            ? "Registered. Your company is a participant on this tender, and the documents and the clarification register are now served to it inside the application."
            : "Your company was already a participant on this tender, so nothing changed. The documents are served to it inside the application."}
        </div>
      )}
      {result?.ok === false && (
        <div className="note warn" role="alert">
          {"signIn" in result
            ? "This build cannot reach its sign-in page, so registration cannot be completed from here. The notice above is unaffected."
            : result.error}
        </div>
      )}
    </>
  );
}
