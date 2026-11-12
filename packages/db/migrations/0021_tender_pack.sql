-- A tender's document pack, stored one row per version of a file and never rewritten.
--
-- A supplier prices a bid against one version of the pack, and the buyer must later be able to
-- prove which version that was. That proof needs the superseded bytes to still be reachable, so
-- replacing a document writes a new row pointing back at the old one rather than updating it.
-- Immutability is the feature here; an overwrite destroys the only evidence that matters.
--
-- This is the published pack, not the private store. `documents` stays encrypted and
-- membership-gated because a supplier's response is confidential; a pack is meant to be read, so
-- these rows are content-addressed and the bytes are stored unencrypted under their own sha256.
-- Keeping both in one table behind a visibility flag was considered and rejected: two opposite
-- access models sharing one policy is the shape that produced this schema's last two visibility
-- defects.

CREATE TABLE pack_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id     uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  -- Denormalised from requests so the policies below need no join, exactly as chain_tenders does.
  -- The write policy refuses a row whose org_id is not the active organization and
  -- `app.owns_request` confirms that organization owns the request, so the two cannot drift.
  org_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Three kinds because they behave differently: `reference` is read-only material, `returnable`
  -- is a template the bidder completes and sends back, `process` changes during the tender (the
  -- Q&A register, addenda). The values match PackFile["kind"] in @sealedrfq/shared.
  kind           text NOT NULL CHECK (kind IN ('reference', 'returnable', 'process')),
  -- No slash, and not a relative path: the storage key is the hash, so this is never resolved
  -- against the file system, but it is what a later download sets in a Content-Disposition header.
  filename       text NOT NULL CONSTRAINT pack_documents_filename_plain
                   CHECK (length(filename) BETWEEN 1 AND 255
                          AND strpos(filename, '/') = 0 AND strpos(filename, E'\\') = 0
                          AND filename NOT IN ('.', '..')),
  -- The storage key, and the value the manifest hashes. Bare lowercase hex with no 0x prefix:
  -- the form `createHash().digest("hex")` emits. `manifest_root` and `rubric_hash` below are
  -- 0x-prefixed because they cross into viem as `Hex`, and the two conventions must not be
  -- confused — a prefixed or upper-cased content hash yields a different manifest root for an
  -- unchanged pack, which is a provenance claim that silently stops matching.
  content_sha256 text NOT NULL CONSTRAINT pack_documents_sha256_bare
                   CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size      bigint NOT NULL CHECK (byte_size >= 0),
  media_type     text NOT NULL CHECK (length(media_type) BETWEEN 1 AND 128),
  -- The row this one replaces. The composite reference, against the UNIQUE below, is what keeps a
  -- supersedes chain inside one tender: without the request_id in the key, a write to one tender
  -- could drop a document out of another one's effective set.
  supersedes     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pack_documents_id_request UNIQUE (id, request_id),
  CONSTRAINT pack_documents_supersedes_same_request
    FOREIGN KEY (supersedes, request_id) REFERENCES pack_documents (id, request_id),
  -- A document cannot replace itself; that row would be invisible to every reader, because the
  -- effective set excludes anything another row supersedes.
  CONSTRAINT pack_documents_supersedes_other CHECK (supersedes IS NULL OR supersedes <> id)
);

-- No two rows replace the same one. Two live successors to a document leave nothing to say which
-- of them the current pack contains, and the effective set would show both.
CREATE UNIQUE INDEX pack_documents_superseded_once
  ON pack_documents (supersedes) WHERE supersedes IS NOT NULL;
CREATE INDEX pack_documents_request ON pack_documents (request_id);

