#!/usr/bin/env bash
set -euo pipefail

# AIXSHOP v1.0 — Scratch-Only PostgreSQL Restore Verification Drill
# NEVER runs against production or primary DATABASE_URL.
# Usage:
#   CONFIRM_SCRATCH_RESTORE=true SCRATCH_DATABASE_URL="postgresql://.../aixshop_scratch_restore" \
#     ./scripts/ops/restore-verify-postgres.sh /path/to/aixshop_backup.dump

DUMP_FILE="${1:-}"
TEMP_PGPASSFILE=""
RESTORED_MANIFEST_FILE=""

cleanup_pgpass() {
  if [ -n "${TEMP_PGPASSFILE:-}" ] && [ -e "$TEMP_PGPASSFILE" ]; then
    rm -f "$TEMP_PGPASSFILE"
  fi
  if [ -n "${RESTORED_MANIFEST_FILE:-}" ] && [ -e "$RESTORED_MANIFEST_FILE" ]; then
    rm -f "$RESTORED_MANIFEST_FILE"
  fi
}

trap cleanup_pgpass EXIT
trap 'cleanup_pgpass; exit 130' INT
trap 'cleanup_pgpass; exit 143' TERM

url_decode_strict() {
  local input="$1"
  local label="${2:-field}"
  local out=""
  local rest="$input"
  local prefix=""
  local hex=""
  local ch=""

  while [[ "$rest" == *%* ]]; do
    prefix="${rest%%\%*}"
    out+="$prefix"
    rest="${rest#*%}"

    if [ "${#rest}" -lt 2 ]; then
      echo "[ERROR] Invalid percent-encoding in database ${label}." >&2
      return 1
    fi

    hex="${rest:0:2}"
    if [[ ! "$hex" =~ ^[0-9A-Fa-f]{2}$ ]]; then
      echo "[ERROR] Invalid percent-encoding in database ${label}." >&2
      return 1
    fi

    case "${hex^^}" in
      00|0A|0D)
        echo "[ERROR] Database ${label} contains unsupported control characters." >&2
        return 1
        ;;
    esac

    printf -v ch "\\x${hex}"
    out+="$ch"
    rest="${rest:2}"
  done

  out+="$rest"
  DECODED_VALUE="$out"
  return 0
}

escape_pgpass_field() {
  local s="$1"
  local out=""
  local i=0
  local len="${#s}"
  local ch=""

  for ((i = 0; i < len; i++)); do
    ch="${s:i:1}"
    case "$ch" in
      \\) out+="\\\\" ;;
      :) out+="\\:" ;;
      *) out+="$ch" ;;
    esac
  done

  PGPASS_ESCAPED="$out"
}

validate_port_number() {
  local p="$1"
  if [[ ! "$p" =~ ^[1-9][0-9]*$ ]] || [ "$p" -gt 65535 ]; then
    echo "[ERROR] Invalid port number in database connection URI." >&2
    return 1
  fi
  return 0
}

