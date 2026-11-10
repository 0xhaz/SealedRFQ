import { withTenant } from "@sealedrfq/db";

/**
 * The organisation's own tender records, for the audit surface.
 *
 * No `WHERE org_id`: `withTenant` sets the active organisation and row-level security decides what
 * is visible, the same reasoning as `packages/db/src/workspace.ts`. Never `SELECT *` on
 * `organizations`, which has a narrowed column grant; only `requests` is read with a star-free list
 * here, and organisation names are not needed.
 *
 * There is deliberately no read of an on-chain RFQ number. No column holds one, and inferring it
 * from a title or a count would put a claim on a page that exists to avoid unsupported ones.
 */
export type AuditTender = {
  id: string;
  type: string;
  status: string;
  title: string;
  parent_rfi_id: string | null;
  created_at: string;
  document_count: number;
  response_count: number;
};

export type AuditDocument = { id: string; sha256: string; filename: string; created_at: string };

export type TenderRecord = {
  tender: AuditTender;
  parent: Pick<AuditTender, "id" | "title" | "type" | "status"> | null;
  /** Requests converted from this one: the nearest thing to a version history the schema keeps. */
  derived: Pick<AuditTender, "id" | "title" | "type" | "status" | "created_at">[];
  documents: AuditDocument[];
};

const TENDER_COLUMNS = `r.id, r.type::text AS type, r.status::text AS status, r.title,
  r.parent_rfi_id, r.created_at,
  (SELECT count(*) FROM documents d WHERE d.request_id = r.id) AS document_count,
  (SELECT count(*) FROM request_responses rr WHERE rr.request_id = r.id) AS response_count`;

const num = (t: AuditTender): AuditTender => ({
  ...t,
  document_count: Number(t.document_count),
  response_count: Number(t.response_count),
});

/** Only requests the organisation owns: invitations are another organisation's records. */
export async function auditTenders(userId: string, orgId: string): Promise<AuditTender[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<AuditTender>(
      `SELECT ${TENDER_COLUMNS} FROM requests r WHERE r.org_id = $1 ORDER BY r.created_at DESC`,
      [orgId],
    );
    return rows.map(num);
  });
}

export async function auditTender(
  userId: string,
  orgId: string,
  id: string,
): Promise<TenderRecord | null> {
  // A non-uuid would raise from Postgres and render as a 500; it is simply not a tender.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  return withTenant(userId, orgId, async (q) => {
    const found = await q.query<AuditTender>(
      `SELECT ${TENDER_COLUMNS} FROM requests r WHERE r.id = $1 AND r.org_id = $2`,
      [id, orgId],
    );
    const row = found.rows[0];
    if (!row) return null;
    const tender = num(row);
    const [parent, derived, documents] = await Promise.all([
      tender.parent_rfi_id
        ? q.query(`SELECT id, title, type::text AS type, status::text AS status
                     FROM requests WHERE id = $1 AND org_id = $2`, [tender.parent_rfi_id, orgId])
        : Promise.resolve({ rows: [] }),
      q.query(
        `SELECT id, title, type::text AS type, status::text AS status, created_at
           FROM requests WHERE parent_rfi_id = $1 AND org_id = $2 ORDER BY created_at`,
        [id, orgId],
      ),
      q.query<AuditDocument>(
        `SELECT id, sha256, filename, created_at FROM documents
          WHERE request_id = $1 AND org_id = $2 ORDER BY created_at`,
        [id, orgId],
      ),
    ]);
    return {
      tender,
      parent: (parent.rows[0] as TenderRecord["parent"]) ?? null,
      derived: derived.rows as TenderRecord["derived"],
      documents: documents.rows,
    };
  });
}
