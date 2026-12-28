#!/usr/bin/env bash
set -euo pipefail

# AIXSHOP v1.0 — Non-Destructive Logical PostgreSQL Backup Helper
# Usage:
#   DATABASE_URL="postgresql://..." ./scripts/ops/backup-postgres.sh [output_dir]

OUT_DIR="${1:-/tmp/aixshop_pg_backups}"
TEMP_PGPASSFILE=""

cleanup_pgpass() {
  if [ -n "${TEMP_PGPASSFILE:-}" ] && [ -e "$TEMP_PGPASSFILE" ]; then
    rm -f "$TEMP_PGPASSFILE"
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

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "[ERROR] pg_dump is not installed in this environment. Status: BLOCKED." >&2
  exit 2
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "[ERROR] DATABASE_URL must be set to create a logical backup." >&2
  exit 1
fi

prepare_pgpass_from_uri "$DATABASE_URL"
SANITIZED_DATABASE_URL="$SANITIZED_URI"
if [ -n "$CREATED_PGPASSFILE" ]; then
  export PGPASSFILE="$CREATED_PGPASSFILE"
  unset PGPASSWORD
fi
unset DATABASE_URL

mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%d_%H%M%S)"
DUMP_FILE="${OUT_DIR%/}/aixshop_backup_${STAMP}.dump"
SHA_FILE="${DUMP_FILE}.sha256"
MANIFEST_FILE="${DUMP_FILE}.manifest.json"

echo "[AIXSHOP Backup] Starting pg_dump (custom compressed format) -> ${DUMP_FILE}"
pg_dump \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="$DUMP_FILE" \
  "$SANITIZED_DATABASE_URL"

if [ ! -s "$DUMP_FILE" ]; then
  echo "[ERROR] Backup artifact is missing or empty after pg_dump." >&2
  exit 1
fi

if command -v pg_restore >/dev/null 2>&1; then
  echo "[AIXSHOP Backup] Verifying archive readability (pg_restore --list)..."
  pg_restore --list "$DUMP_FILE" >/dev/null
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$DUMP_FILE" > "$SHA_FILE"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$DUMP_FILE" > "$SHA_FILE"
fi

if command -v psql >/dev/null 2>&1; then
  echo "[AIXSHOP Backup] Capturing source table-count manifest (zero secrets/PII) -> ${MANIFEST_FILE}"
  psql "$SANITIZED_DATABASE_URL" -At -v ON_ERROR_STOP=1 <<'SQL' > "$MANIFEST_FILE"
SELECT json_build_object(
  'captured_at_utc', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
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
fi

echo "[AIXSHOP Backup] Completed successfully."
echo "[AIXSHOP Backup] Artifact: ${DUMP_FILE}"
if [ -f "$SHA_FILE" ]; then
  echo "[AIXSHOP Backup] SHA-256: $(cut -d ' ' -f1 "$SHA_FILE")"
fi
if [ -f "$MANIFEST_FILE" ]; then
  echo "[AIXSHOP Backup] Manifest: ${MANIFEST_FILE}"
fi
