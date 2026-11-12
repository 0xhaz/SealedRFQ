import { withTenant, withUser } from "./index.js";
import type { RequestRow } from "./requests.js";

/**
 * Reads for the workspace screens.
 *
 * None of these filter by organization in their SQL, and that is the point rather than an
 * oversight: row-level security has already decided what this user can see, so a `WHERE org_id`
 * here would either agree with the policy, in which case it is noise, or disagree with it, in
 * which case one of them is wrong and only the policy is enforced.
 */
export type Organization = {
  id: string;
  name: string;
  country: string;
  can_buy: boolean;
  can_supply: boolean;
  role: string;
};

/**
 * Every organization the user belongs to: the one read that spans organizations, so no active one.
 *
 * `role` is Clerk's role key (`org:admin`, or any custom `org:*` key), read from `clerk_role`,
 * which the membership webhook keeps current. It replaces the old `memberships.role` enum, which
 * could not represent Clerk's custom roles.
 */
export async function myOrganizations(userId: string): Promise<Organization[]> {
  return withUser(userId, async (q) => {
    const { rows } = await q.query<Organization>(
      `SELECT o.id, o.name, o.country, o.can_buy, o.can_supply, m.clerk_role AS role
         FROM organizations o
         JOIN memberships m ON m.org_id = o.id AND m.user_id = $1
        ORDER BY o.name`,
      [userId],
    );
    return rows;
  });
}

export type RequestSummary = RequestRow & {
  /**
   * Null when this session may not read the counterparty's organization row.
   *
   * It is an outer join on purpose. With an inner join an invisible organization deleted the row
   * that referenced it: an invited supplier's inbox came back empty, and a buyer's list of answers
   * omitted the bid entirely — silently, with nothing logged and both sides believing the other had
   * not acted. 0020 added the policy that makes a counterparty's name readable, so this should now
   * be null only if that policy is ever narrowed. A missing name is a presentational problem; a
   * missing tender is not.
   */
  org_name: string | null;
  response_count: number;
  invited_count: number;
};

/**
 * Requests the active organization can see: the ones it owns, and the ones they were invited to.
 *
 * The counts come from the same tenant-scoped connection, so an invited supplier counts only the
 * responses it is allowed to read, which is its own. A buyer sees all of them. Nothing here has to
 * know that rule; the policies express it once.
 */
export async function visibleRequests(userId: string, orgId: string): Promise<RequestSummary[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<RequestSummary>(
      `SELECT r.*, o.name AS org_name,
              (SELECT count(*) FROM request_responses rr WHERE rr.request_id = r.id) AS response_count,
              (SELECT count(*) FROM request_invitations ri WHERE ri.request_id = r.id) AS invited_count
         FROM requests r
         LEFT JOIN organizations o ON o.id = r.org_id
        ORDER BY r.created_at DESC`,
    );
    return rows.map((r) => ({
      ...r,
      response_count: Number(r.response_count),
      invited_count: Number(r.invited_count),
    }));
  });
}

export async function getRequest(
  userId: string,
  orgId: string,
  id: string,
): Promise<RequestSummary | null> {
  const all = await visibleRequests(userId, orgId);
  return all.find((r) => r.id === id) ?? null;
}

export type ResponseRow = {
  id: string;
  org_id: string;
  /**
   * Null when this session may not read the counterparty's organization row.
   *
   * It is an outer join on purpose. With an inner join an invisible organization deleted the row
   * that referenced it: an invited supplier's inbox came back empty, and a buyer's list of answers
   * omitted the bid entirely — silently, with nothing logged and both sides believing the other had
   * not acted. 0020 added the policy that makes a counterparty's name readable, so this should now
   * be null only if that policy is ever narrowed. A missing name is a presentational problem; a
   * missing tender is not.
   */
  org_name: string | null;
  body: string;
  created_at: string;
};

