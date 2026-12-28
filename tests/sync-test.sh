#!/bin/bash
# shellcheck disable=SC2001,SC2012,SC2086
# Test des Sync-Skripts mit lokalem Fake-Download (SYNC_SOURCE_DIR) und Wegwerf-Zielordner.
# Braucht php (echter Prüfer) und flock. Aufruf: bash tests/sync-test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SYNC="$ROOT/unraid/sync-templates.sh"
FIX="$ROOT/tests/fixtures"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
# Sperrdatei im Wegwerf-Ordner (der echte Pfad /var/run/claude-sync.lock braucht root).
export SYNC_LOCK_FILE="$T/sync.lock"

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; }
assert() { # assert <Beschreibung> <Befehl...>
  local d="$1"; shift
  if "$@"; then ok "$d"; else bad "$d"; fi
}
show() { echo "$1" | sed 's/^/     | /'; }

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
mk_valid empty-my
mk_valid dir-my
mk_valid link-my
mk_valid odd-old
sed -i 's|<Privileged>false</Privileged>|<Privileged>true</Privileged>|' "$SRC/templates/evil.xml"
# Datei mit Pfad-Trick-Name existiert im Quellordner, darf aber nie gelesen werden.
mkdir -p "$SRC/etc"
cp "$SRC/templates/good.xml" "$SRC/etc/passwd.xml"
cp "$SRC/templates/good.xml" "$SRC/templates/..xml"
cp "$SRC/templates/good.xml" "$SRC/templates/-bad.xml"

printf '%s\r\n' good other has-my linked evil empty-my dir-my link-my odd-old '../etc/passwd' 'Bad_Name' 'a b' '..' '/abs' 'good;touch x' '-bad' > "$SRC/templates/index.txt"
printf '\033[31mrot\033[0m\n# Kommentar\n\nmissing\n' >> "$SRC/templates/index.txt"

# Vorhandene Dateien im Ziel.
echo 'MEINE' > "$DST/my-foo.xml"
echo 'FREMD' > "$DST/foreign.xml"
echo 'MEINE2' > "$DST/my-claude-has-my.xml"
echo 'MEINE3' > "$DST/my-claude-gone.xml"
echo 'ALT' > "$DST/claude-good.xml"
# my-Datei vorhanden: alte und neue Vorlage müssen weg.
echo 'LEERE-VORLAGE' > "$DST/claude-has-my.xml"
echo 'LEERE-VORLAGE' > "$DST/neu-claude-has-my.xml"
# my-Datei leer, Ordner oder Symlink: nichts löschen, nichts überschreiben.
: > "$DST/my-claude-empty-my.xml"
mkdir "$DST/my-claude-dir-my.xml"
echo 'AUSSEN3' > "$T/outside3.txt"
ln -s "$T/outside3.txt" "$DST/my-claude-link-my.xml"
for n in empty-my dir-my link-my; do
  echo 'ALT-BLEIBT' > "$DST/claude-$n.xml"
  echo 'NEU-BLEIBT' > "$DST/neu-claude-$n.xml"
done
# my-Datei vorhanden, alte Vorlage ist ein Symlink, neue ein Ordner.
echo 'MEINE4' > "$DST/my-claude-odd-old.xml"
echo 'AUSSEN4' > "$T/outside4.txt"
ln -s "$T/outside4.txt" "$DST/claude-odd-old.xml"
mkdir "$DST/neu-claude-odd-old.xml"
# Download schlägt fehl: die alte Vorlage bleibt.
echo 'ALT-MISSING' > "$DST/claude-missing.xml"
echo 'BEHALTEN' > "$DST/claude-evil.xml"
echo 'ZURUECKGEZOGEN' > "$DST/claude-gone.xml"
echo 'ZURUECKGEZOGEN' > "$DST/neu-claude-gone.xml"
echo 'ZURUECKGEZOGEN' > "$DST/claude-lost.xml"
echo 'FREMDNAME' > "$DST/claude-Fremd_Name.xml"
mkdir "$DST/claude-ordner.xml"
echo 'AUSSEN' > "$T/outside.txt"
ln -s "$T/outside.txt" "$DST/neu-claude-linked.xml"
echo 'ALT-LINKED' > "$DST/claude-linked.xml"
# Reste abgebrochener Läufe: nur reguläre Dateien mit exaktem mktemp-Muster werden entfernt.
echo 'REST' > "$DST/.claude-good.Ab12Cd"
echo 'KEINREST' > "$DST/.claude-good.toolong7"
echo 'AUSSEN2' > "$T/outside2.txt"
ln -s "$T/outside2.txt" "$DST/.claude-sym.Zz99Yy"

