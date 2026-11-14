import type { PoolClient } from "pg";
import { withTenant } from "./index.js";

/**
 * The request lifecycle: RFI, RFQ and RFP as one model with different powers.
 *
 * An RFI gathers information. It takes no deposit, starts no escrow, awards nothing and binds no
 * supplier to a price. Turning what it learned into a binding tender is a separate, approved act
 * that produces a *new* request, because a document people answered must not quietly become a
 * document they are held to. The RFI is marked converted and keeps its own responses; the RFQ
 * records which RFI it came from and who approved it.
 */
export type RequestType = "RFI" | "RFQ" | "RFP";
export type RequestStatus = "draft" | "open" | "closed" | "converted" | "cancelled";

export type RequestRow = {
  id: string;
  org_id: string;
  type: RequestType;
  status: RequestStatus;
  /**
   * The notice's heading, and since 0032 the public page's `<h1>` and `<title>`.
   *
   * 1–200 characters after trimming, enforced by `requireTitle` below and again by
   * `requests_title_states_something` (0033). Bounded later than `description` and for the same
   * reason it had to be: there is no `UPDATE requests SET title` in the product, so what lands here
   * is permanent and world-readable.
   */
  title: string;
  /**
   * What the buyer is actually asking for — the V1 form's "Scope / Problem statement".
   *
   * Notice-level rather than pack-level, and the distinction is the reason the column exists: the
   * pack's documents are behind registration, so a scope kept only in the pack is a scope nobody
   * can read until they have registered to read a pack they cannot yet assess. 1–4000 characters
   * after trimming, enforced here and again by `requests_description_states_something` (0028).
   */
  description: string;
  parent_rfi_id: string | null;
  invite_only: boolean;
};

/** 0028's upper bound, kept beside the code that explains it. */
const DESCRIPTION_MAX = 4000;

/**
 * 0033's upper bound, and smaller than `DESCRIPTION_MAX` on purpose.
 *
 * A scope is prose and 4000 characters is room for a real one. A title is a heading, and a heading
 * with room for a scope in it has stopped being a heading — it is the notice's `<h1>`, its
 * `<title>` tag and the text of `generateMetadata`'s description, and it has no UPDATE path in any
 * surface. 200 is the number this schema already uses for a one-line human-authored string
 * (`presentation_challenges.purpose`, 0006).
 */
const TITLE_MAX = 200;

/**
 * Which moves are legal.
 *
 * Written down rather than implied by scattered `if` statements, so the shape of the lifecycle is
 * one readable thing and an illegal move is refused in one place. `converted` and `cancelled` are
 * terminal: a tender that has produced a binding RFQ cannot reopen for more answers.
 */
const TRANSITIONS: Record<RequestStatus, RequestStatus[]> = {
  draft: ["open", "cancelled"],
  open: ["closed", "converted", "cancelled"],
  closed: ["converted", "cancelled"],
  converted: [],
  cancelled: [],
};

export class WorkflowError extends Error {}

/**
 * 0028's CHECK, said once, in the one place that can turn a violation into a sentence.
 *
 * Both writers of this table go through it, because both have a buyer at the other end: the
 * constraint message a driver raises names a constraint, and the person reading it is deciding what
 * to type. 0028 remains the gate — this is only the wording, and it sits in front of the gate
 * rather than instead of it.
 */
function requireDescription(raw: string): string {
  const description = raw.trim();
  if (!description) throw new WorkflowError("a request needs a scope; say what you are asking for");
  if (description.length > DESCRIPTION_MAX)
    throw new WorkflowError(
      `a scope is at most ${DESCRIPTION_MAX} characters; this one is ${description.length}. The detail belongs in the document pack.`,
    );
  return description;
}

