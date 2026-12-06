#!/usr/bin/env bash
# import-logs.sh — Import shop-api container logs into OpenSearch.
#
# Reads JSON log lines from `docker logs` (the container's stdout/stderr),
# parses each pino-format line, and bulk-upserts them into OpenSearch.
#
# Document ID derivation (stable across time windows):
#   Each document ID is a SHA-256 hash of three pieces of intrinsic event data:
#     - container name
#     - the Docker-prepended nanosecond-precision RFC3339 timestamp
#     - the raw JSON payload of the log line
#   None of these depend on the --since/--until window parameters or the
#   line's position within the captured output, so the SAME source event
#   produces the SAME document ID regardless of which time window captures it.
#   Re-running for the same or overlapping window re-indexes (overwrites) each
#   document with its identical content under the same ID — no duplicates.
#
# Redaction:
#   - JSON fields whose key name matches a known-secret set (password, token,
#     authorization, secret, apiKey, etc.) are recursively redacted to [REDACTED].
#   - HTTP Authorization header patterns ("Authorization: <scheme> <value>")
#     anywhere in the line are redacted so only the scheme remains visible.
#   - Secret assignments inside text messages, including embedded JSON,
#     are redacted without removing the surrounding message.
#   - All other fields (timestamp, level, message, status code, etc.) are preserved.
#
# Error handling:
#   - If `docker logs` fails (container not found, daemon unreachable), the script
#     exits non-zero immediately with no "success" message.
#   - If the OpenSearch Bulk API reports item-level errors, the script exits
#     non-zero and reports the failure count and a sample error.
#
# Usage:
#   bash scripts/import-logs.sh [--since <duration>] [--container <name>]
#
# Options:
#   --since <duration>   Docker --since value, e.g. "1h", "30m", "2026-12-01T00:00:00"
#                        Default: 1h
#   --container <name>   Docker container name. Default: shop_api
#   --os-url <url>       OpenSearch base URL. Default: http://localhost:9200
#   --index <name>       OpenSearch index name. Default: shop-api-logs
#   --dry-run            Print parsed documents instead of sending to OpenSearch
#
# Requirements: bash, docker, python3, curl (all standard on macOS/Linux).

set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------
SINCE="${SINCE:-1h}"
CONTAINER="${CONTAINER:-shop_api}"
OS_URL="${OS_URL:-http://localhost:9200}"
INDEX="${INDEX:-shop-api-logs}"
DRY_RUN=false

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --since)     SINCE="$2";     shift 2 ;;
    --container) CONTAINER="$2"; shift 2 ;;
    --os-url)    OS_URL="$2";    shift 2 ;;
    --index)     INDEX="$2";     shift 2 ;;
    --dry-run)   DRY_RUN=true;   shift   ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

echo "=== shop-api log import ==="
echo "  container : ${CONTAINER}"
echo "  since     : ${SINCE}"
echo "  index     : ${INDEX}"
echo "  os-url    : ${OS_URL}"
echo "  dry-run   : ${DRY_RUN}"
echo ""

# ---------------------------------------------------------------------------
# 1. Ensure the index exists with correct timestamp mapping
# ---------------------------------------------------------------------------
ensure_index() {
  local existing
  existing=$(curl -sf -o /dev/null -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    "${OS_URL}/${INDEX}" 2>/dev/null || true)

  if [[ "${existing}" == "200" ]]; then
    echo "[index] '${INDEX}' already exists — skipping creation"
    return
  fi

  echo "[index] Creating '${INDEX}' with @timestamp mapping..."
  local response
  response=$(curl -sf -w "\n%{http_code}" \
    --connect-timeout 5 --max-time 15 \
    -X PUT "${OS_URL}/${INDEX}" \
    -H 'Content-Type: application/json' \
    -d '{
      "mappings": {
        "properties": {
          "@timestamp":       { "type": "date" },
          "level":            { "type": "keyword" },
          "level_num":        { "type": "integer" },
          "msg":              { "type": "text", "fields": { "keyword": { "type": "keyword" } } },
          "req_id":           { "type": "keyword" },
          "url":              { "type": "keyword" },
          "method":           { "type": "keyword" },
          "status_code":      { "type": "integer" },
          "response_time_ms": { "type": "float" },
          "hostname":         { "type": "keyword" },
          "pid":              { "type": "integer" },
          "err_type":         { "type": "keyword" },
          "err_message":      { "type": "text" },
          "err_code":         { "type": "keyword" }
        }
      }
    }')
  local http_code
  http_code=$(echo "${response}" | tail -1)
  if [[ "${http_code}" != "200" ]]; then
    echo "[index] ERROR: failed to create index (HTTP ${http_code})" >&2
    echo "${response}" >&2
    exit 1
  fi
  echo "[index] Created."
}