prepare_pgpass_from_uri() {
  local raw_uri="$1"
  local scheme=""
  local rest=""
  local has_query=0
  local before_query=""
  local query=""
  local has_slash=0
  local authority=""
  local raw_dbname=""
  local decoded_dbname=""
  local userinfo=""
  local hostport=""
  local raw_user=""
  local raw_pass=""
  local decoded_user=""
  local decoded_pass=""
  local has_password=0
  local query_host=""
  local query_hostaddr=""
  local query_port=""
  local query_dbname=""
  local query_user=""
  local has_query_passfile=0
  local sanitized_query=""
  local remaining_query=""
  local param=""
  local qkey_raw=""
  local qval_raw=""
  local qkey=""
  local sanitized_userinfo=""
  local pgpass_user=""
  local pgpass_db=""
  local pgpass_default_port=""
  local pgpass_file=""
  local old_umask=""
  local -a pgpass_hosts=()
  local -a pgpass_ports=()

  DECODED_VALUE=""
  PGPASS_ESCAPED=""
  SANITIZED_URI=""
  CREATED_PGPASSFILE=""

  case "$raw_uri" in
    *$'\n'*|*$'\r'*)
      echo "[ERROR] Database connection URI must not contain newline or carriage return characters." >&2
      return 1
      ;;
  esac

  if [[ "$raw_uri" == postgresql://* ]]; then
    scheme="postgresql://"
    rest="${raw_uri#postgresql://}"
  elif [[ "$raw_uri" == postgres://* ]]; then
    scheme="postgres://"
    rest="${raw_uri#postgres://}"
  else
    echo "[ERROR] Unsupported database connection string format. Expected a postgresql:// or postgres:// URI." >&2
    return 1
  fi

  if [[ "$rest" == *#* ]]; then
    echo "[ERROR] Database connection URI contains unencoded '#' character. URL-encode reserved characters (use '%23')." >&2
    return 1
  fi

  if [[ "$rest" == *\?* ]]; then
    has_query=1
    before_query="${rest%%\?*}"
    query="${rest#*\?}"
  else
    before_query="$rest"
  fi

  if [[ "$before_query" == */* ]]; then
    has_slash=1
    authority="${before_query%%/*}"
    raw_dbname="${before_query#*/}"
    if [[ "$raw_dbname" == */* ]]; then
      echo "[ERROR] Malformed database path in connection URI. URL-encode '/' in credentials or database name as '%2F'." >&2
      return 1
    fi
  else
    authority="$before_query"
    raw_dbname=""
  fi

  if [[ "$authority" == *@* ]]; then
    userinfo="${authority%@*}"
    hostport="${authority##*@}"
    if [[ "$userinfo" == *@* ]]; then
      echo "[ERROR] Connection URI contains unencoded '@' in credentials. URL-encode '@' as '%40'." >&2
      return 1
    fi
    if [ -z "$userinfo" ]; then
      echo "[ERROR] Connection URI has empty userinfo before '@'." >&2
      return 1
    fi
  else
    hostport="$authority"
  fi

  if [ -n "$userinfo" ]; then
    if [[ "$userinfo" == *:* ]]; then
      has_password=1
      raw_user="${userinfo%%:*}"
      raw_pass="${userinfo#*:}"
    else
      raw_user="$userinfo"
    fi
  fi

  if [ -n "$raw_user" ]; then
    url_decode_strict "$raw_user" "username" || return 1
    decoded_user="$DECODED_VALUE"
    DECODED_VALUE=""
  fi

  if [ "$has_password" -eq 1 ]; then
    url_decode_strict "$raw_pass" "password" || return 1
    decoded_pass="$DECODED_VALUE"
    DECODED_VALUE=""
  fi

  if [ -n "$raw_dbname" ]; then
    url_decode_strict "$raw_dbname" "dbname" || return 1
    decoded_dbname="$DECODED_VALUE"
    DECODED_VALUE=""
  fi

  if [ "$has_query" -eq 1 ] && [ -n "$query" ]; then
    remaining_query="$query"
    while :; do
      if [[ "$remaining_query" == *\&* ]]; then
        param="${remaining_query%%&*}"
        remaining_query="${remaining_query#*&}"
      else
        param="$remaining_query"
        remaining_query=""
      fi

      if [ -n "$param" ]; then
        if [[ "$param" == *=* ]]; then
          qkey_raw="${param%%=*}"
          qval_raw="${param#*=}"
        else
          qkey_raw="$param"
          qval_raw=""
        fi

        url_decode_strict "$qkey_raw" "query parameter" || return 1
        qkey="$DECODED_VALUE"
        DECODED_VALUE=""

        case "$qkey" in
          password)
            if [ "$has_password" -eq 1 ]; then
              echo "[ERROR] Conflicting password specifications in database connection URI." >&2
              return 1
            fi
            has_password=1
            url_decode_strict "$qval_raw" "password" || return 1
            decoded_pass="$DECODED_VALUE"
            DECODED_VALUE=""
            ;;
          passfile)
            has_query_passfile=1
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
          host)
            url_decode_strict "$qval_raw" "host parameter" || return 1
            query_host="$DECODED_VALUE"
            DECODED_VALUE=""
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
          hostaddr)
            url_decode_strict "$qval_raw" "hostaddr parameter" || return 1
            query_hostaddr="$DECODED_VALUE"
            DECODED_VALUE=""
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
          port)
            url_decode_strict "$qval_raw" "port parameter" || return 1
            query_port="$DECODED_VALUE"
            DECODED_VALUE=""
            if [ -n "$query_port" ]; then
              validate_port_number "$query_port" || return 1
            fi
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
          dbname)
            url_decode_strict "$qval_raw" "dbname parameter" || return 1
            query_dbname="$DECODED_VALUE"
            DECODED_VALUE=""
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
          user)
            url_decode_strict "$qval_raw" "user parameter" || return 1
            query_user="$DECODED_VALUE"
            DECODED_VALUE=""
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
          *)
            if [ -n "$sanitized_query" ]; then
              sanitized_query+="&${param}"
            else
              sanitized_query="$param"
            fi
            ;;
        esac
      fi

      if [ -z "$remaining_query" ]; then
        break
      fi
    done
  fi

  if [ -n "$hostport" ]; then
    local rem_hp="$hostport"
    local hp_entry=""
    local hp_host=""
    local hp_port=""
    local decoded_hp_host=""
    while :; do
      if [[ "$rem_hp" == *,* ]]; then
        hp_entry="${rem_hp%%,*}"
        rem_hp="${rem_hp#*,}"
      else
        hp_entry="$rem_hp"
        rem_hp=""
      fi

      if [[ "$hp_entry" == \[* ]]; then
        if [[ "$hp_entry" =~ ^\[([^\]]+)\](:([0-9]*))?$ ]]; then
          hp_host="${BASH_REMATCH[1]}"
          hp_port="${BASH_REMATCH[3]:-}"
          if [[ "$hp_entry" == *]: ]] && [ -z "$hp_port" ]; then
            echo "[ERROR] Invalid empty port in database connection URI." >&2
            return 1
          fi
        else
          echo "[ERROR] Malformed IPv6 host specification in database connection URI." >&2
          return 1
        fi
      elif [[ "$hp_entry" == *:* ]]; then
        hp_host="${hp_entry%%:*}"
        hp_port="${hp_entry#*:}"
        if [[ "$hp_port" == *:* ]]; then
          echo "[ERROR] Unbracketed IPv6 or malformed port in database connection URI." >&2
          return 1
        fi
        if [ -z "$hp_port" ]; then
          echo "[ERROR] Invalid empty port in database connection URI." >&2
          return 1
        fi
      else
        hp_host="$hp_entry"
        hp_port=""
      fi

      if [ -n "$hp_port" ]; then
        validate_port_number "$hp_port" || return 1
      fi

      if [ -n "$hp_host" ]; then
        url_decode_strict "$hp_host" "host" || return 1
        decoded_hp_host="$DECODED_VALUE"
        DECODED_VALUE=""
        if [[ "$decoded_hp_host" =~ [[:space:]] ]]; then
          echo "[ERROR] Invalid whitespace in database host specification." >&2
          return 1
        fi
      else
        decoded_hp_host=""
      fi

      pgpass_hosts+=("$decoded_hp_host")
      pgpass_ports+=("$hp_port")

      if [ -z "$rem_hp" ]; then
        break
      fi
    done
  fi

  if [ "$has_password" -eq 1 ]; then
    if [ "$has_query_passfile" -eq 1 ]; then
      echo "[ERROR] Conflicting password and passfile parameters in database connection URI." >&2
      return 1
    fi

    pgpass_user="${query_user:-$decoded_user}"
    if [ -z "$pgpass_user" ]; then
      echo "[ERROR] Database username is required when password credentials are provided in URI." >&2
      return 1
    fi

    pgpass_db="${query_dbname:-${decoded_dbname:-${PGDATABASE:-$pgpass_user}}}"
    pgpass_default_port="${query_port:-${PGPORT:-5432}}"

    old_umask="$(umask)"
    umask 077
    pgpass_file="$(mktemp "${TMPDIR:-/tmp}/aixshop_pgpass.XXXXXX")"
    chmod 0600 "$pgpass_file"
    umask "$old_umask"
    TEMP_PGPASSFILE="$pgpass_file"
    CREATED_PGPASSFILE="$pgpass_file"

    escape_pgpass_field "$pgpass_db"
    local esc_db="$PGPASS_ESCAPED"
    escape_pgpass_field "$pgpass_user"
    local esc_user="$PGPASS_ESCAPED"
    escape_pgpass_field "$decoded_pass"
    local esc_pass="$PGPASS_ESCAPED"
    PGPASS_ESCAPED=""

    if [ -n "$query_host" ]; then
      escape_pgpass_field "$query_host"
      local esc_qhost="$PGPASS_ESCAPED"
      escape_pgpass_field "$pgpass_default_port"
      local esc_qport="$PGPASS_ESCAPED"
      printf '%s:%s:%s:%s:%s\n' "$esc_qhost" "$esc_qport" "$esc_db" "$esc_user" "$esc_pass" >> "$pgpass_file"
      if [[ "$query_host" == /* ]]; then
        printf 'localhost:%s:%s:%s:%s\n' "$esc_qport" "$esc_db" "$esc_user" "$esc_pass" >> "$pgpass_file"
      fi
    elif [ "${#pgpass_hosts[@]}" -gt 0 ]; then
      local idx=0
      for ((idx = 0; idx < ${#pgpass_hosts[@]}; idx++)); do
        local h_entry="${pgpass_hosts[$idx]}"
        local p_entry="${pgpass_ports[$idx]}"
        local eff_host="${h_entry:-${query_hostaddr:-${PGHOST:-localhost}}}"
        local eff_port="${query_port:-${p_entry:-${PGPORT:-5432}}}"
        escape_pgpass_field "$eff_host"
        local esc_host="$PGPASS_ESCAPED"
        escape_pgpass_field "$eff_port"
        local esc_port="$PGPASS_ESCAPED"
        printf '%s:%s:%s:%s:%s\n' "$esc_host" "$esc_port" "$esc_db" "$esc_user" "$esc_pass" >> "$pgpass_file"
      done
    else
      local fallback_host="${query_hostaddr:-${PGHOST:-localhost}}"
      escape_pgpass_field "$fallback_host"
      local esc_fhost="$PGPASS_ESCAPED"
      escape_pgpass_field "$pgpass_default_port"
      local esc_fport="$PGPASS_ESCAPED"
      printf '%s:%s:%s:%s:%s\n' "$esc_fhost" "$esc_fport" "$esc_db" "$esc_user" "$esc_pass" >> "$pgpass_file"
    fi

    esc_pass=""
    decoded_pass=""
    raw_pass=""
    userinfo=""
  fi

  if [ -n "$raw_user" ]; then
    sanitized_userinfo="${raw_user}@"
  fi

  SANITIZED_URI="${scheme}${sanitized_userinfo}${hostport}"
  if [ "$has_slash" -eq 1 ]; then
    SANITIZED_URI+="/${raw_dbname}"
  fi
  if [ -n "$sanitized_query" ]; then
    SANITIZED_URI+="?${sanitized_query}"
  fi
  return 0
}

if [ -z "$DUMP_FILE" ] || [ ! -f "$DUMP_FILE" ]; then
  echo "[ERROR] Valid .dump artifact path is required as argument 1." >&2
  exit 1
fi

if [ "${NODE_ENV:-}" = "production" ]; then
  echo "[SAFETY REFUSAL] Cannot run restore drill when NODE_ENV=production." >&2
  exit 1
fi

if [ "${CONFIRM_SCRATCH_RESTORE:-}" != "true" ]; then
  echo "[SAFETY REFUSAL] Set CONFIRM_SCRATCH_RESTORE=true to acknowledge restoring into an isolated scratch DB." >&2
  exit 1
fi

if [ -z "${SCRATCH_DATABASE_URL:-}" ]; then
  echo "[SAFETY REFUSAL] SCRATCH_DATABASE_URL must be explicitly set." >&2
  exit 1
fi

if [ -n "${DATABASE_URL:-}" ] && [ "${SCRATCH_DATABASE_URL}" = "${DATABASE_URL}" ]; then
  echo "[SAFETY REFUSAL] SCRATCH_DATABASE_URL must NOT equal DATABASE_URL." >&2
  exit 1
fi

LOWER_SCRATCH="$(printf '%s' "$SCRATCH_DATABASE_URL" | tr '[:upper:]' '[:lower:]')"
if printf '%s' "$LOWER_SCRATCH" | grep -qE '(^|[/:@_-])(prod|production|live|primary)([/:@._?-]|$)'; then
  echo "[SAFETY REFUSAL] SCRATCH_DATABASE_URL appears to reference a production/live database. Aborting." >&2
  exit 1
fi

if ! printf '%s' "$LOWER_SCRATCH" | grep -qE '(scratch|restore_verify|drill|test)'; then
  echo "[SAFETY REFUSAL] SCRATCH_DATABASE_URL database name must include scratch, restore_verify, drill, or test." >&2
  exit 1
fi

if ! command -v pg_restore >/dev/null 2>&1 || ! command -v psql >/dev/null 2>&1; then
  echo "[ERROR] pg_restore and psql are required in this environment. Status: BLOCKED." >&2
  exit 2
fi

SHA_FILE="${DUMP_FILE}.sha256"
if [ -f "$SHA_FILE" ]; then
  echo "[AIXSHOP Restore Verify] Verifying SHA-256 checksum..."
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$SHA_FILE"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "$SHA_FILE"
  fi
fi

if [ ! -s "$DUMP_FILE" ]; then
  echo "[ERROR] Backup artifact is empty: ${DUMP_FILE}" >&2
  exit 1
fi

prepare_pgpass_from_uri "$SCRATCH_DATABASE_URL"
SANITIZED_SCRATCH_URL="$SANITIZED_URI"
if [ -n "$CREATED_PGPASSFILE" ]; then
  export PGPASSFILE="$CREATED_PGPASSFILE"
  unset PGPASSWORD
fi
unset SCRATCH_DATABASE_URL DATABASE_URL

echo "[AIXSHOP Restore Verify] Validating archive table of contents (pg_restore --list)..."
pg_restore --list "$DUMP_FILE" >/dev/null

RESTORE_START_EPOCH="$(date +%s)"
echo "[AIXSHOP Restore Verify] Restoring dump into isolated scratch database..."
pg_restore \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  --dbname="$SANITIZED_SCRATCH_URL" \
  "$DUMP_FILE"
RESTORE_END_EPOCH="$(date +%s)"
RESTORE_DURATION_S=$(( RESTORE_END_EPOCH - RESTORE_START_EPOCH ))

EXPECTED_MIN_MIGRATIONS=24
if [ -d "src/server/db/migrations" ]; then
  DIR_MIG_COUNT="$(find src/server/db/migrations -maxdepth 1 -type f -name '[0-9][0-9][0-9]_*.sql' | wc -l | tr -d ' ')"
  if [ "$DIR_MIG_COUNT" -gt "$EXPECTED_MIN_MIGRATIONS" ]; then
    EXPECTED_MIN_MIGRATIONS="$DIR_MIG_COUNT"
  fi
fi

RESTORED_MANIFEST_FILE="$(mktemp "${TMPDIR:-/tmp}/aixshop_restored_manifest.XXXXXX.json")"
echo "[AIXSHOP Restore Verify] Checking schema_migrations, orphan/FK/tenant integrity, and core tables..."
psql "$SANITIZED_SCRATCH_URL" -v ON_ERROR_STOP=1 -v "min_migrations=${EXPECTED_MIN_MIGRATIONS}" <<'SQL'
SELECT set_config('aixshop.min_migrations', :'min_migrations', false);
DO $$
DECLARE
  v_min_migrations INTEGER := COALESCE(NULLIF(current_setting('aixshop.min_migrations', true), '')::integer, 24);
  v_migration_count INTEGER;
  v_has_022 BOOLEAN;
  v_has_023 BOOLEAN;
  v_has_024 BOOLEAN;
  v_orphans INTEGER;
BEGIN
  IF v_min_migrations IS NULL OR v_min_migrations < 24 THEN
    v_min_migrations := 24;
  END IF;

  SELECT COUNT(*) INTO v_migration_count FROM schema_migrations;
  SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE id = '022_ai_commerce_intelligence_and_domain_verification.sql') INTO v_has_022;
  SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE id = '023_commerce_protection_foundation.sql') INTO v_has_023;
  SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE id = '024_protection_composite_fk_delete_semantics.sql') INTO v_has_024;

  IF v_migration_count < v_min_migrations OR NOT v_has_022 OR NOT v_has_023 OR NOT v_has_024 THEN
    RAISE EXCEPTION 'Restore verification failed: expected >= % migrations including 022, 023, 024 (found count=%, 022=%, 023=%, 024=%).',
      v_min_migrations, v_migration_count, v_has_022, v_has_023, v_has_024;
  END IF;

  -- Tenant & relational orphan integrity checks
  SELECT COUNT(*) INTO v_orphans FROM workspace_memberships m
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = m.workspace_id)
     OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = m.user_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan workspace_memberships detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM stores s
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = s.workspace_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan stores detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM products p
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = p.workspace_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan products detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM shopify_connections sc
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = sc.workspace_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan shopify_connections detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM audit_runs ar
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ar.workspace_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan audit_runs detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM protection_risk_issues ri
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ri.workspace_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan protection_risk_issues detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM subscriptions sub
  WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = sub.workspace_id);
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Orphan subscriptions detected: %', v_orphans; END IF;

  -- Unique tenant-cardinality sanity checks
  SELECT COUNT(*) INTO v_orphans FROM (
    SELECT workspace_id FROM stores GROUP BY workspace_id HAVING COUNT(*) > 1
  ) dup_stores;
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Duplicate stores per workspace detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM (
    SELECT workspace_id FROM subscriptions GROUP BY workspace_id HAVING COUNT(*) > 1
  ) dup_subs;
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Duplicate subscriptions per workspace detected: %', v_orphans; END IF;

  -- Webhook & billing event processing-state sanity checks
  SELECT COUNT(*) INTO v_orphans FROM billing_events
  WHERE status NOT IN ('processing', 'processed', 'failed', 'ignored', 'permanently_failed');
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Invalid billing_events status values detected: %', v_orphans; END IF;

  SELECT COUNT(*) INTO v_orphans FROM shopify_webhook_events
  WHERE status NOT IN ('processing', 'processed', 'failed', 'ignored', 'permanently_failed');
  IF v_orphans > 0 THEN RAISE EXCEPTION 'Invalid shopify_webhook_events status values detected: %', v_orphans; END IF;
END $$;
SQL

psql "$SANITIZED_SCRATCH_URL" -At -v ON_ERROR_STOP=1 <<'SQL' > "$RESTORED_MANIFEST_FILE"
SELECT json_build_object(
  'migration_count', (SELECT COUNT(*) FROM schema_migrations),
  'tables', json_build_object(
    'users', (SELECT COUNT(*) FROM users),
    'sessions', (SELECT COUNT(*) FROM sessions),
    'email_verification_tokens', (SELECT COUNT(*) FROM email_verification_tokens),
    'password_reset_tokens', (SELECT COUNT(*) FROM password_reset_tokens),
    'workspaces', (SELECT COUNT(*) FROM workspaces),
    'workspace_memberships', (SELECT COUNT(*) FROM workspace_memberships),
    'stores', (SELECT COUNT(*) FROM stores),
    'products', (SELECT COUNT(*) FROM products),
    'variants', (SELECT COUNT(*) FROM variants),
    'offers', (SELECT COUNT(*) FROM offers),
    'evidence_documents', (SELECT COUNT(*) FROM evidence_documents),
    'findings', (SELECT COUNT(*) FROM findings),
    'action_items', (SELECT COUNT(*) FROM action_items),
    'audit_runs', (SELECT COUNT(*) FROM audit_runs),
    'audit_run_manifests', (SELECT COUNT(*) FROM audit_run_manifests),
    'audit_run_products', (SELECT COUNT(*) FROM audit_run_products),
    'audit_run_findings', (SELECT COUNT(*) FROM audit_run_findings),
    'audit_run_evidence', (SELECT COUNT(*) FROM audit_run_evidence),
    'subscriptions', (SELECT COUNT(*) FROM subscriptions),
    'billing_events', (SELECT COUNT(*) FROM billing_events),
    'billing_email_deliveries', (SELECT COUNT(*) FROM billing_email_deliveries),
    'shopify_connections', (SELECT COUNT(*) FROM shopify_connections),
    'shopify_sync_runs', (SELECT COUNT(*) FROM shopify_sync_runs),
    'shopify_webhook_events', (SELECT COUNT(*) FROM shopify_webhook_events),
    'shopify_writeback_operations', (SELECT COUNT(*) FROM shopify_writeback_operations),
    'shopify_compliance_events', (SELECT COUNT(*) FROM shopify_compliance_events),
    'product_provenance', (SELECT COUNT(*) FROM product_provenance),
    'catalog_product_snapshots', (SELECT COUNT(*) FROM catalog_product_snapshots),
    'catalog_change_events', (SELECT COUNT(*) FROM catalog_change_events),
    'storefront_verification_runs', (SELECT COUNT(*) FROM storefront_verification_runs),
    'protection_risk_issues', (SELECT COUNT(*) FROM protection_risk_issues),
    'merchant_alerts', (SELECT COUNT(*) FROM merchant_alerts),
    'alert_delivery_attempts', (SELECT COUNT(*) FROM alert_delivery_attempts),
    'recovery_workflow_events', (SELECT COUNT(*) FROM recovery_workflow_events),
    'workspace_business_profiles', (SELECT COUNT(*) FROM workspace_business_profiles),
    'store_knowledge_profiles', (SELECT COUNT(*) FROM store_knowledge_profiles),
    'product_intelligence_snapshots', (SELECT COUNT(*) FROM product_intelligence_snapshots),
    'feed_platform_statuses', (SELECT COUNT(*) FROM feed_platform_statuses),
    'domain_verification_challenges', (SELECT COUNT(*) FROM domain_verification_challenges)
  )
)::text;
SQL

SOURCE_MANIFEST_FILE="${DUMP_FILE}.manifest.json"
if ! command -v node >/dev/null 2>&1; then
  if [ -f "$SOURCE_MANIFEST_FILE" ]; then
    echo "[ERROR] node is required to verify source-vs-restored manifest parity when ${SOURCE_MANIFEST_FILE} is present." >&2
    exit 1
  fi
  echo "[AIXSHOP Restore Verify] node not found; printing raw restored table-count manifest (no companion .manifest.json)."
  cat "$RESTORED_MANIFEST_FILE"
else
  node - "$RESTORED_MANIFEST_FILE" "$SOURCE_MANIFEST_FILE" <<'NODE'
const fs = require('node:fs');
const rawRestored = fs.readFileSync(process.argv[2], 'utf8').trim();
if (!rawRestored) {
  console.error('[ERROR] Restored table-count manifest output was empty.');
  process.exit(1);
}
const restored = JSON.parse(rawRestored);
const sourcePath = process.argv[3];
if (typeof restored.migration_count !== 'number' || !restored.tables || typeof restored.tables !== 'object') {
  console.error('[ERROR] Restored manifest JSON is missing migration_count or tables object.');
  process.exit(1);
}
console.log(`[AIXSHOP Restore Verify] Restored migration count: ${restored.migration_count}`);
if (fs.existsSync(sourcePath)) {
  const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
  if (typeof source.migration_count !== 'number' || !source.tables || typeof source.tables !== 'object') {
    console.error('[ERROR] Source manifest JSON is missing migration_count or tables object.');
    process.exit(1);
  }
  const allTables = Array.from(new Set([...Object.keys(source.tables), ...Object.keys(restored.tables)])).sort();
  let mismatches = 0;
  console.log('table | source | restored | diff');
  for (const tbl of allTables) {
    const sCount = source.tables[tbl];
    const rCount = restored.tables[tbl];
    if (typeof sCount !== 'number' || typeof rCount !== 'number') {
      mismatches++;
      console.log(`${tbl} | ${sCount ?? 'MISSING'} | ${rCount ?? 'MISSING'} | MISMATCH`);
      continue;
    }
    const diff = rCount - sCount;
    if (diff !== 0) mismatches++;
    console.log(`${tbl} | ${sCount} | ${rCount} | ${diff}`);
  }
  if (restored.migration_count !== source.migration_count) {
    console.error(`[ERROR] Migration count mismatch: source=${source.migration_count}, restored=${restored.migration_count}`);
    process.exit(1);
  }
  if (mismatches > 0) {
    console.error(`[ERROR] Restored table count mismatch detected across ${mismatches} table(s).`);
    process.exit(1);
  }
  console.log('[AIXSHOP Restore Verify] Source-vs-restored count parity: EXACT MATCH.');
} else {
  console.log('[AIXSHOP Restore Verify] No companion .manifest.json found; printing restored counts only.');
  for (const [tbl, rCount] of Object.entries(restored.tables)) {
    console.log(`${tbl}: ${rCount}`);
  }
}
NODE
fi
rm -f "$RESTORED_MANIFEST_FILE"

echo "[AIXSHOP Restore Verify] Restore duration: ${RESTORE_DURATION_S}s"
echo "[AIXSHOP Restore Verify] Scratch restore verification PASSED."
