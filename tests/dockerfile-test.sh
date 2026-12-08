#!/bin/bash
# Test für tools/check-dockerfiles.sh: valid-* müssen durchgehen, attack-* abgelehnt werden.
# Aufruf: bash tests/dockerfile-test.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHECK="$ROOT/tools/check-dockerfiles.sh"
FIX="tests/fixtures/dockerfiles"
cd "$ROOT"

pass=0
fail=0
for f in "$FIX"/valid-*.Dockerfile; do
  if bash "$CHECK" "$f" >/dev/null 2>&1; then
    pass=$((pass + 1)); echo "ok   gültig: ${f##*/}"
  else
    fail=$((fail + 1)); echo "FAIL gültig: ${f##*/}"; bash "$CHECK" "$f" || true
  fi
done
for f in "$FIX"/attack-*.Dockerfile; do
  if bash "$CHECK" "$f" >/dev/null 2>&1; then
    fail=$((fail + 1)); echo "FAIL nicht abgelehnt: ${f##*/}"
  else
    pass=$((pass + 1)); echo "ok   abgelehnt: ${f##*/}"
  fi
done
# Die echten Dockerfiles müssen den Regeln genügen.
if bash "$CHECK" >/dev/null 2>&1; then
  pass=$((pass + 1)); echo "ok   apps/*/Dockerfile"
else
  fail=$((fail + 1)); echo "FAIL apps/*/Dockerfile"; bash "$CHECK" || true
fi
echo
echo "$pass bestanden, $fail fehlgeschlagen"
[ "$fail" -eq 0 ]
