#!/bin/bash
# unraid-apps: Sync-Skript für das Unraid-Plugin "User Scripts" (läuft als root, stündlich).
# Lädt templates/index.txt und die dort genannten Templates von GitHub, prüft jedes
# Template selbst (eingebetteter Prüfer, PHP) und legt nur bestandene als
# neu-claude-<name>.xml in templates-user ab. Unraid nimmt bei Update/Bearbeiten die erste Datei mit
# passendem <Name> (natürlich sortiert): Die Vorlage muss hinter my-claude-<name>.xml sortieren, sonst
# gehen die eingetragenen Variablen verloren. Sobald my-claude-<name>.xml existiert (nicht leer), werden
# neu-claude-<name>.xml und claude-<name>.xml als erstes entfernt, auch ohne Internet. Steht ein Name nicht mehr in
# index.txt, werden seine Vorlagen entfernt. Eigene Dateien (my-*.xml u. a.) fasst es nie an.
# Dieses Skript wird in User Scripts eingefügt; ändert sich der Prüfer, muss es neu eingefügt werden.
# Der Prüfer unten ist aus unraid/validate-template.php erzeugt (tools/embed-validator.sh).
set -euo pipefail

readonly BASE_URL='https://raw.githubusercontent.com/even512/unraid-apps/main/'
readonly MAX_BYTES=65536
readonly MAX_ENTRIES=100
readonly NAME_RE='^[a-z0-9][a-z0-9-]{0,39}$'
LOCK_FILE='/var/run/claude-sync.lock'
DEADLINE_SECONDS=600

log() { printf '%s\n' "$*"; }
# Fremd-/Netzdaten fürs Log entschärfen: Steuerzeichen entfernen, Länge begrenzen.
clean() { printf '%s' "${1:0:300}" | tr -d '\000-\037\177'; }
# Ungültige Namen nur gefiltert und gekürzt ausgeben.
clean_name() { printf '%s' "${1:0:40}" | LC_ALL=C tr -cd 'a-z0-9-'; }

# Testschalter (nur per Umgebungsvariable). Jeder gesetzte Schalter wird deutlich gemeldet.
if [ -n "${SYNC_SOURCE_DIR:-}" ]; then
  log "WARNUNG TESTMODUS: SYNC_SOURCE_DIR ist gesetzt ($(clean "$SYNC_SOURCE_DIR")) - Templates kommen NICHT von GitHub."
fi
if [ -n "${TEMPLATES_DIR:-}" ]; then
  log "WARNUNG TESTMODUS: TEMPLATES_DIR ist gesetzt ($(clean "$TEMPLATES_DIR")) - Zielordner ist nicht der Unraid-Standard."
fi
if [ -n "${SYNC_LOCK_FILE:-}" ]; then
  log "WARNUNG TESTMODUS: SYNC_LOCK_FILE ist gesetzt ($(clean "$SYNC_LOCK_FILE")) - Sperrdatei ist nicht /var/run/claude-sync.lock."
  LOCK_FILE="$SYNC_LOCK_FILE"
fi
readonly LOCK_FILE
if [ -n "${SYNC_DEADLINE_SECONDS:-}" ]; then
  log "WARNUNG TESTMODUS: SYNC_DEADLINE_SECONDS ist gesetzt ($(clean "$SYNC_DEADLINE_SECONDS"))."
  # Nur Verkürzen ist erlaubt.
  # 10# erzwingt Dezimalzahlen (sonst gilt eine führende Null als Oktal und 008 bricht die Rechnung ab).
  if [[ "$SYNC_DEADLINE_SECONDS" =~ ^[0-9]{1,3}$ ]] && [ "$((10#$SYNC_DEADLINE_SECONDS))" -lt "$DEADLINE_SECONDS" ]; then
    DEADLINE_SECONDS="$((10#$SYNC_DEADLINE_SECONDS))"
  fi
fi
readonly DEADLINE_SECONDS
TEMPLATES_DIR="${TEMPLATES_DIR:-/boot/config/plugins/dockerMan/templates-user}"
START_SECONDS=$SECONDS