# ---------------------------------------------------------------------------
# 2. Create the index pattern in OpenSearch Dashboards (idempotent)
# ---------------------------------------------------------------------------
ensure_index_pattern() {
  local dashboards_url="${OS_URL/:9200/:5601}"
  local ping_code
  ping_code=$(curl -sf -o /dev/null -w "%{http_code}" \
    --connect-timeout 3 --max-time 5 \
    "${dashboards_url}/api/status" 2>/dev/null || echo "000")

  if [[ "${ping_code}" != "200" ]]; then
    echo "[dashboards] OpenSearch Dashboards not reachable at ${dashboards_url} — skipping index pattern creation"
    return
  fi

  local existing_code
  existing_code=$(curl -sf -o /dev/null -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    -H 'osd-xsrf: true' \
    "${dashboards_url}/api/saved_objects/index-pattern/${INDEX}" 2>/dev/null || echo "000")

  if [[ "${existing_code}" == "200" ]]; then
    echo "[dashboards] Index pattern '${INDEX}' already exists — skipping"
    return
  fi

  echo "[dashboards] Creating index pattern '${INDEX}'..."
  local resp
  resp=$(curl -sf -w "\n%{http_code}" \
    --connect-timeout 5 --max-time 15 \
    -X POST "${dashboards_url}/api/saved_objects/index-pattern/${INDEX}" \
    -H 'Content-Type: application/json' \
    -H 'osd-xsrf: true' \
    -d "{
      \"attributes\": {
        \"title\": \"${INDEX}\",
        \"timeFieldName\": \"@timestamp\"
      }
    }" 2>/dev/null || echo -e "\n000")
  local code
  code=$(echo "${resp}" | tail -1)
  if [[ "${code}" == "200" ]]; then
    echo "[dashboards] Index pattern created."
  else
    echo "[dashboards] WARNING: could not create index pattern (HTTP ${code}) — create it manually in Discover"
  fi
}

# ---------------------------------------------------------------------------
# 3. Fetch logs from Docker into a temp file
# ---------------------------------------------------------------------------
echo "[docker] Fetching logs from '${CONTAINER}' since '${SINCE}'..."
tmpfile=$(mktemp /tmp/shop-api-logs-XXXXXX.txt)
trap 'rm -f "${tmpfile}"' EXIT

# --timestamps prepends an RFC3339 Docker timestamp to each line.
# We capture stderr too because Docker logs the app's stdout and stderr there.
# If the docker logs command itself fails (container not found, daemon
# unreachable, etc.), treat that as a hard error — do not proceed.
if ! docker logs --since "${SINCE}" --timestamps "${CONTAINER}" > "${tmpfile}" 2>&1; then
  echo "[docker] ERROR: 'docker logs' failed for container '${CONTAINER}'" >&2
  cat "${tmpfile}" >&2
  exit 1
fi

line_count=$(wc -l < "${tmpfile}" | tr -d ' ')
echo "[docker] ${line_count} raw log line(s) fetched"

if [[ "${line_count}" -eq 0 ]]; then
  echo "[import] No log lines to import."
  exit 0
fi

# ---------------------------------------------------------------------------
# 4. Python parser — write to a second temp file, read logs from first
# ---------------------------------------------------------------------------
py_script=$(mktemp /tmp/shop-api-parser-XXXXXX.py)
trap 'rm -f "${tmpfile}" "${py_script}"' EXIT

cat > "${py_script}" << 'PYEOF'
import sys, json, hashlib, re, datetime

# ---------------------------------------------------------------------------
# Redaction
# ---------------------------------------------------------------------------
# Field names whose values must always be redacted, case-insensitively.
SECRET_KEYS = {
    'password', 'passwd', 'pwd',
    'authorization', 'auth',
    'token', 'access_token', 'refresh_token', 'id_token',
    'secret', 'client_secret',
    'apikey', 'api_key',
    'private_key', 'privatekey',
    'credential', 'credentials',
}

