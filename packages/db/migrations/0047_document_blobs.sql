-- Document bytes in the database, for a host with no durable filesystem.
--
-- WHY THIS EXISTS. `localBlobStore` writes ciphertext to a directory, which is right on a server
-- with a disk and wrong on a serverless host: there, the filesystem is per-invocation and
-- discarded, so a document uploaded by one request is gone before the request that downloads it
-- runs. Nothing errors. The upload succeeds, the row in `documents` is written, and the bytes are
-- simply not there afterwards — which surfaces as `BlobMissing` on a file the application says it
-- has. The document pack is the premise of this product, so that is not a degraded deployment; it
-- is a broken one.
--
-- WHY A TABLE AND NOT AN OBJECT STORE. An object store is the better answer at size and needs a
-- client library; this repository takes no new dependencies, and it already requires a Postgres
-- that every deployment must have anyway. `DOCUMENT_MAX_BYTES` bounds a single document and the
-- packs here are specifications and terms rather than media, so `bytea` is within what Postgres is
-- comfortable holding. `blobStore()` chooses between the two backends, so moving to S3 later
-- replaces this file and touches nothing that encrypts or authorises.
--
-- THE TABLE HOLDS CIPHERTEXT AND NEVER A KEY. `documents.ts` encrypts with AES-256-GCM before the
-- store is called and decrypts after — the store "sees ciphertext only and never a key", which is
-- what lets a backend be swapped without re-deriving any security property. A dump of this table is
-- a pile of AEAD blobs; `DOCUMENT_ENCRYPTION_KEY` is not in the database and must not be put there.
--
-- WHAT GUARDS A BLOB IS THE KEY THAT NAMES IT, exactly as on disk. `storage_key` is 32 random bytes
-- chosen per document — "random, not derived from the content: a derived key would let anyone
-- holding the file guess it" — and `documents` row-level security decides who ever learns one. This
-- table has no RLS of its own and that is parity with the filesystem rather than a weakening: a
-- process that can read the directory can read every file in it, and a role that can query this
-- table can select every row of it. The authorisation lives one level up, in the table that maps a
-- key to a tender and an organisation.
--
-- There is deliberately no foreign key to `documents`. The store is written to BEFORE the row that
-- references it, so that a failed insert leaves bytes nobody can find rather than a row pointing at
-- nothing — `putDocument` then deletes the orphan. A foreign key would make that ordering
-- impossible and turn the safer failure into the worse one.

CREATE TABLE document_blobs (
  -- The same 32-byte random key `documents.storage_key` holds, and the only way in.
  storage_key text PRIMARY KEY
    CONSTRAINT document_blobs_key_shape CHECK (storage_key ~ '^[0-9a-f]{64}$'),
  -- iv | tag | ciphertext, self-contained, as `putDocument` assembles it.
  bytes       bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- No UPDATE: a blob is written once under a key nothing else will ever be written under, and a
-- store that could overwrite one would let a replaced file keep a hash that no longer describes it.
-- DELETE is granted because both the orphan cleanup above and the document sweeper need it.
GRANT SELECT (storage_key, bytes, created_at), INSERT (storage_key, bytes), DELETE
  ON document_blobs TO sealedrfq_app;

COMMENT ON TABLE document_blobs IS
  'Encrypted document bytes, for deployments with no durable filesystem. Ciphertext only — AES-256-GCM is applied by documents.ts and the key is never stored here. Keyed by the same 32 random bytes as documents.storage_key; authorisation lives on `documents`, which decides who ever learns a key, exactly as the filesystem store relies on who can read the directory.';
