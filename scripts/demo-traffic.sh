#!/usr/bin/env bash
# demo-traffic.sh — Generate a fixed number of read-only/invalid requests
# against the running shop-api to populate Prometheus metrics.
#
# Sends three request types in a loop for ~90 seconds in the happy path
# (18 iterations × 5 s sleep), spanning at least 18 Prometheus scrape cycles
# (scrape_interval = 5 s).
#
# Each curl call has --connect-timeout 5 and --max-time 10, so a hung request
# can stall one iteration by at most 10 s before the script moves on. If all
# three requests in an iteration hit the timeout, that iteration takes up to
# 35 s (3 × 10 s + 5 s sleep) instead of ~5 s. The total wall-clock time is
# therefore at most ~35 × ITERATIONS seconds in the worst case, but typically
# close to 5 × ITERATIONS seconds when the API is healthy.
#
# Request types:
#   GET /products           — always 200
#   GET /orders/999999      — always 404 (order does not exist)
#   POST /orders (qty 0)    — always 400 VALIDATION_ERROR
#
# No orders are created and no data is modified.

set -euo pipefail

API_BASE="${API_BASE:-http://localhost:3001}"
ITERATIONS="${ITERATIONS:-18}"   # 18 × 5 s = 90 s ≈ 18 scrape cycles

echo "Sending demo traffic to ${API_BASE}"
echo "Iterations: ${ITERATIONS} (each iteration sleeps 5 s)"
echo "Total run time: approx $((ITERATIONS * 5)) seconds"
echo "---"

for i in $(seq 1 "${ITERATIONS}"); do
  echo "[$(date '+%T')] iteration ${i}/${ITERATIONS}"

  # 1. GET /products — expect 200
  status=$(curl -s -o /dev/null -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    "${API_BASE}/products")
  echo "  GET /products         -> HTTP ${status}"

  # 2. GET /orders/999999 — expect 404
  status=$(curl -s -o /dev/null -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    "${API_BASE}/orders/999999")
  echo "  GET /orders/999999    -> HTTP ${status}"

  # 3. POST /orders with quantity:0 — expect 400
  status=$(curl -s -o /dev/null -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    -X POST "${API_BASE}/orders" \
    -H 'Content-Type: application/json' \
    -d '{"customerId":1,"items":[{"productId":1,"quantity":0}]}')
  echo "  POST /orders (qty=0)  -> HTTP ${status}"

  if [ "${i}" -lt "${ITERATIONS}" ]; then
    sleep 5
  fi
done

echo "---"
echo "Done. Check Prometheus at http://localhost:9090 and Grafana at http://localhost:3000"