# HTTP Authorization header pattern in plain text:
#   "Authorization: Basic ZmFrZTpmYWtl"  →  "Authorization: Basic [REDACTED]"
# Keeps the scheme name so the log remains useful for debugging.
AUTH_HEADER_RE = re.compile(
    r'(\bAuthorization\s*:\s*[A-Za-z][A-Za-z0-9_-]*[ \t]+)([^\s",;}\]]+)',
    re.IGNORECASE
)

# Match complete quoted values (including escaped quotes) before considering
# unquoted values. Run this on decoded strings, never on the raw JSON record.
SECRET_ASSIGNMENT_RE = re.compile(
    r'''(?P<prefix>(?<![\w-])(?P<quote>["']?)(?P<key>'''
    + '|'.join(re.escape(key) for key in sorted(SECRET_KEYS))
    + r''')(?P=quote)\s*[:=]\s*)'''
    + r'''(?P<value>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]&]+)''',
    re.IGNORECASE
)

def redact_text(text: str) -> str:
    """Mask credentials in header strings and embedded key/value text."""
    text = AUTH_HEADER_RE.sub(r'\1[REDACTED]', text)

    def replace_assignment(match):
        # Plain Authorization headers were handled above; preserve the scheme.
        # Quoted JSON fields such as "authorization":"Basic ..." are masked
        # as a whole value instead.
        if not match.group('quote') and match.group('key').lower() in {'auth', 'authorization'}:
            return match.group(0)
        value = match.group('value')
        quote = value[0] if value[0] in {'"', "'"} else ''
        return match.group('prefix') + quote + '[REDACTED]' + quote

    return SECRET_ASSIGNMENT_RE.sub(replace_assignment, text)

def redact_obj(obj):
    """
    Recursively walk a parsed JSON object and replace values whose key name
    appears in SECRET_KEYS with the string '[REDACTED]'.
    Leaves all other fields (timestamp, level, msg, status_code, etc.) intact.
    """
    if isinstance(obj, dict):
        return {
            k: '[REDACTED]' if k.lower() in SECRET_KEYS else redact_obj(v)
            for k, v in obj.items()
        }
    if isinstance(obj, list):
        return [redact_obj(item) for item in obj]
    # Mask secrets in text fields such as msg, err.message and req.url too.
    if isinstance(obj, str):
        return redact_text(obj)
    return obj

# ---------------------------------------------------------------------------
# Pino level number → name
# ---------------------------------------------------------------------------
LEVEL_MAP = {10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal"}

# ---------------------------------------------------------------------------
# Main parsing loop
# ---------------------------------------------------------------------------
container_name = sys.argv[2] if len(sys.argv) > 2 else "unknown"

logfile = sys.argv[1]
with open(logfile, 'r', errors='replace') as fh:
    lines = fh.read().splitlines()

for raw_line in lines:
    raw_line = raw_line.strip()
    if not raw_line:
        continue

    # docker --timestamps prepends "2026-12-06T11:29:37.484123456Z " — split it off.
    # This nanosecond-precision Docker timestamp is used in the document ID seed
    # because it is stable and unique per source event regardless of which time
    # window captures it (unlike a line-offset counter that varies by window).
    docker_ts = ""
    json_part = raw_line
    parts = raw_line.split(" ", 1)
    if len(parts) == 2 and "T" in parts[0] and parts[0].endswith("Z"):
        docker_ts = parts[0]
        json_part = parts[1]

    try:
        doc_src = json.loads(json_part)
    except json.JSONDecodeError:
        # Non-JSON lines (startup text, etc.) — store as plain message.
        doc_src = {"msg": json_part}

    # Recursively redact secret-named fields in the parsed object.
    doc_src = redact_obj(doc_src)

    doc = {}

    # Timestamp: pino stores milliseconds since epoch in "time".
    time_ms = doc_src.get("time")
    if time_ms and isinstance(time_ms, (int, float)):
        dt = datetime.datetime.utcfromtimestamp(time_ms / 1000.0)
        doc["@timestamp"] = dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"
    elif docker_ts:
        doc["@timestamp"] = docker_ts
    else:
        doc["@timestamp"] = datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%S.000Z")

    level_num = doc_src.get("level")
    if level_num:
        doc["level_num"] = level_num
        doc["level"] = LEVEL_MAP.get(level_num, str(level_num))

    if "msg" in doc_src:
        doc["msg"] = doc_src["msg"]
    if "hostname" in doc_src:
        doc["hostname"] = doc_src["hostname"]
    if "pid" in doc_src:
        doc["pid"] = doc_src["pid"]
    if "reqId" in doc_src:
        doc["req_id"] = doc_src["reqId"]

    # Request fields (on "incoming request" line)
    req = doc_src.get("req", {})
    if req:
        doc["method"] = req.get("method", "")
        doc["url"]    = req.get("url", "")

    # Response fields (on "request completed" line)
    res = doc_src.get("res", {})
    if res:
        doc["status_code"] = res.get("statusCode")
    if "responseTime" in doc_src:
        doc["response_time_ms"] = doc_src["responseTime"]

    # Error detail
    err = doc_src.get("err", {})
    if err:
        doc["err_type"]    = err.get("type", "")
        doc["err_message"] = err.get("message", "")
        doc["err_code"]    = err.get("code", "")

    # -----------------------------------------------------------------------
    # Deterministic document ID — derived purely from intrinsic event data:
    #   container name  (which Docker source produced this line)
    #   docker_ts       (nanosecond-precision Docker log timestamp — stable
    #                    regardless of which --since/--until window captures
    #                    this line, and regardless of the line's position in
    #                    the captured output)
    #   json_part       (the raw log payload content)
    #
    # We deliberately do NOT include any window parameter (--since/--until)
    # or a line-position counter, because those change across runs and would
    # assign a different ID to the same source event in a different window.
    # -----------------------------------------------------------------------
    id_seed = f"{container_name}\x00{docker_ts}\x00{json_part}"
    doc_id = hashlib.sha256(id_seed.encode()).hexdigest()[:32]

    print(json.dumps({"index": {"_id": doc_id}}))
    print(json.dumps(doc))
PYEOF

bulk_payload=$(python3 "${py_script}" "${tmpfile}" "${CONTAINER}")

doc_count=$(echo "${bulk_payload}" | grep -c '"@timestamp"' || true)
echo "[parse] ${doc_count} document(s) prepared"

if [[ -z "${bulk_payload}" ]] || [[ "${doc_count}" -eq 0 ]]; then
  echo "[import] Nothing to import after parsing."
  exit 0
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] First 4 lines of bulk payload:"
  echo "${bulk_payload}" | head -4
  exit 0
