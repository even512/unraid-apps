<?php
// Tests für unraid/validate-template.php: gültige Templates müssen durchgehen,
// jedes Angriffs-Template muss mit dem erwarteten Grund abgelehnt werden.
// Aufruf: php tests/run.php   (Exit 0 = alles grün)
declare(strict_types=1);

// Nur die Funktionen laden, den CLI-Einstieg nicht ausführen.
const VALIDATOR_LIBRARY_ONLY = true;
require __DIR__ . '/../unraid/validate-template.php';

$fixtures = __DIR__ . '/fixtures';

// Gültige Templates: Datei => Dienstname
$valid = [
    'valid-full.xml' => 'test',
    'valid-minimal.xml' => 'test',
    'valid-hello.xml' => 'hello',
];

// Angriffe: Datei => erwarteter Teil der Ablehnungsbegründung
$attacks = [
    'attack-privileged.xml' => 'Privileged muss false sein',
    'attack-missing-privileged.xml' => 'Pflichtelement Privileged',
    'attack-duplicate-privileged.xml' => 'mehrfach vorhanden',
    'attack-extraparams.xml' => 'ExtraParams nicht erlaubt',
    'attack-postargs.xml' => 'PostArgs muss leer sein',
    'attack-shell.xml' => 'Shell muss leer sein',
    'attack-network-host.xml' => 'Network muss bridge sein',
    'attack-device.xml' => 'Config-Typ nicht erlaubt',
    'attack-config-unknown-type.xml' => 'Config-Typ nicht erlaubt',
    'attack-config-unknown-attr.xml' => 'Config-Attribut nicht erlaubt',
    'attack-path-outside.xml' => 'Pfad nicht erlaubt',
    'attack-path-default-outside.xml' => 'Pfad nicht erlaubt (Default)',
    'attack-path-prefix-trick.xml' => 'Pfad nicht erlaubt',
    'attack-path-traversal.xml' => 'Pfad nicht erlaubt',
    'attack-path-dot-segment.xml' => 'Pfad nicht erlaubt',
    'attack-path-mode.xml' => 'Path-Mode nicht erlaubt',
    'attack-target-root.xml' => 'Container-Pfad nicht erlaubt',
    'attack-target-docker-sock.xml' => 'Container-Pfad nicht erlaubt',
    'attack-repo-foreign.xml' => 'Repository nicht erlaubt',
    'attack-repo-registry.xml' => 'Repository nicht erlaubt',
    'attack-webui-foreign.xml' => 'WebUI nicht erlaubt',
    'attack-webui-js.xml' => 'WebUI nicht erlaubt',
    'attack-icon-foreign.xml' => 'Icon nicht erlaubt',
    'attack-icon-other-user.xml' => 'Icon nicht erlaubt',
    'attack-support-js.xml' => 'Support nicht erlaubt',
    'attack-overview-markup.xml' => 'Zeichen nicht erlaubt',
    'attack-overview-cdata.xml' => 'Zeichen nicht erlaubt',
    'attack-attr-markup.xml' => 'Zeichen nicht erlaubt',
    'attack-nested-element.xml' => 'Unterelemente',
    'attack-element-attr.xml' => 'Attribut an Element',
    'attack-env-docker-host.xml' => 'Variable nicht erlaubt',
    'attack-env-ld-preload.xml' => 'Variable nicht erlaubt',
    'attack-secret-in-template.xml' => 'Geheimnis im Template',
    'attack-unknown-element.xml' => 'Element nicht erlaubt',
    'attack-doctype-entity.xml' => 'DOCTYPE/ENTITY',
    'attack-wrong-name.xml' => 'Name muss claude-test sein',
    'attack-name-no-prefix.xml' => 'Name muss claude-test sein',
    'attack-namespace.xml' => 'Namespace',
    'attack-root.xml' => 'Wurzelelement',
    'attack-port-range.xml' => 'Port nicht erlaubt',
    'attack-port-value.xml' => 'Port nicht erlaubt',
    'attack-path-bare-appdata.xml' => 'Pfad nicht erlaubt',
    'attack-path-plex.xml' => 'Pfad nicht erlaubt',
    'attack-path-bare-default-only.xml' => 'Pfad nicht erlaubt (Default)',
    'attack-path-display-hidden.xml' => 'Path-Display muss always sein',
    'attack-path-display-missing.xml' => 'Path-Display muss always sein',
    'attack-xss-double-decode.xml' => 'Zeichen nicht erlaubt',
    'attack-xss-quote-attr.xml' => 'Zeichen nicht erlaubt',
    'attack-xss-apostrophe.xml' => 'Zeichen nicht erlaubt',
    'attack-xss-brackets.xml' => 'Zeichen nicht erlaubt',
    'attack-xss-dollar.xml' => 'Zeichen nicht erlaubt',
    'attack-xss-attr-name.xml' => 'Zeichen nicht erlaubt',
    'attack-xss-variable-value.xml' => 'Zeichen nicht erlaubt',
    'attack-templateurl.xml' => 'TemplateURL muss leer sein',
    'attack-webui-missing.xml' => 'Pflichtelement WebUI',
    'attack-webui-empty.xml' => 'WebUI nicht erlaubt',
    'attack-webui-query.xml' => 'WebUI nicht erlaubt',
    'attack-icon-missing.xml' => 'Pflichtelement Icon',
    'attack-icon-empty.xml' => 'Icon nicht erlaubt',
    'attack-icon-other-name.xml' => 'Icon nicht erlaubt',
    'attack-icon-other-repo.xml' => 'Icon nicht erlaubt',
    'attack-icon-svg.xml' => 'Icon nicht erlaubt',
    'attack-hostport-low.xml' => 'Port nicht erlaubt (Host-Port Wert)',
    'attack-hostport-default-low.xml' => 'Port nicht erlaubt (Host-Port Default)',
    'attack-encoding.xml' => 'Kodierung nicht erlaubt',
    'attack-malformed.xml' => 'XML nicht lesbar',
    // K1: Pflicht-Overrides für Labels, die dockerMan aus dem Image liest
    'attack-label-shell-missing.xml' => 'Pflicht-Label fehlt: net.unraid.docker.shell',
    'attack-label-shell-value.xml' => 'Label-Wert nicht erlaubt',
    'attack-label-shell-zsh.xml' => 'Label-Wert nicht erlaubt',
    'attack-label-shell-default-diff.xml' => 'Label-Wert nicht erlaubt',
    'attack-label-shell-duplicate.xml' => 'Label mehrfach vorhanden',
    'attack-label-other.xml' => 'Label nicht erlaubt',
    'attack-label-ts-webui-missing.xml' => 'Pflicht-Label fehlt: net.unraid.docker.tailscale.webui',
    'attack-label-ts-hostname-missing.xml' => 'Pflicht-Label fehlt: net.unraid.docker.tailscale.hostname',
    'attack-label-ts-webui-value.xml' => 'Label-Wert nicht erlaubt',
    'attack-label-display-advanced.xml' => 'Label-Display',
    'attack-label-mode.xml' => 'Label-Mode muss leer sein',
    'attack-label-mask.xml' => 'Label-Mask muss false sein',
    'attack-label-required-true.xml' => 'Label-Required muss false sein',
    'attack-label-required-missing.xml' => 'Label-Required muss false sein',
    // K2: höchstens ein Path, exakt /mnt/user/appdata/claude-<name>
    'attack-path-subdir.xml' => 'Pfad nicht erlaubt (Wert)',
    'attack-path-nested.xml' => 'Höchstens ein Path',
    'attack-path-trailing-slash.xml' => 'Pfad nicht erlaubt (Wert)',
    'attack-path-default-differs.xml' => 'Pfad nicht erlaubt (Default)',
    // H1: ExtraParams nur als feste Härtungszeile
    'attack-extraparams-empty.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-missing.xml' => 'Pflichtelement ExtraParams',
    'attack-extraparams-appended.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-injection.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-order.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-double-space.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-newline.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-quote.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-pids-high.xml' => '--pids-limit muss',
    'attack-extraparams-memory-low.xml' => '--memory muss',
    'attack-extraparams-memory-high.xml' => '--memory muss',
    'attack-extraparams-cpus-high.xml' => '--cpus muss',
    'attack-extraparams-cpus-zero.xml' => '--cpus muss',
    'attack-extraparams-cpus-two-decimals.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-cap-sysadmin.xml' => '--cap-add nicht erlaubt',
    'attack-extraparams-cap-duplicate.xml' => '--cap-add doppelt',
    'attack-extraparams-readonly-first.xml' => 'ExtraParams nicht erlaubt',
    'attack-extraparams-no-cap-drop.xml' => 'ExtraParams nicht erlaubt',
    // H2: Repository/Registry exakt
    'attack-repo-other-name.xml' => 'Repository nicht erlaubt',
    'attack-repo-no-tag.xml' => 'Repository nicht erlaubt',
    'attack-repo-uppercase-tag.xml' => 'Repository nicht erlaubt',
    'attack-repo-short-digest.xml' => 'Repository nicht erlaubt',
    'attack-repo-tag-and-digest.xml' => 'Repository nicht erlaubt',
    'attack-registry-other.xml' => 'Registry nicht erlaubt',
    'attack-registry-empty.xml' => 'Registry nicht erlaubt',
    // H3: weitere gesperrte Variablen, kein -hide bei Port/Variable
    'attack-env-nvidia.xml' => 'Variable nicht erlaubt',
    'attack-env-docker-other.xml' => 'Variable nicht erlaubt',
    'attack-port-display-hide.xml' => 'Port-Display nicht erlaubt',
    'attack-variable-display-hide.xml' => 'Variable-Display nicht erlaubt',
];

