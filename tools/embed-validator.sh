#!/bin/bash
# Bettet unraid/validate-template.php in unraid/sync-templates.sh ein.
#   bash tools/embed-validator.sh --write   erzeugt die Einbettung neu
#   bash tools/embed-validator.sh --check   prüft, dass sie aktuell ist (CI)
set -euo pipefail
cd "$(dirname "$0")/.."
SYNC=unraid/sync-templates.sh
PHP_FILE=unraid/validate-template.php
OUT="$(mktemp)"
trap 'rm -f "$OUT"' EXIT

awk -v f="$PHP_FILE" '
  /^VALIDATOR_PHP_EOF$/ { skip = 0 }
  !skip { print }
  /<<.VALIDATOR_PHP_EOF.$/ { while ((getline line < f) > 0) print line; skip = 1 }
' "$SYNC" > "$OUT"

case "${1:-}" in
  --write)
    cat "$OUT" > "$SYNC"
    echo "Einbettung geschrieben."
    ;;
  --check)
    if cmp -s "$OUT" "$SYNC"; then
      echo "Einbettung aktuell."
    else
      echo "FEHLER: eingebetteter Prüfer in $SYNC weicht von $PHP_FILE ab (bash tools/embed-validator.sh --write)." >&2
      exit 1
    fi
    ;;
  *)
    echo "Aufruf: $0 --write | --check" >&2
    exit 2
    ;;
esac