remaining() { printf '%s' "$((DEADLINE_SECONDS - (SECONDS - START_SECONDS)))"; }
check_deadline() {
  if [ "$(remaining)" -le 0 ]; then
    log "ABBRUCH: Zeitlimit von $DEADLINE_SECONDS Sekunden überschritten - Sync abgebrochen."
    exit 1
  fi
}

if ! command -v php >/dev/null 2>&1; then
  log "FEHLER: php nicht gefunden - Sync abgebrochen."
  exit 1
fi
if ! command -v flock >/dev/null 2>&1; then
  log "FEHLER: flock nicht gefunden - Sync abgebrochen."
  exit 1
fi

# Nur ein Lauf gleichzeitig.
if ! { exec 9>>"$LOCK_FILE"; } 2>/dev/null; then
  log "FEHLER: Sperrdatei $LOCK_FILE nicht nutzbar - Sync abgebrochen."
  exit 1
fi
if ! flock -n 9; then
  log "ABBRUCH: Sync läuft bereits (Sperre $LOCK_FILE belegt)."
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/validate.php" <<'VALIDATOR_PHP_EOF'
<?php
// Template-Prüfer für unraid-apps (Allowlist-Logik, alles Unbekannte wird abgelehnt).
// CLI: php validate-template.php <datei.xml> <name>
//   -> Exit 0 und genau "OK" auf stdout = ok; sonst abgelehnt (Grund auf stderr).
//   Der Aufrufer darf NUR Exit 0 UND stdout == "OK" als bestanden werten (fail-closed).
//   Tests binden die Datei per require ein und definieren vorher VALIDATOR_LIBRARY_ONLY.
// Diese Datei wird von CI und Tests genutzt UND per tools/embed-validator.sh in
// unraid/sync-templates.sh eingebettet. Änderungen nur hier, danach Einbettung neu erzeugen.
declare(strict_types=1);

const ALLOWED_IMAGE_PREFIX = 'even512/';
const ALLOWED_RAW_PREFIX = 'https://raw.githubusercontent.com/even512/';
const APPDATA_ROOT = '/mnt/user/appdata/claude-';
const RAW_ICON_BASE = 'https://raw.githubusercontent.com/even512/unraid-apps/main/icons/';
const MIN_HOST_PORT = 1024;
const MAX_TEMPLATE_BYTES = 65536;
const NAME_RE = '/\A[a-z0-9][a-z0-9-]{0,39}\z/';
const TAG_RE = '[a-z0-9][a-z0-9._-]{0,63}';
// Labels, die dockerMan aus dem Container liest (vom Image geerbt) und ohne sicheres Escaping in
// die Oberfläche schreibt bzw. die Funktionen einschalten. Jedes Template MUSS sie per Type="Label"
// überschreiben (dockerMan macht daraus -l, Container-Label schlägt Image-Label).
// Wert => erlaubte Werte (Wert und Default müssen identisch sein).
const REQUIRED_LABELS = [
    'net.unraid.docker.shell' => ['sh', 'bash'],
    'net.unraid.docker.tailscale.webui' => [''],
    'net.unraid.docker.tailscale.hostname' => [''],
];
const ALLOWED_CAP_ADD = ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE', 'FOWNER', 'NET_BIND_SERVICE', 'KILL'];

final class TemplateRejected extends Exception
{
}

function reject(string $reason): void
{
    throw new TemplateRejected($reason);
}

function safe(string $v): string
{
    return preg_replace('/[^\x20-\x7E]/', '?', substr($v, 0, 80)) ?? '?';
}

/**
 * Enger Zeichensatz für Freitext und Config-Attribute (Schutz vor XSS in der Unraid-Oberfläche,
 * auch bei doppeltem Dekodieren): Buchstaben, Ziffern, Leerzeichen und .,:;!?()/+_-
 * Ausgeschlossen sind u. a. & " ' ` < > [ ] { } $ = % und alle Steuerzeichen.
 */
function check_text(string $label, string $v): void
{
    if (preg_match('/\A[\p{L}\p{N} .,:;!?()\/+_-]*\z/u', $v) !== 1) {
        reject("$label: Zeichen nicht erlaubt (nur Buchstaben, Ziffern, Leerzeichen und .,:;!?()/+_-)");
    }
}

function check_empty(string $tag, string $v): void
{
    if (trim($v) !== '') {
        reject(safe($tag) . ' muss leer sein');
    }
}

