#!/usr/bin/env bash
set -euo pipefail

# Clear ephemeral test records (credit_ledger, download_logs, jobs) while
# preserving roles and user/auth tables. Runs against local Docker by default,
# or over SSH when SSH_TARGET is set.

CONTAINER="${CINEPULL_POSTGRES_CONTAINER:-cinepull-postgres}"
PG_USER="${POSTGRES_USER:-cinepull}"
PG_DB="${POSTGRES_DB:-cinepull}"
SSH_TARGET="${SSH_TARGET:-}"
CONFIRM=false

for arg in "$@"; do
  case "$arg" in
    --yes|-y)
      CONFIRM=true
      ;;
    --help|-h)
      cat <<'EOF'
Usage: scripts/reset-test-data.sh [--yes]

Clears ephemeral test rows from credit_ledger, download_logs, and jobs
while keeping role and account/user tables intact.

Without --yes, runs in dry-run mode and prints current row counts.

Environment overrides:
  SSH_TARGET                    Optional SSH host (e.g. root@your-vps-host)
  CINEPULL_POSTGRES_CONTAINER   Postgres container name (default: cinepull-postgres)
  POSTGRES_USER                 Postgres role (default: cinepull)
  POSTGRES_DB                   Postgres database (default: cinepull)
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg (use --help for usage)" >&2
      exit 2
      ;;
  esac
done

for ident in "$CONTAINER" "$PG_USER" "$PG_DB"; do
  if [[ ! "$ident" =~ ^[a-zA-Z0-9_.-]+$ ]]; then
    echo "Invalid identifier: $ident" >&2
    exit 2
  fi
done

run_psql() {
  local sql="$1"
  if [[ -n "$SSH_TARGET" ]]; then
    ssh -o BatchMode=yes -o ConnectTimeout=8 "$SSH_TARGET" \
      "docker exec -i '$CONTAINER' psql -U '$PG_USER' -d '$PG_DB' -v ON_ERROR_STOP=1" <<< "$sql"
  else
    docker exec -i "$CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 <<< "$sql"
  fi
}

COUNT_SQL="
SELECT 'credit_ledger' AS table_name, count(*) AS rows FROM credit_ledger
UNION ALL SELECT 'download_logs', count(*) FROM download_logs
UNION ALL SELECT 'jobs', count(*) FROM jobs
UNION ALL SELECT 'role', count(*) FROM role
ORDER BY table_name;
"

echo "==> Current table counts:"
run_psql "$COUNT_SQL"

if [[ "$CONFIRM" != "true" ]]; then
  echo ""
  echo "Dry-run only. Re-run with --yes to TRUNCATE credit_ledger, download_logs, jobs."
  exit 0
fi

echo ""
echo "==> Truncating test tables (credit_ledger, download_logs, jobs)..."
run_psql "TRUNCATE TABLE credit_ledger, download_logs, jobs;"

echo ""
echo "==> Table counts after cleanup:"
run_psql "$COUNT_SQL"
