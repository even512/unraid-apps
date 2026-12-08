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