function check_url(string $tag, string $v, string $pattern): void
{
    if (preg_match($pattern, $v) !== 1 || strpos($v, '..') !== false) {
        reject(safe($tag) . ' nicht erlaubt: ' . safe($v));
    }
}

function check_container_path(string $t): void
{
    if (preg_match('~\A/[A-Za-z0-9._/-]*\z~', $t) !== 1) {
        reject('Container-Pfad nicht erlaubt: ' . safe($t));
    }
    foreach (explode('/', $t) as $seg) {
        if ($seg === '..' || $seg === '.') {
            reject('Container-Pfad nicht erlaubt: ' . safe($t));
        }
    }
    $n = rtrim($t, '/');
    if ($n === '' || stripos($t, 'docker.sock') !== false) {
        reject('Container-Pfad nicht erlaubt: ' . safe($t));
    }
    foreach (['/var/run', '/var/lib/docker', '/run', '/proc', '/sys', '/dev', '/boot'] as $p) {
        if ($n === $p || strpos($n, $p . '/') === 0) {
            reject('Container-Pfad nicht erlaubt: ' . safe($t));
        }
    }
}

/**
 * Host-Pfad muss EXAKT /mnt/user/appdata/claude-<name> sein (kein Unterordner, kein Schrägstrich am Ende).
 * Grund: zwei verschachtelte Mounts (a und a/b) erlauben per Symlink im Container einen Host-Mount.
 */
function check_appdata(string $label, string $v, string $name): void
{
    if ($v !== APPDATA_ROOT . $name) {
        reject("Pfad nicht erlaubt ($label): " . safe($v) . ' (nur exakt ' . APPDATA_ROOT . $name . ')');
    }
}

function check_port(string $label, string $v, bool $allowEmpty, int $min = 1): void
{
    if ($v === '' && $allowEmpty) {
        return;
    }
    if (preg_match('/\A[0-9]{1,5}\z/', $v) !== 1 || (int)$v < $min || (int)$v > 65535) {
        reject("Port nicht erlaubt ($label): " . safe($v));
    }
}

/**
 * ExtraParams landet ungeescaped im docker-create-Befehl (Helpers.php xmlToCommand).
 * Pflicht ist daher genau eine Härtungszeile in fester Form:
 *   --security-opt=no-new-privileges --cap-drop=ALL --pids-limit=<1-4096> --memory=<16-16384>m
 *   --cpus=<0.1-8, max. 1 Nachkomma> [--cap-add=<Allowlist> ...] [--read-only]
 */
function check_extra_params(string $v): void
{
    $re = '/\A--security-opt=no-new-privileges --cap-drop=ALL'
        . ' --pids-limit=([1-9][0-9]{0,3}) --memory=([1-9][0-9]{1,4})m --cpus=([0-9](?:\.[0-9])?)'
        . '((?: --cap-add=[A-Z_]{1,20})*)( --read-only)?\z/';
    $msg = 'ExtraParams nicht erlaubt (Pflicht: Härtungszeile --security-opt=no-new-privileges --cap-drop=ALL --pids-limit=N --memory=Nm --cpus=N [--cap-add=...] [--read-only])';
    if (preg_match($re, $v, $m) !== 1) {
        reject($msg);
    }
    $pids = (int)$m[1];
    $mem = (int)$m[2];
    if ($pids < 1 || $pids > 4096) {
        reject('ExtraParams: --pids-limit muss 1 bis 4096 sein');
    }
    if ($mem < 16 || $mem > 16384) {
        reject('ExtraParams: --memory muss 16m bis 16384m sein');
    }
    if (preg_match('/\A(?:0\.[1-9]|[1-7](?:\.[0-9])?|8(?:\.0)?)\z/', $m[3]) !== 1) {
        reject('ExtraParams: --cpus muss 0.1 bis 8 sein');
    }
    $caps = $m[4] === '' ? [] : explode(' --cap-add=', substr($m[4], strlen(' --cap-add=')));
    if (count($caps) !== count(array_unique($caps))) {
        reject('ExtraParams: --cap-add doppelt');
    }
    foreach ($caps as $cap) {
        if (!in_array($cap, ALLOWED_CAP_ADD, true)) {
            reject('ExtraParams: --cap-add nicht erlaubt: ' . safe($cap));
        }
    }
}

