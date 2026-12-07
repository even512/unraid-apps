<?php
// Tests für unraid/validate-template.php: gültige Templates müssen durchgehen,
// jedes Angriffs-Template muss mit dem erwarteten Grund abgelehnt werden.
// Aufruf: php tests/run.php   (Exit 0 = alles grün)
declare(strict_types=1);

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
    'attack-extraparams.xml' => 'ExtraParams muss leer sein',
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
foreach (['', 'A', 'a b', '../x', 'a/b', str_repeat('a', 41), "a\n"] as $badName) {
    check(strpos((string)run_case((string)$base, $badName), 'Dienstname') !== false, 'abgelehnt: Dienstname ' . json_encode($badName));
}
// Dienstname in Pfad: ein anderer Dienstname darf die Pfade von "test" nicht nutzen.
check(run_case((string)$base, 'other') !== null, 'abgelehnt: Template eines anderen Dienstes');

echo "\n$total Prüfungen, $failures Fehler\n";
exit($failures === 0 ? 0 : 1);