/**
 * 0033's CHECK, said once, in the one place that can turn a violation into a sentence.
 *
 * The same arrangement as `requireDescription` and for the same reason, and it is here because
 * `title` had no bound at any layer while `description` had two. The field is the public notice's
 * heading since 0032 and there is no `UPDATE requests SET title` anywhere in the product, so a
 * value that lands here is permanent and world-readable — which is the argument the ruling on
 * `title.trim() || "Untitled tender"` already made about the *blank* case and did not carry to the
 * unbounded one.
 *
 * Both writers of this table go through it, as with the scope. The lower bound is restated here
 * rather than left to the server action's `if (!title)`: an action is one caller, and this is the
 * function a second one would reach for.
 */
function requireTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new WorkflowError("a request needs a title; say what you are asking about");
  if (title.length > TITLE_MAX)
    throw new WorkflowError(
      `a title is at most ${TITLE_MAX} characters; this one is ${title.length}. It is the heading of a public notice, and the detail belongs in the scope.`,
    );
  return title;
}

/**
 * `inviteOnly` is required and has no default, and that is the point of the parameter rather than a
 * detail of it.
 *
 * It was `inviteOnly?: boolean` defaulting to `true`, and **no caller ever passed it** — not the
 * server action, not the form, not `convertToTender`'s own insert. So every request in this
 * database is invite-only, `app.pack_is_public`'s first term (`invite_only = false`) is false for
 * all of them, and the public tender page shows nothing at all. The column was not wrong; the
 * silence around it was. A required parameter means the next caller added cannot be silent: it
 * either states which kind of tender it is creating or it does not compile.
 *
 * `description` is required for the same reason one step earlier — there was nowhere to put it.
 */