set +e
LOG="$(SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$DST" bash "$SYNC" 2>&1)"
RC=$?
set -e
show "$LOG"

assert "Exit-Code 1 bei Ablehnungen" test "$RC" -eq 1
assert "Umstieg: gültiges Template liegt unter neuem Namen" cmp -s "$SRC/templates/good.xml" "$DST/neu-claude-good.xml"
assert "Umstieg: alte claude-good.xml entfernt" test ! -e "$DST/claude-good.xml"
assert "neues gültiges Template wird angelegt" cmp -s "$SRC/templates/other.xml" "$DST/neu-claude-other.xml"
assert "my-*.xml unverändert" test "$(cat "$DST/my-foo.xml")" = 'MEINE'
assert "fremde Datei unverändert" test "$(cat "$DST/foreign.xml")" = 'FREMD'
assert "vorhandene my-claude-<name>.xml unverändert" test "$(cat "$DST/my-claude-has-my.xml")" = 'MEINE2'
assert "my vorhanden: alte Vorlage entfernt" test ! -e "$DST/claude-has-my.xml"
assert "my vorhanden: neue Vorlage entfernt" test ! -e "$DST/neu-claude-has-my.xml"
assert "my vorhanden: Entfernen steht im Log" grep -qF 'entfernt: neu-claude-has-my.xml' <<< "$LOG"
for n in empty-my dir-my link-my; do
  assert "$n: alte Vorlage bleibt" test "$(cat "$DST/claude-$n.xml")" = 'ALT-BLEIBT'
  assert "$n: Vorlage nicht überschrieben" test "$(cat "$DST/neu-claude-$n.xml")" = 'NEU-BLEIBT'
  assert "$n: wird gemeldet" grep -qF "übersprungen: $n (my-claude-$n.xml ist leer" <<< "$LOG"
