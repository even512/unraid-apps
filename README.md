# unraid-apps

> **Wichtig: Skript in User Scripts neu einfügen!** Kopiere den kompletten aktuellen Inhalt von
> `unraid/sync-templates.sh` in dein User Script (Schritt 4 unten) und klicke einmal „Run Script“.
> Die alte Fassung legt Vorlagen als `claude-<name>.xml` ab. Unraid nimmt bei Update/Bearbeiten die erste
> passende Datei, also die leere Vorlage statt `my-claude-<name>.xml`: **alle Variablen sind weg.**
> Neu heißen Vorlagen `neu-claude-<name>.xml` und verschwinden, sobald `my-claude-<name>.xml` existiert.
> Danach im Docker-Tab einmal **„Check for Updates“** klicken (Unraid merkt sich den Vorlagenpfad), erst dann **„Edit“**.
> **Werte zurückholen:** Sie stehen meist noch in `my-claude-<name>.xml`, solange niemand das leere Formular
> mit „Apply“ gespeichert hat.
> Nebenbei gilt damit auch der strengere Prüfer (Härtungszeile, ein Path, Pflicht-Labels, Tag/Digest).

Claude baut Docker-Dienste fertig und liefert sie aus. Auf Unraid erscheinen sie als normale
Container im Docker-Tab, und du klickst nur noch „Apply“. Claude hat dafür **keinen** Zugriff auf Unraid,
nur auf dieses Repo.

## Einmal einrichten (Tim)
1. `gh secret set DOCKERHUB_USERNAME -R even512/unraid-apps` (Wert: `even512`)
2. `gh secret set DOCKERHUB_TOKEN -R even512/unraid-apps` (Docker-Hub-Access-Token selbst eintippen)
3. Unraid: Plugin **User Scripts** installieren (falls nicht vorhanden).
4. Neues Skript anlegen, den kompletten Inhalt von `unraid/sync-templates.sh` einfügen.
5. Zeitplan **stündlich** wählen, einmal „Run Script“ klicken und das Log lesen.

Das Skript ist die Sicherheitsgrenze und prüft jedes Template selbst. Es läuft nie doppelt (Sperre
`/var/run/claude-sync.lock`) und bricht nach spätestens 10 Minuten ab.
Ändert sich der Prüfer (`unraid/validate-template.php`), musst du das Skript in User Scripts neu einfügen, sonst gilt dort noch die alte Prüfung.
Steht im Log `WARNUNG TESTMODUS`, ist ein Testschalter gesetzt. Auf Unraid darf das nie vorkommen.

## Neuen Dienst anlegen
- `apps/<name>/` mit `Dockerfile` (jedes `FROM` mit `@sha256:`-Digest, kein `ADD http…`, kein `curl|sh`),
  `.dockerignore` und Code. Push auf `main` baut `even512/<name>:latest` und `:sha-<kurz>`.
- `templates/<name>.xml` anlegen (Vorlage: `templates/hello.xml`, `<Name>` muss `claude-<name>` sein) und `<name>` in `templates/index.txt` eintragen.
- Auf Unraid: *Add Container* → `neu-claude-<name>` wählen → Secrets eintragen → *Apply*.
  Die Vorlage liegt als `neu-claude-<name>.xml` bereit. `my-*.xml` fasst der Sync nie an; existiert
  `my-claude-<name>.xml` (nicht leer), entfernt er die Vorlage beim nächsten Lauf.
- Dienst zurückziehen: Namen aus `templates/index.txt` streichen. Der Sync löscht dann `neu-claude-<name>.xml`
  (nie `my-*.xml`; ein schon angelegter Container läuft unverändert weiter).

## Was Templates dürfen (Allowlist)
- Name `claude-<name>`, `<name>` nach `^[a-z0-9][a-z0-9-]{0,39}$`.
- Repository exakt `even512/<name>:<tag>` oder `even512/<name>@sha256:<64 hex>`; Registry (falls angegeben) exakt `https://hub.docker.com/r/even512/<name>`.
- Netzwerk `bridge`, `Privileged` `false`, `PostArgs`/`Shell`/`MyIP`/`CPUset`/`TemplateURL` leer.
- **Härtungszeile** in `ExtraParams` (Pflicht, genau diese Form, einzelne Leerzeichen, feste Reihenfolge):
  `--security-opt=no-new-privileges --cap-drop=ALL --pids-limit=<1-4096> --memory=<16-16384>m --cpus=<0.1-8>`,
  danach optional `--cap-add=` mit `CHOWN|SETUID|SETGID|DAC_OVERRIDE|FOWNER|NET_BIND_SERVICE|KILL` und optional `--read-only`.
- **Höchstens ein Path**, Wert und Default exakt `/mnt/user/appdata/claude-<name>` (keine Unterordner), Display `always`.
- Ports: Host-Port ab 1024; Variablen: nicht `DOCKER_*`, `LD_*`, `NVIDIA_*`, keine Geheimnisse; Display bei beiden nicht `*-hide`.
- **Pflicht-Labels** (Config `Type="Label"`, überschreiben Labels aus dem Image, die dockerMan ungeschützt anzeigt):
  `net.unraid.docker.shell` = `sh` oder `bash`, `net.unraid.docker.tailscale.webui` = leer,
  `net.unraid.docker.tailscale.hostname` = leer. Andere Labels sind verboten.
- WebUI `http://[IP]:[PORT:n]/…` und Icon `icons/<name>.png` Pflicht; Texte nur Buchstaben/Ziffern/Leerzeichen und `.,:;!?()/+_-`.

Alles andere lehnt der Prüfer ab.

## Updates
- Die Images laufen als `:latest`. **Auto-Update** („Auto Update Applications“) wird für `claude-*` **nicht** benutzt;
  schließe diese Container dort aus.
- Claude kündigt **jedes** Update im Chat an. Danach klickst du in Unraid auf „Update“.
- Zeigt Unraid ein Update an, das Claude **nicht** angekündigt hat, ist das ein **Alarmzeichen**: nicht klicken, melden.
- Hinweis: Die Container erreichen das LAN. Tim hat dieses Restrisiko bewusst akzeptiert.
- Zurückgezogene Templates löscht der Sync nur nach einem fehlerfreien Lauf mit mindestens einem gültigen Eintrag
  und ohne ungültige Zeile in `index.txt`; sonst bleibt alles liegen und das Log meldet es.

## Entwickeln
- Prüfer: `unraid/validate-template.php` (`php unraid/validate-template.php <datei.xml> <name>`, gibt bei Erfolg genau `OK` aus).
  Nach Änderung die Einbettung erneuern: `bash tools/embed-validator.sh --write`.
- Tests: `php tests/run.php`, `bash tests/sync-test.sh`, `bash tests/dockerfile-test.sh` (laufen in GitHub Actions, Workflow „Templates prüfen“).
- GitHub Actions sind auf Commit-SHAs gepinnt; Dependabot meldet wöchentlich Updates für Actions und Basis-Images.