export async function responsesFor(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<ResponseRow[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<ResponseRow>(
      `SELECT rr.id, rr.org_id, o.name AS org_name, rr.body, rr.created_at
         FROM request_responses rr
         LEFT JOIN organizations o ON o.id = rr.org_id
        WHERE rr.request_id = $1
        ORDER BY rr.created_at`,
      [requestId],
    );
    return rows;
  });
}

export type DirectoryEntry = {
  id: string;
  name: string;
  country: string;
  can_supply: boolean;
};

/**
 * Organizations that have chosen to be findable.
 *
 * This is the one query that deliberately reaches outside the caller's own organizations, so it is
 * worth being exact about how far. The policy behind it grants a row in `organizations` and nothing
 * else: a supplier listed here is findable, and its requests, responses, documents and membership
 * remain as invisible as before. Being discoverable is a decision to be contactable, not a decision
 * to be read.
 */
export async function directory(
  userId: string | null,
  opts: { supplying?: boolean } = {},
): Promise<DirectoryEntry[]> {
  return withUser(userId, async (q) => {
    const { rows } = await q.query<DirectoryEntry>(
      `SELECT id, name, country, can_supply
         FROM organizations
        WHERE discoverable
          AND ($1::boolean IS NOT TRUE OR can_supply)
        ORDER BY name`,
      [opts.supplying ?? false],
    );
    return rows;
  });
}

/**
 * What the `verification_status` column can say, and no more.
 *
 * It is the RFC 4.1 step 2 state of the company's own claim. The column is not an identity check
 * and not a qualification, and nothing in this package writes it. 0017 made the rest of the profile
 * editable by an administrator and deliberately left this column out of the UPDATE grant, so an
 * attempt to write it raises 42501 rather than affecting zero rows: a verification is an issuer's
 * finding about an organization, not something the organization may assert about itself. A value
 * other than the default was therefore put there by someone holding the migration role.
 */
export type VerificationStatus =
  | "self_declared"
  | "pending"
  | "issuer_verified"
  | "expired"
  | "revoked";

export type DirectorySupplier = {
  id: string;
  name: string;
  country: string;
  can_supply: boolean;
  verification_status: VerificationStatus;
  summary: string | null;
  website: string | null;
  /** Null unless the organization chose `public`. See `supplierDirectory`. */
  contact_email: string | null;
  capabilities: string[];
  regions: string[];
};

export type DirectoryFilter = {
  /** Case-insensitive substring of the name. */
  text?: string;
  capability?: string;
  region?: string;
};

/**
 * Suppliers a buyer can search and invite, for the active organization.
 *
 * Consent is enforced by what this statement selects, not by what the page then shows. The column
 * list is the public face (`summary`, `website`, the status) and nothing from the legal profile:
 * `legal_name`, `jurisdiction`, `encrypted_company_number` and `contact_email` are not granted to
 * the application role, so selecting them here would fail rather than leak. `contact_email` is
 * reached only through `app.organization_contact`, and the `CASE` below means the function is not
 * even called for an organization that has not chosen `public`; the function re-checks both
 * `discoverable` and the visibility itself, so the two layers have to be wrong together.
 *
 * Capability and region lists come from tables whose read policy is "owner or discoverable", the
 * same switch as the row, so a tag cannot be read for an organization this query could not list.
 * The caller's own organization is left out: it cannot invite itself.
 */