done
assert "leere my-Datei bleibt" test -f "$DST/my-claude-empty-my.xml"
assert "my-Ordner bleibt" test -d "$DST/my-claude-dir-my.xml"
assert "my-Symlink bleibt" test -L "$DST/my-claude-link-my.xml"
assert "my-Symlink-Ziel unverändert" test "$(cat "$T/outside3.txt")" = 'AUSSEN3'
assert "alte Vorlage als Symlink: Link entfernt" test ! -L "$DST/claude-odd-old.xml"
assert "alte Vorlage als Symlink: Ziel unverändert" test "$(cat "$T/outside4.txt")" = 'AUSSEN4'
assert "Ordner neu-claude-odd-old.xml bleibt" test -d "$DST/neu-claude-odd-old.xml"
assert "abgelehnt (Symlink-Ziel): alte Vorlage bleibt" test "$(cat "$DST/claude-linked.xml")" = 'ALT-LINKED'
assert "Download-Fehler: alte Vorlage bleibt" test "$(cat "$DST/claude-missing.xml")" = 'ALT-MISSING'
assert "abgelehntes Template überschreibt nichts" test "$(cat "$DST/claude-evil.xml")" = 'BEHALTEN'
assert "Symlink-Ziel wird nicht beschrieben" test "$(cat "$T/outside.txt")" = 'AUSSEN'
assert "Ablehnung steht im Log" grep -q 'ABGELEHNT: evil' <<< "$LOG"
assert "Ablehnungsgrund steht im Log" grep -q 'Privileged muss false sein' <<< "$LOG"
assert "Pfad-Trick-Namen stehen als ungültig im Log" grep -q 'ungültiger Name' <<< "$LOG"
# S2: ungültige Namen nur gefiltert (a-z0-9-) und ohne Steuerzeichen im Log
assert "S2: ungültiger Name gefiltert geloggt" grep -qF "(gefiltert): 'goodtouchx'" <<< "$LOG"
assert "S2: Escape-Sequenz gefiltert geloggt" grep -qF "(gefiltert): '31mrot0m'" <<< "$LOG"
assert "S2: kein Steuerzeichen im Log" test -z "$(printf '%s' "$LOG" | tr -d '\n' | LC_ALL=C tr -d '\040-\176\200-\377')"
# H4: Name mit führendem Bindestrich ist ungültig
assert "H4: Name '-bad' ungültig" grep -qF "(gefiltert): '-bad'" <<< "$LOG"
assert "H4: kein claude--bad.xml" test ! -e "$DST/claude--bad.xml"
# S6: Testschalter deutlich gemeldet
assert "S6: SYNC_SOURCE_DIR gemeldet" grep -q 'WARNUNG TESTMODUS: SYNC_SOURCE_DIR' <<< "$LOG"
assert "S6: TEMPLATES_DIR gemeldet" grep -q 'WARNUNG TESTMODUS: TEMPLATES_DIR' <<< "$LOG"
# S5: Temp-Reste
assert "S5: Temp-Rest mit mktemp-Muster entfernt" test ! -e "$DST/.claude-good.Ab12Cd"
assert "S5: Datei außerhalb des Musters bleibt" test "$(cat "$DST/.claude-good.toolong7")" = 'KEINREST'
assert "S5: Symlink mit Muster bleibt" test -L "$DST/.claude-sym.Zz99Yy"
assert "S5: Symlink-Ziel unverändert" test "$(cat "$T/outside2.txt")" = 'AUSSEN2'
# S7: zurückgezogene Templates
assert "S7: Lauf mit Fehlern löscht nichts (claude-lost.xml bleibt)" test "$(cat "$DST/claude-lost.xml")" = 'ZURUECKGEZOGEN'
assert "my vorhanden, nicht gelistet, Fehlerlauf: alte Vorlage entfernt" test ! -e "$DST/claude-gone.xml"
assert "my vorhanden, nicht gelistet, Fehlerlauf: neue Vorlage entfernt" test ! -e "$DST/neu-claude-gone.xml"
assert "S7: kein 'entfernt' im Log bei Fehlerlauf" test -z "$(grep -F '(nicht mehr in index.txt)' <<< "$LOG" || true)"
assert "S7: Überspringen des Löschens steht im Log" grep -q 'Löschen übersprungen' <<< "$LOG"
assert "S6: SYNC_LOCK_FILE gemeldet" grep -q 'WARNUNG TESTMODUS: SYNC_LOCK_FILE' <<< "$LOG"
assert "Sperrdatei-Standard ist /var/run/claude-sync.lock" grep -qF "LOCK_FILE='/var/run/claude-sync.lock'" "$SYNC"
assert "S7: my-claude-gone.xml bleibt" test "$(cat "$DST/my-claude-gone.xml")" = 'MEINE3'
assert "S7: claude-<ungültiger Name>.xml bleibt" test "$(cat "$DST/claude-Fremd_Name.xml")" = 'FREMDNAME'
assert "S7: Ordner claude-ordner.xml bleibt" test -d "$DST/claude-ordner.xml"
assert "S7: abgelehntes, aber gelistetes Template bleibt" test -e "$DST/claude-evil.xml"
assert "kein neuer Temp-Rest im Ziel" test -z "$(find "$DST" -name '.claude-*' ! -name '.claude-good.toolong7' ! -name '.claude-sym.Zz99Yy')"
EXPECTED="claude-lost.xml neu-claude-good.xml claude-evil.xml claude-linked.xml neu-claude-linked.xml neu-claude-other.xml claude-Fremd_Name.xml claude-ordner.xml claude-missing.xml claude-empty-my.xml claude-dir-my.xml claude-link-my.xml neu-claude-empty-my.xml neu-claude-dir-my.xml neu-claude-link-my.xml neu-claude-odd-old.xml my-claude-empty-my.xml my-claude-dir-my.xml my-claude-link-my.xml my-claude-odd-old.xml foreign.xml my-claude-has-my.xml my-claude-gone.xml my-foo.xml .claude-good.toolong7 .claude-sym.Zz99Yy"
ACTUAL="$(ls -A "$DST" | sort | tr '\n' ' ')"
WANT="$(printf '%s\n' $EXPECTED | sort | tr '\n' ' ')"
assert "Zielordner enthält genau die erwarteten Dateien" test "$ACTUAL" = "$WANT"
assert "nichts außerhalb des Zielordners angelegt" test "$(ls -A "$T" | sort | tr '
' ' ')" = "dst outside.txt outside2.txt outside3.txt outside4.txt src sync.lock "

