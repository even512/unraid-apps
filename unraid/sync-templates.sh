#!/bin/bash
# unraid-apps: Sync-Skript für das Unraid-Plugin "User Scripts" (läuft als root, stündlich).
# Lädt templates/index.txt und die dort genannten Templates von GitHub, prüft jedes
# Template selbst (eingebetteter Prüfer, PHP) und legt nur bestandene als
# claude-<name>.xml in templates-user ab. Eigenen Dateien (my-*.xml u. a.) fasst es nie an.
# Dieses Skript wird einmal in User Scripts eingefügt und danach nicht mehr geändert.
# Der Prüfer unten ist aus unraid/validate-template.php erzeugt (tools/embed-validator.sh).
set -euo pipefail

readonly BASE_URL='https://raw.githubusercontent.com/even512/unraid-apps/main/'
readonly MAX_BYTES=65536
readonly MAX_ENTRIES=100
readonly NAME_RE='^[a-z0-9-]{1,40}$'
# Testschalter (nur per Umgebungsvariable): TEMPLATES_DIR und SYNC_SOURCE_DIR
TEMPLATES_DIR="${TEMPLATES_DIR:-/boot/config/plugins/dockerMan/templates-user}"

log() { printf '%s\n' "$*"; }

if ! command -v php >/dev/null 2>&1; then
  log "FEHLER: php nicht gefunden - Sync abgebrochen."
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/validate.php" <<'VALIDATOR_PHP_EOF'
<?php
// Template-Prüfer für unraid-apps (Allowlist-Logik, alles Unbekannte wird abgelehnt).
// CLI: php validate-template.php <datei.xml> <name>   -> Exit 0 = ok, 1 = abgelehnt (Grund auf stderr)
// Diese Datei wird von CI und Tests genutzt UND per tools/embed-validator.sh in
// unraid/sync-templates.sh eingebettet. Änderungen nur hier, danach Einbettung neu erzeugen.
declare(strict_types=1);

const ALLOWED_IMAGE_PREFIX = 'even512/';
const ALLOWED_RAW_PREFIX = 'https://raw.githubusercontent.com/even512/';
const APPDATA_ROOT = '/mnt/user/appdata/claude-';
const RAW_ICON_BASE = 'https://raw.githubusercontent.com/even512/unraid-apps/main/icons/';
const MIN_HOST_PORT = 1024;
const MAX_TEMPLATE_BYTES = 65536;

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
        reject("$tag muss leer sein");
    }
}