export async function supplierDirectory(
  userId: string,
  orgId: string,
  filter: DirectoryFilter = {},
): Promise<DirectorySupplier[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<DirectorySupplier>(
      `SELECT o.id, o.name, o.country, o.can_supply, o.verification_status, o.summary, o.website,
              CASE WHEN o.contact_visibility = 'public'
                   THEN app.organization_contact(o.id) END AS contact_email,
              COALESCE((SELECT array_agg(c.tag ORDER BY c.tag)
                          FROM organization_capabilities c WHERE c.organization_id = o.id),
                       '{}') AS capabilities,
              COALESCE((SELECT array_agg(r.region ORDER BY r.region)
                          FROM organization_regions r WHERE r.organization_id = o.id),
                       '{}') AS regions
         FROM organizations o
        WHERE o.discoverable
          AND o.can_supply
          AND o.id <> $1
          AND ($2::text IS NULL OR o.name ILIKE '%' || $2 || '%')
          AND ($3::text IS NULL OR EXISTS (
                SELECT 1 FROM organization_capabilities c WHERE c.organization_id = o.id AND c.tag = $3))
          AND ($4::text IS NULL OR EXISTS (
                SELECT 1 FROM organization_regions r WHERE r.organization_id = o.id AND r.region = $4))
        ORDER BY o.name`,
      [orgId, filter.text?.trim() || null, filter.capability || null, filter.region || null],
    );
    return rows;
  });
}

export type CompanyProfile = {
  id: string;
  name: string;
  country: string;
  can_buy: boolean;
  can_supply: boolean;
  discoverable: boolean;
  verification_status: VerificationStatus;
  legal_profile_visibility: "public" | "organization" | "verification_only";
  summary: string | null;
  website: string | null;
  contact_visibility: "organization" | "public";
  /** The organization's own address; `organization_contact` always returns it to its owner. */
  contact_email: string | null;
  capabilities: string[];
  regions: string[];
};

/**
 * The active organization's own profile.
 *
 * Reads the 13 granted columns and asks for `contact_email` through its definer. The legal fields
 * (`legal_name`, `jurisdiction`, `encrypted_company_number`) are not here because the application
 * role cannot read them and no definer reader exists yet; this is a gap in what the page can show,
 * not something it is hiding.
 */
export async function companyProfile(
  userId: string,
  orgId: string,
): Promise<CompanyProfile | null> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<CompanyProfile>(
      `SELECT o.id, o.name, o.country, o.can_buy, o.can_supply, o.discoverable,
              o.verification_status, o.legal_profile_visibility, o.summary, o.website,
              o.contact_visibility, app.organization_contact(o.id) AS contact_email,
              COALESCE((SELECT array_agg(c.tag ORDER BY c.tag)
                          FROM organization_capabilities c WHERE c.organization_id = o.id),
                       '{}') AS capabilities,
              COALESCE((SELECT array_agg(r.region ORDER BY r.region)
                          FROM organization_regions r WHERE r.organization_id = o.id),
                       '{}') AS regions
         FROM organizations o
        WHERE o.id = $1`,
      [orgId],
    );
    return rows[0] ?? null;
  });
}

export class ProfileError extends Error {}

const TAG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const REGION = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;

/**
 * Add or remove a capability tag or service region.
 *
 * The tables' own policies scope writes to the active organization but do not ask for an
 * administrator (0015 gated agents and delegations only), so the admin check is made here against
 * the membership row. That makes it an application-level gate over a database that would let a
 * member through, and the test says so rather than implying otherwise. Validated before the
 * statement so a bad tag is a message, not a constraint violation.
 */
export async function setListing(
  userId: string,
  orgId: string,
  kind: "capability" | "region",
  value: string,
  present: boolean,
): Promise<void> {
  const v = kind === "capability" ? value.trim().toLowerCase() : value.trim().toUpperCase();
  if (kind === "capability" ? !TAG.test(v) : !REGION.test(v)) {
    throw new ProfileError(
      kind === "capability"
        ? "a capability is lowercase letters, digits and hyphens, for example cold-chain"
        : "a region is an ISO country code such as MY, or with a subdivision such as US-CA",
    );
  }
  await withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<{ ok: boolean }>("SELECT app.is_org_admin() AS ok");
    if (!rows[0]?.ok) throw new ProfileError("only an organisation administrator can change this");
    const table = kind === "capability" ? "organization_capabilities" : "organization_regions";
    const col = kind === "capability" ? "tag" : "region";
    await q.query(
      present
        ? `INSERT INTO ${table} (organization_id, ${col}) VALUES ($1, $2) ON CONFLICT DO NOTHING`
        : `DELETE FROM ${table} WHERE organization_id = $1 AND ${col} = $2`,
      [orgId, v],
    );
  });
}