# Zweiter Lauf: nichts ändert sich (idempotent).
set +e
LOG2="$(SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$DST" bash "$SYNC" 2>&1)"
set -e
assert "zweiter Lauf meldet 'unverändert'" grep -q 'unverändert: good' <<< "$LOG2"
assert "zweiter Lauf lässt Inhalt gleich" cmp -s "$SRC/templates/good.xml" "$DST/neu-claude-good.xml"

# Ohne Quelle (index fehlt): Abbruch, nichts verändert.
set +e
SYNC_SOURCE_DIR="$T/leer" TEMPLATES_DIR="$DST" bash "$SYNC" >/dev/null 2>&1
RC3=$?
set -e
assert "fehlende index.txt bricht mit Fehler ab" test "$RC3" -ne 0
assert "Abbruch ändert nichts" test "$(cat "$DST/my-foo.xml")" = 'MEINE'
assert "Abbruch entfernt keine Templates" test -e "$DST/neu-claude-other.xml"

# S1: Prüfer-Stub mit Exit 0 ohne Ausgabe (bzw. falscher Ausgabe) -> fail-closed, nichts geschrieben.
for variant in leer falsch exit1; do
  BIN="$T/stub-$variant"
  mkdir -p "$BIN"
  case "$variant" in
    leer) printf '#!/bin/sh\nexit 0\n' > "$BIN/php" ;;
    falsch) printf '#!/bin/sh\necho "OK, alles gut"\nexit 0\n' > "$BIN/php" ;;
    exit1) printf '#!/bin/sh\necho OK\nexit 1\n' > "$BIN/php" ;;
  esac
  chmod +x "$BIN/php"
  D1="$T/dst-$variant"
  mkdir -p "$D1"
  set +e
  LOG4="$(PATH="$BIN:$PATH" SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$D1" bash "$SYNC" 2>&1)"
  RC4=$?
  set -e
  assert "S1 ($variant): Exit-Code 1" test "$RC4" -eq 1
  assert "S1 ($variant): kein Template geschrieben" test -z "$(ls -A "$D1")"
  assert "S1 ($variant): Ablehnung im Log" grep -q 'ABGELEHNT: good' <<< "$LOG4"
done