/**
 * @param array{paths:int, labels:array<string,bool>} $state
 */
function validate_config(SimpleXMLElement $c, string $name, array &$state): void
{
    $allowed = ['Name', 'Target', 'Default', 'Mode', 'Description', 'Type', 'Display', 'Required', 'Mask'];
    $a = [];
    foreach ($c->attributes() ?? [] as $k => $v) {
        $k = (string)$k;
        if (!in_array($k, $allowed, true)) {
            reject('Config-Attribut nicht erlaubt: ' . safe($k));
        }
        $a[$k] = (string)$v;
        check_text("Config-Attribut $k", $a[$k]);
    }
    $value = (string)$c;
    check_text('Config-Wert', $value);

    $type = $a['Type'] ?? '';
    $target = $a['Target'] ?? '';
    $default = $a['Default'] ?? '';
    $mode = $a['Mode'] ?? '';
    $display = $a['Display'] ?? '';

    if (isset($a['Required']) && !in_array($a['Required'], ['true', 'false'], true)) {
        reject('Config-Attribut Required nicht erlaubt');
    }
    if (isset($a['Mask']) && !in_array($a['Mask'], ['true', 'false'], true)) {
        reject('Config-Attribut Mask nicht erlaubt');
    }
    if (isset($a['Display']) && !in_array($display, ['always', 'always-hide', 'advanced', 'advanced-hide'], true)) {
        reject('Config-Attribut Display nicht erlaubt');
    }

    switch ($type) {
        case 'Path':
            $state['paths']++;
            if ($state['paths'] > 1) {
                reject('Höchstens ein Path pro Template erlaubt');
            }
            if ($display !== 'always') {
                reject('Path-Display muss always sein');
            }
            check_appdata('Wert', $value, $name);
            check_appdata('Default', $default, $name);
            if (!in_array($mode, ['rw', 'ro'], true)) {
                reject('Path-Mode nicht erlaubt: ' . safe($mode));
            }
            check_container_path($target);
            break;
        case 'Port':
            if (in_array($display, ['always-hide', 'advanced-hide'], true)) {
                reject('Port-Display nicht erlaubt (kein -hide)');
            }
            check_port('Target', $target, false);
            check_port('Host-Port Wert', $value, false, MIN_HOST_PORT);
            check_port('Host-Port Default', $default, true, MIN_HOST_PORT);
            if (!in_array($mode, ['tcp', 'udp'], true)) {
                reject('Port-Mode nicht erlaubt: ' . safe($mode));
            }
            break;
        case 'Variable':
            if (in_array($display, ['always-hide', 'advanced-hide'], true)) {
                reject('Variable-Display nicht erlaubt (kein -hide)');
            }
            if (preg_match('/\A[A-Za-z_][A-Za-z0-9_]{0,63}\z/', $target) !== 1) {
                reject('Variable nicht erlaubt: ' . safe($target));
            }
            $up = strtoupper($target);
            foreach (['DOCKER_', 'LD_', 'NVIDIA_'] as $bad) {
                if (strpos($up, $bad) === 0) {
                    reject('Variable nicht erlaubt: ' . safe($target));
                }
            }
            if ($mode !== '') {
                reject('Variable-Mode muss leer sein');
            }
            if (($a['Mask'] ?? 'false') === 'true' && ($value !== '' || $default !== '')) {
                reject('Geheimnis im Template (Mask=true mit Wert)');
            }
            break;
        case 'Label':
            // Nur die Pflicht-Overrides aus REQUIRED_LABELS, jeweils genau einmal und mit festem Wert.
            if (!array_key_exists($target, REQUIRED_LABELS)) {
                reject('Label nicht erlaubt: ' . safe($target));
            }
            if (isset($state['labels'][$target])) {
                reject('Label mehrfach vorhanden: ' . safe($target));
            }
            $state['labels'][$target] = true;
            if (!in_array($value, REQUIRED_LABELS[$target], true) || $default !== $value) {
                reject('Label-Wert nicht erlaubt: ' . safe($target));
            }
            if (!in_array($display, ['always', 'always-hide'], true)) {
                reject('Label-Display muss always oder always-hide sein');
            }
            if ($mode !== '') {
                reject('Label-Mode muss leer sein');
            }
            if (($a['Mask'] ?? 'false') !== 'false') {
                reject('Label-Mask muss false sein');
            }
            // Ein Pflicht-Label mit leerem Wert würde in Unraid das Apply blockieren.
            if (($a['Required'] ?? '') !== 'false') {
                reject('Label-Required muss false sein');
            }
            break;
        default:
            reject('Config-Typ nicht erlaubt: ' . safe($type));
    }
}