-- One version of the pack: which documents were effective together, under which deadline, scored
-- against which rubric. Created empty here and written when a pack is published.
--
-- The deadline and the rubric hash live inside the version because both are part of what a bidder
-- commits to — UK statute counts the award criteria among the terms of a procurement, and the same
-- logic applies commercially — so changing either changes the root and is visible as a new version.
CREATE TABLE pack_versions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id    uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ordinal       integer NOT NULL CHECK (ordinal >= 1),
  -- 0x-prefixed lowercase, unlike content_sha256 above: these two cross into viem as `Hex`.
  manifest_root text NOT NULL CHECK (manifest_root ~ '^0x[0-9a-f]{64}$'),
  deadline_at   timestamptz NOT NULL,
  rubric_hash   text NOT NULL CHECK (rubric_hash ~ '^0x[0-9a-f]{64}$'),
  published_at  timestamptz NOT NULL DEFAULT now(),
  -- The addendum that minted this version. Null at ordinal 1, which is publication itself. No
  -- foreign key yet: `addenda` does not exist until the migration that introduces it, which is
  -- where the reference belongs.
  addendum_id   uuid,
  CONSTRAINT pack_versions_ordinal_once UNIQUE (request_id, ordinal),
  -- Publication is not an amendment. The converse is deliberately not asserted here, so that the
  -- migration adding `addenda` is free to choose the insert order between the two tables.
  CONSTRAINT pack_versions_first_has_no_addendum
    CHECK (ordinal > 1 OR addendum_id IS NULL)
);

CREATE INDEX pack_versions_request ON pack_versions (request_id);

ALTER TABLE pack_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE pack_versions  ENABLE ROW LEVEL SECURITY;

-- Both tables mirror `requests`, which is the only sensible answer: a pack is the tender's content,
-- so anyone who can see the tender can see what they are being asked to bid on. Scoped to
-- `app.active_org()` rather than `app.member_orgs()`, because a user in two organizations must not
-- see one organization's packs while acting for the other — 0007 explains why those stay separate.
--
-- The invited-supplier term is the whole point of the table. Without it a supplier is asked to
-- price a document it cannot read. Both helpers are SECURITY DEFINER and pinned in 0007; nothing
-- here needs a new one.
CREATE POLICY pack_documents_owner_or_invited ON pack_documents FOR SELECT USING (
  org_id = app.active_org() OR app.invited_to_request(request_id)
);
CREATE POLICY pack_versions_owner_or_invited ON pack_versions FOR SELECT USING (
  org_id = app.active_org() OR app.invited_to_request(request_id)
);

-- Only the owning organization writes, and only to a request it owns. Without the owns_request
-- term a member could attach their own organization's id to somebody else's tender.
CREATE POLICY pack_documents_owner_write ON pack_documents FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);
CREATE POLICY pack_versions_owner_write ON pack_versions FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);

-- No UPDATE and no DELETE policy on either table, so no row here can be edited or removed on its
-- own: a pack document is superseded by a new row, and a version is a published fact. That is a
-- claim about revision, and it is the whole claim. It is deliberately not a claim that these rows
-- cannot disappear — `request_id` and `org_id` cascade, `requests_owner_write` is FOR ALL, and the
-- app role holds DELETE on `requests`, so the owning organisation deleting its request takes the
-- pack with it. That is deleting the tender, not rewriting what a bid answered, and it is what lets
-- an unpublished draft be thrown away. Whether a *published* pack may still be deleted that way is
-- a real question, and it belongs to the migration that introduces publication as a state, since
-- there is nothing here to distinguish a draft from a published tender.
--
-- 0002's blanket grant covered only the tables that existed then, so these start with nothing.
-- Column-level, so a column added by a later migration is unreadable until it is granted
-- deliberately rather than inheriting access from the table — the rule 0008 and 0017 establish.
GRANT SELECT (id, request_id, org_id, kind, filename, content_sha256, byte_size, media_type,
              supersedes, created_at)
  ON pack_documents TO sealedrfq_app;
GRANT INSERT (request_id, org_id, kind, filename, content_sha256, byte_size, media_type, supersedes)
  ON pack_documents TO sealedrfq_app;

GRANT SELECT (id, request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash,
              published_at, addendum_id)
  ON pack_versions TO sealedrfq_app;
GRANT INSERT (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id)
  ON pack_versions TO sealedrfq_app;