$failures = 0;
$total = 0;

function check(bool $ok, string $label, string $detail = ''): void
{
    global $failures, $total;
    $total++;
    if ($ok) {
        echo "ok   $label\n";
    } else {
        $failures++;
        echo "FAIL $label $detail\n";
    }
}

function run_case(string $raw, string $name): ?string
{
    try {
        validate_template($raw, $name);
    } catch (TemplateRejected $e) {
        return $e->getMessage();
    }
    return null;
}

foreach ($valid as $file => $name) {
    $raw = file_get_contents("$fixtures/$file");
    $res = $raw === false ? 'Datei fehlt' : run_case($raw, $name);
    check($res === null, "gültig: $file", (string)$res);
}

foreach ($attacks as $file => $expect) {
    $raw = file_get_contents("$fixtures/$file");
    if ($raw === false) {
        check(false, "Angriff: $file", 'Fixture fehlt');
        continue;
    }
    $res = run_case($raw, 'test');
    check($res !== null && strpos($res, $expect) !== false, "abgelehnt: $file", 'erwartet "' . $expect . '", bekommen: ' . var_export($res, true));
}

// Jede Angriffs-Fixture im Ordner muss in der Tabelle stehen (keine verwaisten Tests).
foreach (glob("$fixtures/attack-*.xml") ?: [] as $path) {
    check(isset($attacks[basename($path)]), 'Tabelle kennt ' . basename($path));
}