# S3: curl-Aufruf (Fake-curl protokolliert die Argumente und scheitert).
CBIN="$T/fake-curl"
mkdir -p "$CBIN"
cat > "$CBIN/curl" <<CURLEOF
#!/bin/sh
for a in "\$@"; do printf '%s\n' "\$a"; done > "$T/curl-args"
exit 22
CURLEOF
chmod +x "$CBIN/curl"
mkdir -p "$T/dst-curl"
set +e
env -u SYNC_SOURCE_DIR PATH="$CBIN:$PATH" TEMPLATES_DIR="$T/dst-curl" bash "$SYNC" >/dev/null 2>&1
RC5=$?
set -e
assert "S3: ohne Download Abbruch" test "$RC5" -ne 0
assert "S3: -q ist erstes curl-Argument" test "$(head -n 1 "$T/curl-args" 2>/dev/null)" = '-q'
assert "S3: Wert von --noproxy ist *" test "$(grep -A1 -xF -- '--noproxy' "$T/curl-args" | tail -n 1)" = '*'
assert "S3: nur https erlaubt" grep -qxF -- '=https' "$T/curl-args"

# S4: Sperre - läuft schon ein Sync, bricht der zweite ab und ändert nichts.
mkdir -p "$T/dst-lock"
exec 8>>"$SYNC_LOCK_FILE"
flock -n 8
set +e
LOG6="$(SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$T/dst-lock" bash "$SYNC" 2>&1)"
RC6=$?
set -e
flock -u 8
exec 8>&-
assert "S4: zweiter Lauf bricht ab" test "$RC6" -eq 1
assert "S4: Meldung 'läuft bereits'" grep -q 'läuft bereits' <<< "$LOG6"
assert "S4: gesperrter Lauf schreibt nichts" test -z "$(ls -A "$T/dst-lock")"

# S4: Gesamt-Deadline (Testschalter darf nur verkürzen).
mkdir -p "$T/dst-deadline"
set +e
LOG7="$(SYNC_DEADLINE_SECONDS=0 SYNC_SOURCE_DIR="$SRC" TEMPLATES_DIR="$T/dst-deadline" bash "$SYNC" 2>&1)"
RC7=$?
set -e
assert "S4: abgelaufene Deadline bricht ab" test "$RC7" -eq 1
assert "S4: Meldung Zeitlimit" grep -q 'Zeitlimit' <<< "$LOG7"
assert "S4/S6: Deadline-Testschalter gemeldet" grep -q 'WARNUNG TESTMODUS: SYNC_DEADLINE_SECONDS' <<< "$LOG7"
assert "S4: nach Deadline nichts geschrieben" test -z "$(ls -A "$T/dst-deadline")"

# S7: fehlerfreier Lauf mit gültigem Eintrag entfernt zurückgezogene Templates (nur claude-<gültiger Name>.xml).
SRC3="$T/src3"
DST3="$T/dst3"
mkdir -p "$SRC3/templates" "$DST3"
sed "s/hello/good/g" "$FIX/valid-hello.xml" > "$SRC3/templates/good.xml"
printf 'good\n# Kommentar\n' > "$SRC3/templates/index.txt"
echo 'ZURUECKGEZOGEN' > "$DST3/claude-gone.xml"
echo 'ZURUECKGEZOGEN' > "$DST3/neu-claude-gone.xml"
echo 'ZURUECKGEZOGEN' > "$DST3/claude-lost.xml"
echo 'ZURUECKGEZOGEN' > "$DST3/neu-claude-lost.xml"
echo 'FREMDNAME' > "$DST3/neu-claude-Fremd_Name.xml"
mkdir "$DST3/neu-claude-ordner.xml"
echo 'MEINE3' > "$DST3/my-claude-gone.xml"
echo 'FREMDNAME' > "$DST3/claude-Fremd_Name.xml"
mkdir "$DST3/claude-ordner.xml"
set +e
LOG8="$(SYNC_SOURCE_DIR="$SRC3" TEMPLATES_DIR="$DST3" bash "$SYNC" 2>&1)"
RC8=$?
set -e
assert "S7: fehlerfreier Lauf Exit 0" test "$RC8" -eq 0
assert "S7: claude-gone.xml (mit my) entfernt" test ! -e "$DST3/claude-gone.xml"
assert "S7: neu-claude-gone.xml (mit my) entfernt" test ! -e "$DST3/neu-claude-gone.xml"
assert "S7: claude-lost.xml im Sauberlauf entfernt" test ! -e "$DST3/claude-lost.xml"
assert "S7: neu-claude-lost.xml im Sauberlauf entfernt" test ! -e "$DST3/neu-claude-lost.xml"
assert "S7: neu-claude-<ungültiger Name>.xml bleibt" test "$(cat "$DST3/neu-claude-Fremd_Name.xml")" = 'FREMDNAME'
assert "S7: Ordner neu-claude-ordner.xml bleibt" test -d "$DST3/neu-claude-ordner.xml"
assert "S7: Entfernung steht im Log" grep -qF 'entfernt: claude-lost.xml (nicht mehr in index.txt)' <<< "$LOG8"
assert "S7: my-claude-gone.xml bleibt" test "$(cat "$DST3/my-claude-gone.xml")" = 'MEINE3'
assert "S7: claude-<ungültiger Name>.xml bleibt" test "$(cat "$DST3/claude-Fremd_Name.xml")" = 'FREMDNAME'
assert "S7: Ordner claude-ordner.xml bleibt" test -d "$DST3/claude-ordner.xml"