function validate_template(string $raw, string $name): void
{
    if (preg_match(NAME_RE, $name) !== 1) {
        reject('Ungültiger Dienstname');
    }
    $len = strlen($raw);
    if ($len === 0) {
        reject('Datei ist leer');
    }
    if ($len > MAX_TEMPLATE_BYTES) {
        reject('Datei zu groß (max. ' . MAX_TEMPLATE_BYTES . ' Bytes)');
    }
    if (strpos($raw, "\0") !== false) {
        reject('NUL-Byte nicht erlaubt');
    }
    if (preg_match('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', $raw) === 1) {
        reject('Steuerzeichen nicht erlaubt');
    }
    if (preg_match('//u', $raw) !== 1) {
        reject('kein gültiges UTF-8');
    }
    if (preg_match('/<!\s*(DOCTYPE|ENTITY)/i', $raw) === 1) {
        reject('DOCTYPE/ENTITY nicht erlaubt');
    }
    if (preg_match('/\A(?:\xEF\xBB\xBF)?\s*<\?xml[^>]*encoding\s*=\s*["\']([^"\']+)["\']/', $raw, $m) === 1
        && strcasecmp($m[1], 'UTF-8') !== 0) {
        reject('Kodierung nicht erlaubt: ' . safe($m[1]));
    }

    $prev = libxml_use_internal_errors(true);
    $root = simplexml_load_string($raw, 'SimpleXMLElement', LIBXML_NONET | LIBXML_NOCDATA);
    libxml_clear_errors();
    libxml_use_internal_errors($prev);
    if (!($root instanceof SimpleXMLElement)) {
        reject('XML nicht lesbar');
    }
    if ($root->getName() !== 'Container') {
        reject('Wurzelelement muss Container sein');
    }
    if ($root->getNamespaces(true) !== []) {
        reject('Namespace nicht erlaubt');
    }
    foreach ($root->attributes() ?? [] as $k => $v) {
        if ((string)$k !== 'version' || preg_match('/\A[0-9]{1,3}\z/', (string)$v) !== 1) {
            reject('Wurzel-Attribut nicht erlaubt: ' . safe((string)$k));
        }
    }

    $emptyOnly = ['PostArgs', 'Shell', 'MyIP', 'CPUset', 'DateInstalled', 'TemplateURL'];
    $textOnly = ['Overview', 'Description', 'Category', 'Changes', 'Requires', 'Date'];
    // Felder mit eigener strenger Regel (dürfen z. B. [ ] : = enthalten); alles andere läuft durch check_text.
    $ownRule = ['Repository', 'Registry', 'Support', 'Project', 'WebUI', 'Icon', 'ExtraParams'];
    $link = '~\Ahttps://[A-Za-z0-9.-]+(/[A-Za-z0-9._/-]*)?\z~';
    $seen = [];
    $configs = 0;
    $state = ['paths' => 0, 'labels' => []];

    foreach ($root->children() as $el) {
        $tag = $el->getName();
        $stag = safe($tag);
        if ($el->count() > 0) {
            reject("Element $stag enthält Unterelemente");
        }
        $v = (string)$el;
        if (!in_array($tag, $ownRule, true) && !in_array($tag, $emptyOnly, true)) {
            check_text($stag, $v);
        }

        if ($tag === 'Config') {
            $configs++;
            if ($configs > 50) {
                reject('zu viele Config-Einträge');
            }
            validate_config($el, $name, $state);
            continue;
        }
        foreach ($el->attributes() ?? [] as $k => $unused) {
            reject("Attribut an Element $stag nicht erlaubt");
        }
        if (isset($seen[$tag])) {
            reject("Element $stag mehrfach vorhanden");
        }
        $seen[$tag] = true;

        if (in_array($tag, $emptyOnly, true)) {
            check_empty($tag, $v);
            continue;
        }
        if (in_array($tag, $textOnly, true)) {
            continue;
        }
        switch ($tag) {
            case 'Name':
                if ($v !== 'claude-' . $name) {
                    reject('Name muss claude-' . $name . ' sein');
                }
                break;
            case 'Repository':
                // Nur das eigene Image des Dienstes, immer mit Tag oder Digest.
                $re = '~\A' . preg_quote(ALLOWED_IMAGE_PREFIX . $name, '~')
                    . '(?::' . TAG_RE . '|@sha256:[0-9a-f]{64})\z~';
                if (preg_match($re, $v) !== 1) {
                    reject('Repository nicht erlaubt: ' . safe($v));
                }
                break;
            case 'Registry':
                if ($v !== 'https://hub.docker.com/r/' . ALLOWED_IMAGE_PREFIX . $name) {
                    reject('Registry nicht erlaubt: ' . safe($v));
                }
                break;
            case 'ExtraParams':
                check_extra_params($v);
                break;
            case 'Network':
                if ($v !== 'bridge') {
                    reject('Network muss bridge sein');
                }
                break;
            case 'Privileged':
                if ($v !== 'false') {
                    reject('Privileged muss false sein');
                }
                break;
            case 'Support':
            case 'Project':
                if ($v !== '') {
                    check_url($tag, $v, $link);
                }
                break;
            case 'WebUI':
                check_url('WebUI', $v, '~\Ahttp://\[IP\]:\[PORT:[0-9]{1,5}\](/[A-Za-z0-9._/-]*)?\z~');
                break;
            case 'Icon':
                check_url('Icon', $v, '~\A' . preg_quote(RAW_ICON_BASE . $name . '.png', '~') . '\z~');
                break;
            case 'Beta':
                if (!in_array($v, ['true', 'false', ''], true)) {
                    reject('Beta nicht erlaubt');
                }
                break;
            default:
                reject('Element nicht erlaubt: ' . $stag);
        }
    }
    foreach (['Name', 'Repository', 'Network', 'Privileged', 'WebUI', 'Icon', 'ExtraParams'] as $req) {
        if (!isset($seen[$req])) {
            reject("Pflichtelement $req fehlt");
        }
    }
    foreach (array_keys(REQUIRED_LABELS) as $label) {
        if (!isset($state['labels'][$label])) {
            reject("Pflicht-Label fehlt: $label (Config Type=Label, überschreibt das Image-Label)");
        }
    }
}