// Eingaben, die sich nicht als Datei ablegen lassen.
$base = file_get_contents("$fixtures/valid-full.xml");
check(run_case(str_repeat('a', MAX_TEMPLATE_BYTES + 1), 'test') !== null
    && strpos((string)run_case(str_repeat('a', MAX_TEMPLATE_BYTES + 1), 'test'), 'zu groß') !== false, 'abgelehnt: größer als 64 KB');
check(strpos((string)run_case('', 'test'), 'leer') !== false, 'abgelehnt: leere Datei');
check(strpos((string)run_case(str_replace('Testdienst', "Test\0dienst", (string)$base), 'test'), 'NUL') !== false, 'abgelehnt: NUL-Byte');
check(strpos((string)run_case(str_replace('Testdienst', "Test\xC3\x28dienst", (string)$base), 'test'), 'UTF-8') !== false, 'abgelehnt: ungültiges UTF-8');
check(strpos((string)run_case(str_replace('Testdienst', "Test\x07dienst", (string)$base), 'test'), 'Steuerzeichen') !== false, 'abgelehnt: Steuerzeichen');
foreach (['', 'A', 'a b', '../x', 'a/b', str_repeat('a', 41), "a\n", '-a', '-', 'a_b', 'a.b'] as $badName) {
    check(strpos((string)run_case((string)$base, $badName), 'Dienstname') !== false, 'abgelehnt: Dienstname ' . json_encode($badName));
}
// H4: gültige Grenzfälle des Namens-Regex
check(preg_match(NAME_RE, str_repeat('a', 40)) === 1 && preg_match(NAME_RE, '0-a-') === 1, 'Dienstname: 40 Zeichen und Ziffer vorn erlaubt');

// H5: Element-/Attributnamen in Meldungen nur über safe() (kein Nicht-ASCII).
$odd = "X\u{e9}\u{4e2d}";
$h5 = [
    'Unterelemente' => "<$odd><a/></$odd>",
    'Zeichen nicht erlaubt' => "<$odd>a&lt;b</$odd>",
    'Attribut an Element' => "<$odd a=\"1\">x</$odd>",
];
foreach ($h5 as $expect => $inject) {
    $msg = (string)run_case(str_replace('<Overview>', $inject . '<Overview>', (string)$base), 'test');
    check(strpos($msg, $expect) !== false && strpos($msg, 'X?') !== false
        && strpos($msg, "\u{e9}") === false && strpos($msg, "\u{4e2d}") === false,
        "Meldung maskiert Tag-Namen ($expect)", var_export($msg, true));
}

// S1: CLI-Einstieg gibt bei Erfolg genau "OK" aus, bei Ablehnung nichts auf stdout.
$php = escapeshellarg(PHP_BINARY);
$validator = escapeshellarg(__DIR__ . '/../unraid/validate-template.php');
$okOut = shell_exec("$php $validator " . escapeshellarg("$fixtures/valid-full.xml") . ' test 2>/dev/null');
check($okOut === "OK\n", 'CLI: gültig gibt genau OK aus', var_export($okOut, true));
$badOut = shell_exec("$php $validator " . escapeshellarg("$fixtures/attack-privileged.xml") . ' test 2>/dev/null');
check($badOut === null || $badOut === '' || $badOut === false, 'CLI: abgelehnt gibt nichts auf stdout aus', var_export($badOut, true));

// Dienstname in Pfad: ein anderer Dienstname darf die Pfade von "test" nicht nutzen.
check(run_case((string)$base, 'other') !== null, 'abgelehnt: Template eines anderen Dienstes');

echo "\n$total Prüfungen, $failures Fehler\n";
exit($failures === 0 ? 0 : 1);