export async function createRequest(
  userId: string,
  input: {
    orgId: string;
    type: RequestType;
    title: string;
    description: string;
    inviteOnly: boolean;
  },
): Promise<RequestRow> {
  const title = requireTitle(input.title);
  const description = requireDescription(input.description);

  // The organization being created for is the one acted as, so RLS checks the membership.
  return withTenant(userId, input.orgId, async (q) => {
    const { rows } = await q.query<RequestRow>(
      `INSERT INTO requests (org_id, type, title, description, invite_only)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [input.orgId, input.type, title, description, input.inviteOnly],
    );
    // RLS refuses an insert for an organization the user is not in, so reaching here means they are.
    const row = rows[0];
    if (!row) throw new WorkflowError("could not create the request");
    return row;
  });
}

export async function setStatus(
  userId: string,
  orgId: string,
  requestId: string,
  next: RequestStatus,
): Promise<RequestRow> {
  return withTenant(userId, orgId, async (q) => {
    const current = await loadOwned(q, requestId);
    assertTransition(current.status, next);
    const { rows } = await q.query<RequestRow>(
      "UPDATE requests SET status = $2 WHERE id = $1 RETURNING *",
      [requestId, next],
    );
    const row = rows[0];
    if (!row) throw new WorkflowError("could not update the request");
    return row;
  });
}

export async function invite(
  userId: string,
  orgId: string,
  requestId: string,
  inviteeOrgId: string,
): Promise<void> {
  await withTenant(userId, orgId, async (q) => {
    await loadOwned(q, requestId); // only the buying organization invites
    await q.query(
      `INSERT INTO request_invitations (request_id, org_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [requestId, inviteeOrgId],
    );
  });
}

export async function respond(
  userId: string,
  input: { requestId: string; orgId: string; body: string },
): Promise<string> {
  return withTenant(userId, input.orgId, async (q) => {
    // Visible through RLS only if this user's organization owns the request or was invited to it,
    // so an uninvited supplier cannot answer a request it should not know exists.
    const seen = await q.query("SELECT status FROM requests WHERE id = $1", [input.requestId]);
    const row = seen.rows[0] as { status: RequestStatus } | undefined;
    if (!row) throw new WorkflowError("no such request, or you were not invited to it");
    if (row.status !== "open")
      throw new WorkflowError(`a ${row.status} request takes no responses`);
    const { rows } = await q.query<{ id: string }>(
      "INSERT INTO request_responses (request_id, org_id, body) VALUES ($1, $2, $3) RETURNING id",
      [input.requestId, input.orgId, input.body],
    );
    const created = rows[0];
    if (!created) throw new WorkflowError("could not record the response");
    return created.id;
  });
}

/**
 * Turn an RFI into a binding request, as a new document.
 *
 * The RFI is not edited into an RFQ. Suppliers answered the RFI knowing it bound them to nothing,
 * and rewriting it in place would retroactively change what they agreed to. The new request carries
 * `parent_rfi_id` so the lineage is recoverable, and the RFI moves to `converted` so it stops
 * taking answers.
 *
 * THE DESCRIPTION IS REQUIRED HERE AND IS NOT INHERITED FROM THE RFI, and the reason is a fact
 * about this codebase rather than a preference.
 *
 * It was inherited at first, on the argument that the tender asks about the thing the RFI asked
 * about and that a buyer who wanted different words would edit the draft. There is no such edit.
 * The only `UPDATE requests` statements anywhere in the product are `SET status` — neither `title`
 * nor `description` can be changed by any surface — so an inherited scope is **permanent** on the
 * tender it becomes, and the buyer would find that out after publishing it.
 *
 * And the two scopes are not the same text anyway. An RFI asks what is possible; the tender asks
 * for a price on something specific, which is what the RFI's answers were for. Carrying the
 * question across as if it were the specification is the quiet version of the mistake this whole
 * task is about: a field filled in on the buyer's behalf, plausibly, with nothing to say it was
 * not their choice.
 *
 * `invite_only` is still inherited, and the asymmetry is deliberate: visibility is a decision the
 * RFI already made and the tender can still change (0027 only freezes it after publication), while
 * the scope is prose that cannot be changed at all.
 */
export async function convertToTender(
  userId: string,
  orgId: string,
  input: { rfiId: string; type: "RFQ" | "RFP"; title: string; description: string },
): Promise<{ tender: RequestRow; rfi: RequestRow }> {
  const title = requireTitle(input.title);
  const description = requireDescription(input.description);

  return withTenant(userId, orgId, async (q) => {
    const rfi = await loadOwned(q, input.rfiId);
    if (rfi.type !== "RFI") throw new WorkflowError("only an RFI can be converted");
    assertTransition(rfi.status, "converted");

    const { rows: created } = await q.query<RequestRow>(
      `INSERT INTO requests (org_id, type, title, description, parent_rfi_id, invite_only, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'draft') RETURNING *`,
      [rfi.org_id, input.type, title, description, rfi.id, rfi.invite_only],
    );
    const { rows: closed } = await q.query<RequestRow>(
      "UPDATE requests SET status = 'converted' WHERE id = $1 RETURNING *",
      [rfi.id],
    );
    const tender = created[0];
    const updated = closed[0];
    if (!tender || !updated) throw new WorkflowError("could not convert the request");
    // Draft on purpose: a converted tender is a proposal to open one, not an open one. Opening it
    // is the separate human act, which is where an approval belongs.
    return { tender, rfi: updated };
  });
}

function assertTransition(from: RequestStatus, to: RequestStatus): void {
  if (!TRANSITIONS[from].includes(to)) {
    const allowed = TRANSITIONS[from];
    throw new WorkflowError(
      allowed.length
        ? `a ${from} request cannot become ${to}; it can only become ${allowed.join(" or ")}`
        : `a ${from} request is final and cannot become ${to}`,
    );
  }
}

/** Load a request the active organization owns. An invited supplier gets no write access here. */
async function loadOwned(q: PoolClient, requestId: string): Promise<RequestRow> {
  const { rows } = await q.query<RequestRow>(
    `SELECT r.* FROM requests r
      WHERE r.id = $1 AND r.org_id = app.active_org()`,
    [requestId],
  );
  const row = rows[0];
  if (!row) throw new WorkflowError("no such request, or it is not yours to change");
  return row;
}