/**
 * CLI-Einstieg. Läuft IMMER, außer der Aufrufer hat VALIDATOR_LIBRARY_ONLY definiert (nur Tests).
 * Dadurch kann die eingebettete Kopie im Sync-Skript nicht stumm ohne Prüfung enden.
 * @param array<int,string> $argv
 */
function validator_main(array $argv): int
{
    if (PHP_SAPI !== 'cli') {
        fwrite(STDERR, "Nur als CLI nutzbar\n");
        return 2;
    }
    if (count($argv) !== 3) {
        fwrite(STDERR, "Aufruf: php validate-template.php <datei.xml> <name>\n");
        return 2;
    }
    $raw = is_file($argv[1]) && is_readable($argv[1]) ? file_get_contents($argv[1]) : false;
    if ($raw === false) {
        fwrite(STDERR, 'Abgelehnt (' . safe($argv[2]) . "): Datei nicht lesbar\n");
        return 1;
    }
    try {
        validate_template($raw, $argv[2]);
    } catch (TemplateRejected $e) {
        fwrite(STDERR, 'Abgelehnt (' . safe($argv[2]) . '): ' . $e->getMessage() . "\n");
        return 1;
    }
    echo "OK\n";
    return 0;
}

if (!defined('VALIDATOR_LIBRARY_ONLY')) {
    exit(validator_main(array_values(array_map('strval', $_SERVER['argv'] ?? []))));
}
VALIDATOR_PHP_EOF