function check_url(string $tag, string $v, string $pattern): void
{
    if (preg_match($pattern, $v) !== 1 || strpos($v, '..') !== false) {
        reject("$tag nicht erlaubt: " . safe($v));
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

function check_appdata(string $label, string $v, string $name): void
{
    $re = '~\A' . preg_quote(APPDATA_ROOT . $name, '~') . '(/[A-Za-z0-9._-]+)*/?\z~';
    if (preg_match($re, $v) !== 1) {
        reject("Pfad nicht erlaubt ($label): " . safe($v));
    }
    foreach (explode('/', $v) as $seg) {
        if ($seg === '..' || $seg === '.') {
            reject("Pfad nicht erlaubt ($label): " . safe($v));
        }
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

function validate_config(SimpleXMLElement $c, string $name): void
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

    if (isset($a['Required']) && !in_array($a['Required'], ['true', 'false'], true)) {
        reject('Config-Attribut Required nicht erlaubt');
    }
    if (isset($a['Mask']) && !in_array($a['Mask'], ['true', 'false'], true)) {
        reject('Config-Attribut Mask nicht erlaubt');
    }
    if (isset($a['Display']) && !in_array($a['Display'], ['always', 'always-hide', 'advanced', 'advanced-hide'], true)) {
        reject('Config-Attribut Display nicht erlaubt');
    }

    switch ($type) {
        case 'Path':
            if (($a['Display'] ?? '') !== 'always') {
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
            check_port('Target', $target, false);
            check_port('Host-Port Wert', $value, false, MIN_HOST_PORT);
            check_port('Host-Port Default', $default, true, MIN_HOST_PORT);
            if (!in_array($mode, ['tcp', 'udp'], true)) {
                reject('Port-Mode nicht erlaubt: ' . safe($mode));
            }
            break;
        case 'Variable':
            if (preg_match('/\A[A-Za-z_][A-Za-z0-9_]{0,63}\z/', $target) !== 1) {
                reject('Variable nicht erlaubt: ' . safe($target));
            }
            $up = strtoupper($target);
            if ($up === 'DOCKER_HOST' || strpos($up, 'LD_') === 0) {
                reject('Variable nicht erlaubt: ' . safe($target));
            }
            if ($mode !== '') {
                reject('Variable-Mode muss leer sein');
            }
            if (($a['Mask'] ?? 'false') === 'true' && ($value !== '' || $default !== '')) {
                reject('Geheimnis im Template (Mask=true mit Wert)');
            }
            break;
        default:
            reject('Config-Typ nicht erlaubt: ' . safe($type));
    }
}

function validate_template(string $raw, string $name): void
{
    if (preg_match('/\A[a-z0-9-]{1,40}\z/', $name) !== 1) {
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

    $emptyOnly = ['ExtraParams', 'PostArgs', 'Shell', 'MyIP', 'CPUset', 'DateInstalled', 'TemplateURL'];
    $textOnly = ['Overview', 'Description', 'Category', 'Changes', 'Requires', 'Date'];
    // Felder mit eigener strenger Regel (dürfen z. B. [ ] : enthalten); alles andere läuft durch check_text.
    $ownRule = ['Repository', 'Registry', 'Support', 'Project', 'WebUI', 'Icon'];
    $link = '~\Ahttps://[A-Za-z0-9.-]+(/[A-Za-z0-9._/-]*)?\z~';
    $seen = [];
    $configs = 0;

    foreach ($root->children() as $el) {
        $tag = $el->getName();
        if ($el->count() > 0) {
            reject("Element $tag enthält Unterelemente");
        }
        $v = (string)$el;
        if (!in_array($tag, $ownRule, true) && !in_array($tag, $emptyOnly, true)) {
            check_text($tag, $v);
        }

        if ($tag === 'Config') {
            $configs++;
            if ($configs > 50) {
                reject('zu viele Config-Einträge');
            }
            validate_config($el, $name);
            continue;
        }
        foreach ($el->attributes() ?? [] as $k => $unused) {
            reject("Attribut an Element $tag nicht erlaubt");
        }
        if (isset($seen[$tag])) {
            reject("Element $tag mehrfach vorhanden");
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
                $re = '~\A' . preg_quote(ALLOWED_IMAGE_PREFIX, '~') . '[a-z0-9][a-z0-9._-]*(:[A-Za-z0-9._-]{1,128})?\z~';
                if (preg_match($re, $v) !== 1) {
                    reject('Repository nicht erlaubt: ' . safe($v));
                }
                break;
            case 'Registry':
                if ($v !== '') {
                    check_url('Registry', $v, '~\Ahttps://hub\.docker\.com/r/' . preg_quote(ALLOWED_IMAGE_PREFIX, '~') . '[A-Za-z0-9._/-]*\z~');
                }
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
                reject('Element nicht erlaubt: ' . safe($tag));
        }
    }
    foreach (['Name', 'Repository', 'Network', 'Privileged', 'WebUI', 'Icon'] as $req) {
        if (!isset($seen[$req])) {
            reject("Pflichtelement $req fehlt");
        }
    }
}

if (PHP_SAPI === 'cli' && isset($_SERVER['argv'][0]) && realpath($_SERVER['argv'][0]) === __FILE__) {
    $argv = $_SERVER['argv'];
    if (count($argv) !== 3) {
        fwrite(STDERR, "Aufruf: php validate-template.php <datei.xml> <name>\n");
        exit(2);
    }
    $raw = is_file($argv[1]) && is_readable($argv[1]) ? file_get_contents($argv[1]) : false;
    if ($raw === false) {
        fwrite(STDERR, "Abgelehnt ($argv[2]): Datei nicht lesbar\n");
        exit(1);
    }
    try {
        validate_template($raw, $argv[2]);
    } catch (TemplateRejected $e) {
        fwrite(STDERR, 'Abgelehnt (' . safe($argv[2]) . '): ' . $e->getMessage() . "\n");
        exit(1);
    }
    echo "OK\n";
    exit(0);
}
VALIDATOR_PHP_EOF

# fetch <relativer Pfad> <Zieldatei>: lädt von der festen Basis-URL (bzw. aus SYNC_SOURCE_DIR im Test).
fetch() {
  local rel="$1" dest="$2"
  if [ -n "${SYNC_SOURCE_DIR:-}" ]; then
    [ -f "$SYNC_SOURCE_DIR/$rel" ] || return 1
    cp -- "$SYNC_SOURCE_DIR/$rel" "$dest" || return 1
  else
    curl --fail --silent --show-error --proto '=https' \
      --connect-timeout 10 --max-time 30 --retry 2 \
      --max-filesize "$MAX_BYTES" -o "$dest" "${BASE_URL}${rel}" || return 1
  fi
  [ "$(wc -c < "$dest")" -le "$MAX_BYTES" ]
}

mkdir -p "$TEMPLATES_DIR"

if ! fetch "templates/index.txt" "$WORK/index.txt"; then
  log "FEHLER: templates/index.txt nicht ladbar - Sync abgebrochen."
  exit 1
fi

failures=0
entries=0
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  case "$line" in
    '' | '#'*) continue ;;
  esac
  entries=$((entries + 1))
  if [ "$entries" -gt "$MAX_ENTRIES" ]; then
    log "ABGELEHNT: mehr als $MAX_ENTRIES Einträge in index.txt - Rest ignoriert."
    failures=$((failures + 1))
    break
  fi
  if ! [[ "$line" =~ $NAME_RE ]]; then
    log "ABGELEHNT: ungültiger Name in index.txt: $(printf '%q' "${line:0:40}")"
    failures=$((failures + 1))
    continue
  fi
  name="$line"
  target="$TEMPLATES_DIR/claude-$name.xml"

  if [ -e "$TEMPLATES_DIR/my-claude-$name.xml" ]; then
    log "übersprungen: $name (my-claude-$name.xml existiert, wird nie überschrieben)"
    continue
  fi
  if [ -L "$target" ]; then
    log "ABGELEHNT: $name (Zieldatei ist ein Symlink)"
    failures=$((failures + 1))
    continue
  fi
  if ! fetch "templates/$name.xml" "$WORK/$name.xml"; then
    log "ABGELEHNT: $name (Download fehlgeschlagen oder Datei zu groß)"
    failures=$((failures + 1))
    continue
  fi
  if ! reason="$(php "$WORK/validate.php" "$WORK/$name.xml" "$name" 2>&1 >/dev/null)"; then
    log "ABGELEHNT: $name - ${reason:-Prüfung fehlgeschlagen}"
    failures=$((failures + 1))
    continue
  fi
  if [ -f "$target" ] && cmp -s "$WORK/$name.xml" "$target"; then
    log "unverändert: $name"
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
  log "aktualisiert: $name -> claude-$name.xml"
done < "$WORK/index.txt"

if [ "$failures" -gt 0 ]; then
  log "Fertig mit $failures Ablehnung(en)."
  exit 1
fi
log "Fertig."