/** Requests the active organization owns that can still take an invitation. */
export async function invitableRequests(
  userId: string,
  orgId: string,
): Promise<{ id: string; title: string; type: string; status: string }[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query(
      `SELECT id, title, type, status FROM requests
        WHERE org_id = $1 AND status IN ('draft','open') ORDER BY created_at DESC`,
      [orgId],
    );
    return rows;
  });
}

/** The fields an organization may change about itself. */
export type ProfileEdit = {
  summary: string;
  website: string;
  contact_email: string;
  contact_visibility: "organization" | "public";
  discoverable: boolean;
  country: string;
  can_buy: boolean;
  can_supply: boolean;
};

const COUNTRY = /^[A-Z]{2}$/;
const HTTPS_URL = /^https:\/\/[^\s]+$/;
const EMAIL = /^[^@\s]+@[^@\s]+$/;

/**
 * Write the editable half of a company profile.
 *
 * Validated here rather than relying on the column CHECK constraints, so a mistyped website comes
 * back as a sentence instead of a Postgres constraint name. The constraints remain the authority:
 * these checks mirror them and must not be looser.
 *
 * An empty string is stored as NULL for the three optional text fields, because "none" and "" would
 * otherwise render differently on the profile and in the directory for the same absence of a value.
 *
 * `verification_status` is absent from this type on purpose and cannot be added to it usefully: the
 * UPDATE grant withholds that column, so naming it here would raise 42501 at the database. See the
 * VerificationStatus comment above.
 */
export async function updateCompanyProfile(
  userId: string,
  orgId: string,
  edit: ProfileEdit,
): Promise<void> {
  const summary = edit.summary.trim();
  const website = edit.website.trim();
  const email = edit.contact_email.trim();
  const country = edit.country.trim().toUpperCase();

  if (summary.length > 2000) throw new ProfileError("a summary is at most 2000 characters");
  if (website !== "" && !HTTPS_URL.test(website)) {
    // https only, matching the column constraint: the directory renders this as a link, and a
    // `javascript:` URL in a profile another tenant clicks would be stored XSS.
    throw new ProfileError("a website must start with https:// and contain no spaces");
  }
  if (website.length > 300) throw new ProfileError("a website address is at most 300 characters");
  if (email !== "" && !EMAIL.test(email)) {
    throw new ProfileError("a contact address needs a single @ and no spaces");
  }
  if (email.length > 254) throw new ProfileError("a contact address is at most 254 characters");
  if (country !== "" && !COUNTRY.test(country)) {
    throw new ProfileError("a country is a two-letter ISO code such as MY");
  }

  await withTenant(userId, orgId, async (q) => {
    /*
     * Checked here as well as in the policy. The policy is the authority and refuses silently with
     * zero rows; this turns that into a message, and keeps the accessor honest if it is ever called
     * from somewhere that forgot to check. Matches setListing above.
     */
    const { rows } = await q.query<{ ok: boolean }>("SELECT app.is_org_admin() AS ok");
    if (!rows[0]?.ok) throw new ProfileError("only an organisation administrator can change this");

    const res = await q.query(
      `UPDATE organizations SET
         summary = $1, website = $2, contact_email = $3, contact_visibility = $4,
         discoverable = $5, country = $6, can_buy = $7, can_supply = $8
       WHERE id = $9`,
      [
        summary === "" ? null : summary,
        website === "" ? null : website,
        email === "" ? null : email,
        edit.contact_visibility,
        edit.discoverable,
        country,
        edit.can_buy,
        edit.can_supply,
        orgId,
      ],
    );
    // Zero rows means the policy refused after the admin check passed, which should be unreachable.
    // Saying so beats reporting success for a write that did not happen.
    if (res.rowCount === 0) throw new ProfileError("the organisation record could not be updated");
  });
}