# fetch <relativer Pfad> <Zieldatei>: lädt von der festen Basis-URL (bzw. aus SYNC_SOURCE_DIR im Test).
fetch() {
  local rel="$1" dest="$2" left
  left="$(remaining)"
  [ "$left" -gt 0 ] || return 1
  [ "$left" -le 30 ] || left=30
  if [ -n "${SYNC_SOURCE_DIR:-}" ]; then
    [ -f "$SYNC_SOURCE_DIR/$rel" ] || return 1
    cp -- "$SYNC_SOURCE_DIR/$rel" "$dest" || return 1
  else
    curl -q --fail --silent --show-error --proto '=https' --noproxy '*' \
      --connect-timeout 10 --max-time "$left" --retry 2 \
      --max-filesize "$MAX_BYTES" -o "$dest" "${BASE_URL}${rel}" 2>/dev/null || return 1
  fi
  [ "$(wc -c < "$dest")" -le "$MAX_BYTES" ]
}

# remove_own <Datei> <Grund>: entfernt eine vom Sync angelegte Vorlage. Nur reguläre Dateien oder
# der Symlink selbst, nie Ordner.
remove_own() {
  local f="$1" why="$2"
  if [ ! -L "$f" ] && [ ! -f "$f" ]; then
    return 0
  fi
  if rm -f -- "$f"; then
    log "entfernt: ${f##*/} ($why)"
  else
    log "FEHLER: ${f##*/} nicht entfernbar"
    failures=$((failures + 1))
  fi
}

mkdir -p "$TEMPLATES_DIR"

# Reste abgebrochener Läufe (mktemp-Dateien .claude-<name>.XXXXXX) entfernen: nur reguläre Dateien, enges Muster.
for f in "$TEMPLATES_DIR"/.claude-*.??????; do
  if [ ! -f "$f" ] || [ -L "$f" ]; then
    continue
  fi
  b="${f##*/}"
  if ! [[ "$b" =~ ^\.claude-[a-z0-9][a-z0-9-]{0,39}\.[A-Za-z0-9]{6}$ ]]; then
    continue
  fi
  if rm -f -- "$f"; then
    log "Rest entfernt: $b"
  fi
done

failures=0

# Vorlagen neben einer eigenen my-Datei entfernen: vor jedem Download und unabhängig von index.txt,
# damit es auch ohne Internet, bei zurückgezogenen Diensten und bei anderen Fehlern wirkt.
for f in "$TEMPLATES_DIR"/my-claude-*.xml; do
  if [ ! -f "$f" ] || [ -L "$f" ] || [ ! -s "$f" ]; then
    continue
  fi
  b="${f##*/}"
  n="${b#my-claude-}"
  n="${n%.xml}"
  if ! [[ "$n" =~ $NAME_RE ]]; then
    continue
  fi
  remove_own "$TEMPLATES_DIR/neu-claude-$n.xml" "$b existiert"
  remove_own "$TEMPLATES_DIR/claude-$n.xml" "$b existiert"
done

check_deadline
if ! fetch "templates/index.txt" "$WORK/index.txt"; then
  log "FEHLER: templates/index.txt nicht ladbar - Sync abgebrochen."
  exit 1
fi