fi

# ---------------------------------------------------------------------------
# 5. Ensure index exists, then send bulk request
# ---------------------------------------------------------------------------
ensure_index

echo "[bulk] Sending ${doc_count} document(s) to ${OS_URL}/${INDEX}/_bulk ..."

bulk_response=$(curl -sf -w "\n%{http_code}" \
  --connect-timeout 5 --max-time 60 \
  -X POST "${OS_URL}/${INDEX}/_bulk" \
  -H 'Content-Type: application/x-ndjson' \
  --data-binary "${bulk_payload}"$'\n')

http_code=$(echo "${bulk_response}" | tail -1)
response_body=$(echo "${bulk_response}" | sed '$d')

if [[ "${http_code}" != "200" ]]; then
  echo "[bulk] ERROR: HTTP ${http_code}" >&2
  echo "${response_body}" >&2
  exit 1
fi

# Inspect per-item results for errors; exit non-zero if any item failed.
if item_summary=$(echo "${response_body}" | python3 -c "
import sys, json
data = json.load(sys.stdin)
errors = []
for item in data.get('items', []):
    for op, result in item.items():
        if result.get('error'):
            errors.append({'id': result.get('_id'), 'error': result['error']})
if errors:
    print(f'ITEM ERRORS ({len(errors)}) — sample:')
    for e in errors[:5]:
        print(json.dumps(e))
    sys.exit(2)
else:
    created  = sum(1 for it in data['items'] for r in [it.get('index',{})] if r.get('result') == 'created')
    updated  = sum(1 for it in data['items'] for r in [it.get('index',{})] if r.get('result') == 'updated')
    print(f'created={created}  re-indexed(same ID, overwrite)={updated}  errors=0')
"); then
  echo "[bulk] ${item_summary}"
else
  bulk_exit=$?
  echo "[bulk] ${item_summary}" >&2
  echo "[bulk] Import finished with item-level errors — see above." >&2
  exit "${bulk_exit}"
fi

# ---------------------------------------------------------------------------
# 6. Ensure index pattern exists in Dashboards
# ---------------------------------------------------------------------------
ensure_index_pattern

echo ""
echo "=== Import complete ==="
echo "  Browse logs: http://localhost:5601 -> Discover -> select index '${INDEX}'"
