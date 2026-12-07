#!/bin/bash
# shellcheck disable=SC2001,SC2012,SC2086
# Test des Sync-Skripts mit lokalem Fake-Download (SYNC_SOURCE_DIR) und Wegwerf-Zielordner.
# Braucht php (echter Prüfer). Aufruf: bash tests/sync-test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SYNC="$ROOT/unraid/sync-templates.sh"
FIX="$ROOT/tests/fixtures"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; }
assert() { # assert <Beschreibung> <Befehl...>
  local d="$1"; shift
  if "$@"; then ok "$d"; else bad "$d"; fi
}

SRC="$T/src"
DST="$T/dst"
mkdir -p "$SRC/templates" "$DST"

# Gültiges Template für Dienst $1 aus der hello-Fixture erzeugen.
mk_valid() { sed "s/hello/$1/g" "$FIX/valid-hello.xml" > "$SRC/templates/$1.xml"; }

mk_valid good
mk_valid other
mk_valid has-my
mk_valid linked
mk_valid evil
sed -i 's|<Privileged>false</Privileged>|<Privileged>true</Privileged>|' "$SRC/templates/evil.xml"
# Datei mit Pfad-Trick-Name existiert im Quellordner, darf aber nie gelesen werden.
mkdir -p "$SRC/etc"
cp "$SRC/templates/good.xml" "$SRC/etc/passwd.xml"
cp "$SRC/templates/good.xml" "$SRC/templates/..xml"

printf '%s\r\n' good other has-my linked evil '../etc/passwd' 'Bad_Name' 'a b' '..' '/abs' 'good;touch x' > "$SRC/templates/index.txt"
printf '# Kommentar\n\nmissing\n' >> "$SRC/templates/index.txt"

# Vorhandene Dateien im Ziel.
echo 'MEINE' > "$DST/my-foo.xml"
echo 'FREMD' > "$DST/foreign.xml"
echo 'MEINE2' > "$DST/my-claude-has-my.xml"
echo 'ALT' > "$DST/claude-good.xml"
echo 'BEHALTEN' > "$DST/claude-evil.xml"
echo 'AUSSEN' > "$T/outside.txt"
ln -s "$T/outside.txt" "$DST/claude-linked.xml"

set +e
LOG="$(SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$DST" bash "$SYNC" 2>&1)"
RC=$?
set -e
echo "$LOG" | sed 's/^/     | /'

assert "Exit-Code 1 bei Ablehnungen" test "$RC" -eq 1
assert "gültiges Template ersetzt alte Fassung" cmp -s "$SRC/templates/good.xml" "$DST/claude-good.xml"
assert "neues gültiges Template wird angelegt" cmp -s "$SRC/templates/other.xml" "$DST/claude-other.xml"
assert "my-*.xml unverändert" test "$(cat "$DST/my-foo.xml")" = 'MEINE'
assert "fremde Datei unverändert" test "$(cat "$DST/foreign.xml")" = 'FREMD'
assert "vorhandene my-claude-<name>.xml unverändert" test "$(cat "$DST/my-claude-has-my.xml")" = 'MEINE2'
assert "kein claude-has-my.xml angelegt" test ! -e "$DST/claude-has-my.xml"
assert "abgelehntes Template überschreibt nichts" test "$(cat "$DST/claude-evil.xml")" = 'BEHALTEN'
assert "Symlink-Ziel wird nicht beschrieben" test "$(cat "$T/outside.txt")" = 'AUSSEN'
assert "Ablehnung steht im Log" grep -q 'ABGELEHNT: evil' <<< "$LOG"
assert "Ablehnungsgrund steht im Log" grep -q 'Privileged muss false sein' <<< "$LOG"
assert "Pfad-Trick-Namen stehen als ungültig im Log" grep -q 'ungültiger Name' <<< "$LOG"
assert "kein Temp-Rest im Ziel" test -z "$(find "$DST" -name '.claude-*' -o -name '*.tmp.*')"
EXPECTED="claude-good.xml claude-evil.xml claude-linked.xml claude-other.xml foreign.xml my-claude-has-my.xml my-foo.xml"
ACTUAL="$(ls -A "$DST" | sort | tr '\n' ' ')"
WANT="$(printf '%s\n' $EXPECTED | sort | tr '\n' ' ')"
assert "Zielordner enthält genau die erwarteten Dateien" test "$ACTUAL" = "$WANT"
assert "nichts außerhalb des Zielordners angelegt" test "$(ls -A "$T" | sort | tr '
' ' ')" = "dst outside.txt src "

# Zweiter Lauf: nichts ändert sich (idempotent).
set +e
LOG2="$(SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$DST" bash "$SYNC" 2>&1)"
set -e
assert "zweiter Lauf meldet 'unverändert'" grep -q 'unverändert: good' <<< "$LOG2"
assert "zweiter Lauf lässt Inhalt gleich" cmp -s "$SRC/templates/good.xml" "$DST/claude-good.xml"

# Ohne Quelle (index fehlt): Abbruch, nichts verändert.
set +e
SYNC_SOURCE_DIR="$T/leer" TEMPLATES_DIR="$DST" bash "$SYNC" >/dev/null 2>&1
RC3=$?
set -e
assert "fehlende index.txt bricht mit Fehler ab" test "$RC3" -ne 0
assert "Abbruch ändert nichts" test "$(cat "$DST/my-foo.xml")" = 'MEINE'

echo
echo "$pass bestanden, $fail fehlgeschlagen"
[ "$fail" -eq 0 ]