declare -A listed=()
invalid_names=0
entries=0
overflow=0
while IFS= read -r line || [ -n "$line" ]; do
  check_deadline
  line="${line%$'\r'}"
  case "$line" in
    '' | '#'*) continue ;;
  esac
  entries=$((entries + 1))
  if [ "$entries" -gt "$MAX_ENTRIES" ]; then
    log "ABGELEHNT: mehr als $MAX_ENTRIES Einträge in index.txt - Rest ignoriert."
    failures=$((failures + 1))
    overflow=1
    break
  fi
  if ! [[ "$line" =~ $NAME_RE ]]; then
    log "ABGELEHNT: ungültiger Name in index.txt (gefiltert): '$(clean_name "$line")'"
    failures=$((failures + 1))
    invalid_names=$((invalid_names + 1))
    continue
  fi
  name="$line"
  listed[$name]=1
  target="$TEMPLATES_DIR/neu-claude-$name.xml"
  old="$TEMPLATES_DIR/claude-$name.xml"
  mine="$TEMPLATES_DIR/my-claude-$name.xml"

  if [ -e "$mine" ] || [ -L "$mine" ]; then
    if [ -f "$mine" ] && [ ! -L "$mine" ] && [ -s "$mine" ]; then
      log "übersprungen: $name (my-claude-$name.xml existiert, keine Vorlage nötig)"
    else
      log "übersprungen: $name (my-claude-$name.xml ist leer oder keine reguläre Datei - nichts gelöscht, bitte prüfen)"
    fi
    continue
  fi
  if [ -L "$target" ]; then
    log "ABGELEHNT: $name (Zieldatei ist ein Symlink)"
    failures=$((failures + 1))
    continue
  fi
  if [ -e "$target" ] && [ ! -f "$target" ]; then
    log "ABGELEHNT: $name (Zieldatei neu-claude-$name.xml ist keine reguläre Datei)"
    failures=$((failures + 1))
    continue
  fi
  if ! fetch "templates/$name.xml" "$WORK/$name.xml"; then
    log "ABGELEHNT: $name (Download fehlgeschlagen oder Datei zu groß)"
    failures=$((failures + 1))
    continue
  fi
  # Fail-closed: bestanden NUR bei Exit 0 UND stdout genau "OK".
  rc=0
  out="$(php "$WORK/validate.php" "$WORK/$name.xml" "$name" 2>"$WORK/err")" || rc=$?
  if [ "$rc" -ne 0 ] || [ "$out" != "OK" ]; then
    reason="$(clean "$(head -c 300 "$WORK/err")")"
    if [ "$rc" -eq 0 ]; then
      reason="Prüfer endete ohne OK - fail-closed"
    fi
    log "ABGELEHNT: $name - ${reason:-Prüfung fehlgeschlagen}"
    failures=$((failures + 1))
    continue
  fi
  if [ -f "$target" ] && cmp -s "$WORK/$name.xml" "$target"; then
    log "unverändert: $name"
    remove_own "$old" "alter Dateiname"
    continue
  fi
  if ! tmp="$(mktemp "$TEMPLATES_DIR/.claude-$name.XXXXXX")"; then
    log "ABGELEHNT: $name (Temp-Datei im Zielordner nicht anlegbar)"
    failures=$((failures + 1))
    continue
  fi
  if ! { cp -- "$WORK/$name.xml" "$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$target"; }; then
    rm -f -- "$tmp"
    log "ABGELEHNT: $name (Schreiben fehlgeschlagen)"
    failures=$((failures + 1))
    continue
  fi
  log "aktualisiert: $name -> neu-claude-$name.xml"
  remove_own "$old" "alter Dateiname"
done < "$WORK/index.txt"
check_deadline

# Zurückgezogene Templates entfernen: neu-claude-<name>.xml und claude-<name>.xml, deren Name nicht mehr
# in index.txt steht. Nur diese beiden Muster (reguläre Dateien oder Symlinks, nie Ordner), nie my-*.xml.
# Fail-safe: Gelöscht wird nur nach einem fehlerfreien Lauf mit mindestens einem gültigen Namen und ohne
# ungültige Zeile in index.txt. Eine leere, kaputte oder abgeschnittene Liste löscht nie etwas.
if [ "$failures" -eq 0 ] && [ "$overflow" -eq 0 ] && [ "$invalid_names" -eq 0 ] && [ "${#listed[@]}" -gt 0 ]; then
  for f in "$TEMPLATES_DIR"/claude-*.xml "$TEMPLATES_DIR"/neu-claude-*.xml; do
    if [ -L "$f" ]; then
      :
    elif [ ! -f "$f" ]; then
      continue
    fi
    b="${f##*/}"
    n="${b#neu-}"
    n="${n#claude-}"
    n="${n%.xml}"
    if ! [[ "$n" =~ $NAME_RE ]] || [ -n "${listed[$n]+x}" ]; then
      continue
    fi
    remove_own "$f" "nicht mehr in index.txt"
  done
else
  log "Löschen übersprungen: Lauf mit Fehlern ($failures), ungültigen Zeilen ($invalid_names) oder ohne gültigen Eintrag (${#listed[@]}) - zurückgezogene Templates bleiben liegen."
fi

if [ "$failures" -gt 0 ]; then
  log "Fertig mit $failures Ablehnung(en)."
  exit 1
fi
log "Fertig."