# S7 (Fail-safe): leere / nur-Kommentar- / teilweise ungültige index.txt löscht nie etwas.
for variant in leer kommentar ungueltig; do
  S8="$T/src-$variant"
  D8="$T/dst-del-$variant"
  mkdir -p "$S8/templates" "$D8"
  cp "$SRC3/templates/good.xml" "$S8/templates/good.xml"
  case "$variant" in
    leer) : > "$S8/templates/index.txt" ;;
    kommentar) printf '# nur Kommentar\n\n# noch einer\n' > "$S8/templates/index.txt" ;;
    ungueltig) printf 'good\nBad_Name\n' > "$S8/templates/index.txt" ;;
  esac
  echo 'ZURUECKGEZOGEN' > "$D8/claude-gone.xml"
  echo 'ZWEI' > "$D8/claude-zwei.xml"
  echo 'DREI' > "$D8/neu-claude-drei.xml"
  set +e
  LOG9="$(SYNC_SOURCE_DIR="$S8" TEMPLATES_DIR="$D8" bash "$SYNC" 2>&1)"
  set -e
  assert "S7 ($variant): claude-gone.xml bleibt" test "$(cat "$D8/claude-gone.xml")" = 'ZURUECKGEZOGEN'
  assert "S7 ($variant): claude-zwei.xml bleibt" test "$(cat "$D8/claude-zwei.xml")" = 'ZWEI'
  assert "S7 ($variant): neu-claude-drei.xml bleibt" test "$(cat "$D8/neu-claude-drei.xml")" = 'DREI'
  assert "S7 ($variant): Überspringen im Log gemeldet" grep -q 'Löschen übersprungen' <<< "$LOG9"
  assert "S7 ($variant): nichts 'entfernt'" test -z "$(grep -F '(nicht mehr in index.txt)' <<< "$LOG9" || true)"
done

# S4: SYNC_DEADLINE_SECONDS mit führender Null (008 ist als Oktal ungültig) wird dezimal gelesen.
D10="$T/dst-lead0"
mkdir -p "$D10"
set +e
LOG10="$(SYNC_DEADLINE_SECONDS=008 SYNC_SOURCE_DIR="$SRC3" TEMPLATES_DIR="$D10" bash "$SYNC" 2>&1)"
RC10=$?
set -e
show "$LOG10"
assert "S4: Deadline 008 (führende Null) läuft sauber durch" test "$RC10" -eq 0
assert "S4: Deadline 008 schreibt das Template" cmp -s "$SRC3/templates/good.xml" "$D10/neu-claude-good.xml"

