#!/usr/bin/env bash
# Apply any migrations the database has not seen, and create the login role the application uses.
#
# Applied files are recorded, so running this twice is a no-op rather than a pile of
# "relation already exists" errors. Migrations are append-only: fix a mistake with a new file, not
# by editing one that has already run somewhere.
#
# The role is created here rather than in a migration because a migration is schema and a password
# is a credential. Locally it is a known string; anywhere else it comes from the environment.
set -euo pipefail
cd "$(dirname "$0")/.."
# Which database to migrate. Defaults to the one a person develops against; the test suite points
# this at its own, because the suites truncate `users`, `organizations` and `memberships` — the
# tables the Clerk webhook populates — and sharing one database silently deletes a developer's own
# workspace every time the tests run.
DB=${DB:-sealedrfq}

# THE TWO REMOTE SETTINGS MAY BE WRITTEN DOWN RATHER THAN EXPORTED. Migrating a managed database
# needs `ADMIN_DATABASE_URL` and `APP_DB_PASSWORD`, and typing both `export` lines at a prompt puts
# a superuser URL and a fresh credential into shell history. So they are also read from
# `.env.local` and then `.env` at the repository root — both gitignored — and an exported
# environment variable always wins over the file, so `DB=... ADMIN_DATABASE_URL=... ./migrate.sh`
# still means what it says.
#
# THE FILE IS PARSED, NOT SOURCED, and that is the whole reason for the loop below. `source .env`
# runs the file as shell, so a password containing `$`, a backtick or `;` is expanded or executed:
# `p@ss$word` silently becomes `p@ss`, the role is created with a password nobody can reproduce,
# and the symptom arrives later as a deployed application that cannot authenticate. Reading
# `KEY=VALUE` and assigning it keeps every byte that was written down. Nothing in the file is
# executed, which also means a dotfile cannot run commands as the person migrating.
#
# ONLY THOSE TWO KEYS ARE TAKEN. `DB` deliberately is not: which database gets migrated stays an
# explicit choice on the command line rather than something a stale line in a dotfile can redirect.
ROOT=$(cd ../.. && pwd)
for envfile in "$ROOT/.env.local" "$ROOT/.env"; do
  [ -f "$envfile" ] || continue
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}        # a file last edited on Windows ends every line with a carriage return
    line=${line#export }      # `export KEY=VALUE` is how these get written down by hand
    case "$line" in
      ADMIN_DATABASE_URL=*|APP_DB_PASSWORD=*) ;;
      *) continue ;;
    esac
    key=${line%%=*}
    value=${line#*=}
    # One layer of surrounding quotes: a value containing a space or a `#` needs them in the file
    # and must not keep them once it is a variable.
    case "$value" in
      \"*\") value=${value#\"}; value=${value%\"} ;;
      \'*\') value=${value#\'}; value=${value%\'} ;;
    esac
    if [ -n "${!key:-}" ]; then continue; fi
    export "$key=$value"
    echo "  read    $key from ${envfile##*/}"   # the name only; the value is a credential
  done <"$envfile"
done

# Where to apply them. Two shapes, because there are two kinds of database this runs against.
#
# Unset, it is the local container, which is every developer and the test suite — unchanged.
#
# `ADMIN_DATABASE_URL` points it at a managed Postgres instead: Supabase, RDS, anything reachable
# with `psql`. The URL carries the superuser credentials, so it is taken from the environment or
# from a gitignored dotfile and never from an argument to this script — an argument would be kept
# in shell history for anyone who later reads the file.
#
# THAT IS NOT THE SAME AS SECRET. The URL is handed to psql on ITS command line below, so while a
# migration runs the password is visible to anything that can read the process list — `ps` for
# another user on the same host, or anyone at all on a host with `hidepid` off. This is written for
# a developer's own machine, where that set is only you. On a shared or multi-tenant host, give
# psql a `~/.pgpass` entry or PG* environment variables instead of putting the password here.
#
# IT MUST BE A SESSION CONNECTION AND NOT A TRANSACTION POOLER. The loop below hands psql whole
# files under `--single-transaction`, and this script creates a role — a transaction pooler assigns
# a different backend per transaction and refuses or silently misplaces both. On Supabase that is
# the direct connection or the session pooler (port 5432), never port 6543. The application uses
# the transaction pooler; this does not.
if [ -n "${ADMIN_DATABASE_URL:-}" ]; then
  # FIND A psql, because the remote path is the only one that needs one on this machine. The local
  # path runs psql INSIDE the container, so a developer can have migrated this schema for months
  # without ever installing a client — and then meets `psql: command not found` on the one run that
  # talks to production. Homebrew makes that likelier rather than less: `postgresql@16` and `libpq`
  # are both keg-only, so a perfectly good client sits in /opt/homebrew/opt/... and never reaches
  # PATH. Searching those locations is two seconds here against a confusing failure there.
  #
  # Set PSQL to override — a specific version, or a client somewhere this list does not guess.
  if [ -n "${PSQL:-}" ]; then
    # An explicit PSQL that is not there would otherwise fail as `command not found` at the first
    # query — the same unhelpful ending this whole block exists to replace.
    if [ ! -x "$PSQL" ]; then
      echo "refusing: PSQL is set to '$PSQL', which is not an executable file." >&2
      exit 1
    fi
  else
    PSQL=$(command -v psql || true)
  fi
  if [ -z "$PSQL" ]; then
    # libpq first: it is the client-only package, so it is the one deliberately installed for this.
    # The `postgresql@*` globs expand in version order and may match several; any of them can speak
    # to any server version this schema targets, so the first hit is good enough.
    for candidate in \
      /opt/homebrew/opt/libpq/bin/psql /usr/local/opt/libpq/bin/psql \
      /opt/homebrew/opt/postgresql@*/bin/psql /usr/local/opt/postgresql@*/bin/psql \
      /Applications/Postgres.app/Contents/Versions/*/bin/psql
    do
      if [ -x "$candidate" ]; then
        PSQL=$candidate
        break
      fi
    done
  fi
  if [ -z "$PSQL" ]; then
    echo "refusing: ADMIN_DATABASE_URL is set, which needs a psql client on this machine, and none" >&2
    echo "was found on PATH or in the usual Homebrew locations. Install one with:" >&2
    echo "    brew install libpq" >&2
    echo "or point PSQL at a client you already have, e.g." >&2
    echo "    PSQL=/opt/homebrew/opt/postgresql@16/bin/psql ./scripts/migrate.sh" >&2
    exit 1
  fi
  C="$PSQL ${ADMIN_DATABASE_URL} -q -v ON_ERROR_STOP=1"
  WHERE="${ADMIN_DATABASE_URL##*@}"   # host and database only; the credentials are not echoed
else
  C="docker exec -i sealedrfq-pg psql -U sealedrfq -d $DB -q -v ON_ERROR_STOP=1"
  WHERE="$DB"
fi

# The password the application's own role will use. Locally a known string; anywhere else it has to
# come from the environment, and a managed database must not be left on the local default.
APP_PASSWORD=${APP_DB_PASSWORD:-localdev}
if [ -n "${ADMIN_DATABASE_URL:-}" ] && [ "$APP_PASSWORD" = "localdev" ]; then
  echo "refusing: set APP_DB_PASSWORD to something other than the local default before migrating a" >&2
  echo "remote database. That password is what the deployed application authenticates with." >&2
  exit 1
fi

if [ "${1:-}" = "--reset" ]; then
  # NOT AGAINST A REMOTE, EVER, AND NOT BEHIND A FLAG EITHER. `--reset` drops the public schema and
  # the application role; against a managed database that is the deployment's data and the
  # credential the running application authenticates with, gone, with no undo and no prompt. There
  # is no legitimate reason to reach for it there — a hosted database is re-created from the
  # provider's console if it truly has to be — so this refuses rather than asking.
  if [ -n "${ADMIN_DATABASE_URL:-}" ]; then
    echo "refusing: --reset drops the public schema and the sealedrfq_app role, and" >&2
    echo "ADMIN_DATABASE_URL points at a database outside this machine. Reset the local container" >&2
    echo "instead, or re-create the remote database from your provider's console." >&2
    exit 1
  fi
  echo "resetting schema in $WHERE"
  $C -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS app CASCADE;" >/dev/null
  $C -c "DROP ROLE IF EXISTS sealedrfq_app;" >/dev/null
fi

$C -c "CREATE TABLE IF NOT EXISTS schema_migrations (
         filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());" >/dev/null

applied=$($C -tAc "SELECT filename FROM schema_migrations")
for m in migrations/*.sql; do
  name=$(basename "$m")
  if grep -qxF "$name" <<<"$applied"; then
    echo "  skip    $name"
    continue
  fi
  echo "  apply   $name"
  # The migration and its ledger row go in as ONE transaction.
  #
  # These were two psql invocations — the file, then a separate INSERT — and a migration is not
  # atomic with the record that it ran. Two failures came out of that gap, and neither needs
  # anything exotic to reach:
  #
  #   * A multi-statement file that fails halfway commits the statements before the failure. A
  #     half-applied schema is bad on its own, and worse when the half that landed is the permissive
  #     half: 0028 adds `description NOT NULL DEFAULT ''` and then removes the default, so a failure
  #     between the two leaves a column that silently accepts a blank scope — the exact thing the
  #     file exists to forbid.
  #   * A failure or a process death *between* the two invocations applies the schema and records
  #     nothing. The next run has no ledger row, re-applies the file, and dies on "relation already
  #     exists" — stuck until someone repairs it by hand and decides, without evidence, how much of
  #     it had run.
  #
  # `--single-transaction` closes both, for every file rather than for whichever one remembered to
  # say BEGIN. The schema change and `schema_migrations` now commit together or not at all, so the
  # ledger cannot disagree with the database.
  #
  # WHY THE FILES MUST NOT WRAP THEMSELVES. An explicit `COMMIT` inside a file ends this outer
  # transaction early, and the ledger INSERT then runs on its own afterwards — which is worse than
  # either arrangement, because it looks atomic and is not. So "wrap the migration" and "wrap the
  # runner" are alternatives, not layers, and this is the one that covers every file in the
  # directory. No migration in `migrations/` contains TOP-LEVEL transaction control; keep it that
  # way.
  #
  # The emphasis is the whole correction, because this comment used to read "contains `BEGIN` or
  # `COMMIT`" and that is literally false: `BEGIN`/`END;` open and close the dollar-quoted plpgsql
  # bodies in 0002, 0006, 0009, 0014, 0016, 0019, 0024 and 0027. None of those is transaction
  # control — inside `$$ ... $$` they are a function body's block, and `grep -n 'BEGIN' migrations/`
  # finds every one of them. The rule holds; it is a rule about statements at the top level of a
  # file, and the first person to grep for it should not conclude it was already broken.
  #
  # A PIPE RATHER THAN A HEREDOC, and this is not a style choice: an unquoted heredoc expands the
  # body, and these files are full of `$$`-quoted function bodies (0007, 0019, 0026, 0027), which
  # the shell would replace with its own PID. `cat` hands psql the bytes on disk.
  #
  # Nothing in `migrations/` is non-transactional — no `CREATE INDEX CONCURRENTLY`, no `VACUUM`, no
  # `ALTER TYPE ... ADD VALUE` — so there is no file this wrapper cannot hold. A future migration
  # that needs one of those cannot run under this loop and must say so loudly rather than quietly
  # being wrapped.
  { cat "$m"; printf "\nINSERT INTO schema_migrations (filename) VALUES ('%s');\n" "$name"; } \
    | $C --single-transaction
done

# LOGIN is granted after the migrations so the application's connection owns nothing and cannot
# bypass row-level security. Connecting as the table owner would disable every policy silently.
$C -c "ALTER ROLE sealedrfq_app LOGIN PASSWORD '${APP_PASSWORD}';" >/dev/null
echo "app role ready (sealedrfq_app) on $WHERE"
