# unraid-apps

Claude baut Docker-Dienste fertig und liefert sie aus. Auf Unraid erscheinen sie als normale
Container im Docker-Tab, und du klickst nur noch „Apply“. Claude hat dafür **keinen** Zugriff auf Unraid,
nur auf dieses Repo.

## Einmal einrichten (Tim)
1. `gh secret set DOCKERHUB_USERNAME -R even512/unraid-apps` (Wert: `even512`)
2. `gh secret set DOCKERHUB_TOKEN -R even512/unraid-apps` (Docker-Hub-Access-Token selbst eintippen)
3. Unraid: Plugin **User Scripts** installieren (falls nicht vorhanden).
4. Neues Skript anlegen, den kompletten Inhalt von `unraid/sync-templates.sh` einfügen.
5. Zeitplan **stündlich** wählen, einmal „Run Script“ klicken und das Log lesen.
6. Optional: „Auto Update Applications“ für Image-Updates ohne Klick.

Das Skript danach nie wieder ändern: Es ist die Sicherheitsgrenze und prüft jedes Template selbst.
Ändert sich der Prüfer (`unraid/validate-template.php`), musst du das Skript in User Scripts neu einfügen, sonst gilt dort noch die alte Prüfung.

## Neuen Dienst anlegen
- `apps/<name>/` mit `Dockerfile` und Code. Push auf `main` baut `even512/<name>:latest` und `:sha-<kurz>`.
- `templates/<name>.xml` anlegen (Vorlage: `templates/hello.xml`, `<Name>` muss `claude-<name>` sein) und `<name>` in `templates/index.txt` eintragen.
- Auf Unraid: *Add Container* → `claude-<name>` wählen → Secrets eintragen → *Apply*.
  Bereits angelegte Container (`my-*.xml`) werden vom Sync nie überschrieben.

## Was Templates dürfen (Allowlist)
Image nur `even512/…`, Netzwerk `bridge`, nicht privilegiert, keine Extra-Parameter, nur Config-Typen
Path/Port/Variable, Pfade nur unter `/mnt/user/appdata/claude-<name>` (nie Tims echte Appdata-Ordner), Host-Ports ab 1024, WebUI und Icon (`icons/<name>.png`) Pflicht mit festem Muster, `TemplateURL` leer, Texte nur Buchstaben/Ziffern/Leerzeichen und `.,:;!?()/+_-`,
keine Variablen `DOCKER_HOST`/`LD_*`, keine Geheimnisse im Template. Alles andere lehnt der Prüfer ab.

## Entwickeln
- Prüfer: `unraid/validate-template.php` (`php unraid/validate-template.php <datei.xml> <name>`).
  Nach Änderung die Einbettung erneuern: `bash tools/embed-validator.sh --write`.
- Tests: `php tests/run.php` und `bash tests/sync-test.sh` (laufen in GitHub Actions, Workflow „Templates prüfen“).