# Umstieg bei unveränderter neuer Vorlage: die alte Datei wird trotzdem entfernt.
echo 'ALT' > "$D10/claude-good.xml"
LOG11="$(SYNC_SOURCE_DIR="$SRC3" TEMPLATES_DIR="$D10" bash "$SYNC" 2>&1)"
assert "Umstieg (unverändert): gemeldet" grep -q 'unverändert: good' <<< "$LOG11"
assert "Umstieg (unverändert): alte Datei entfernt" test ! -e "$D10/claude-good.xml"
assert "Umstieg (unverändert): neue Datei bleibt" cmp -s "$SRC3/templates/good.xml" "$D10/neu-claude-good.xml"

# Reihenfolge wie in dockerMan getUserTemplate(): natürlich sortiert ohne Groß/Klein, erste Datei gewinnt.
first_of() {
  # shellcheck disable=SC2016  # PHP-Variablen, die Shell soll nichts einsetzen
  php -r '$a = array_slice($argv, 1); array_multisort($a, SORT_NATURAL | SORT_FLAG_CASE); echo $a[0];' -- "$@"
}
assert "Sortierung: my- kommt vor neu-" test "$(first_of neu-claude-good.xml my-claude-good.xml)" = 'my-claude-good.xml'
assert "Sortierung: alter Name käme vor my- (Ursache)" test "$(first_of my-claude-good.xml claude-good.xml)" = 'claude-good.xml'

# Unraid speichert die Werte in my-claude-<name>.xml: der nächste Lauf räumt die Vorlage weg.
echo 'WERTE' > "$D10/my-claude-good.xml"
SYNC_SOURCE_DIR="$SRC3" TEMPLATES_DIR="$D10" bash "$SYNC" >/dev/null 2>&1
assert "nach dem Anlegen bleibt nur die my-Datei" test "$(ls -A "$D10")" = 'my-claude-good.xml'
assert "my-Datei unverändert" test "$(cat "$D10/my-claude-good.xml")" = 'WERTE'

# Ohne Internet (index.txt nicht ladbar) wird neben der my-Datei trotzdem aufgeräumt.
echo 'ALT' > "$D10/claude-good.xml"
echo 'NEU' > "$D10/neu-claude-good.xml"
echo 'ANDERE' > "$D10/neu-claude-other.xml"
set +e
SYNC_SOURCE_DIR="$T/leer" TEMPLATES_DIR="$D10" bash "$SYNC" >/dev/null 2>&1
RC12=$?
set -e
assert "offline: Abbruch mit Fehler" test "$RC12" -ne 0
assert "offline: Vorlagen neben my-Datei entfernt" test ! -e "$D10/claude-good.xml" -a ! -e "$D10/neu-claude-good.xml"
assert "offline: Vorlage ohne my-Datei bleibt" test "$(cat "$D10/neu-claude-other.xml")" = 'ANDERE'

# Ziel ist ein Ordner: ablehnen, nichts löschen, nichts hineinschreiben.
D13="$T/dst-dirtarget"
mkdir -p "$D13/neu-claude-good.xml"
echo 'ALT' > "$D13/claude-good.xml"
set +e
LOG13="$(SYNC_SOURCE_DIR="$SRC3" TEMPLATES_DIR="$D13" bash "$SYNC" 2>&1)"
RC13=$?
set -e
assert "Ordner als Ziel: Exit 1" test "$RC13" -eq 1
assert "Ordner als Ziel: abgelehnt" grep -q 'ABGELEHNT: good (Zieldatei' <<< "$LOG13"
assert "Ordner als Ziel: alte Vorlage bleibt" test "$(cat "$D13/claude-good.xml")" = 'ALT'
assert "Ordner als Ziel: Ordner bleibt leer" test -z "$(ls -A "$D13/neu-claude-good.xml")"

echo
echo "$pass bestanden, $fail fehlgeschlagen"
[ "$fail" -eq 0 ]
