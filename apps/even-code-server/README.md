# EveN_Code-Vermittler

Verbindet das Mobilgerät mit den PCs und liefert die Mobil-App aus. Er führt nichts aus und speichert keine Chats:
Inhalte sind zwischen Mobilgerät und PC verschlüsselt, und koppeln lassen sich Geräte nur mit einem Code, den ein schon
gekoppelter PC zeigt. Schütze ihn trotzdem gut: Er liefert auch die Mobil-App, und wer ihn übernimmt, könnte sie
austauschen und dann mitlesen.

## Bauen

```bash
npm run build:mobile && npm run build:server
node scripts/public-server.mjs                 # legt alles für das Image nach dist/server-image und prüft es auf Privates
docker build dist/server-image -t even-code
```

Veröffentlicht wird nur dieser Ordner, nie der Quellstand oder seine Historie. Die Lizenzen der fremden Pakete
liegen im Image unter `/app/THIRD-PARTY-LICENSES.txt`.

## Betrieb

| Variable | Bedeutung |
|---|---|
| `BASE_URL` | Pflicht: die https-Adresse, die alle Geräte nutzen. Ohne sie startet nur eine Seite mit diesem Hinweis. |
| `TRUSTED_PROXY` | Leer lassen geht. Besser: die Adresse deines Proxys, siehe unten. |

### Hinter dem Nginx Proxy Manager

1. Proxy Host anlegen: Ziel `http`, die Adresse deines Unraid und der Port des Containers, „Websockets Support" einschalten,
   ein Zertifikat wählen und „Force SSL" einschalten. Die Adresse davon ist `BASE_URL`.
2. Einmal ein Gerät verbinden. Danach steht im Protokoll des Containers die fertige Zeile, zum Beispiel
   `TRUSTED_PROXY=172.18.0.1`. Trag sie so ein.

Ohne `TRUSTED_PROXY` läuft alles, nur sieht der Server alle Geräte unter der Adresse des Proxys: Rät jemand Codes, sperrt die
Bremse beim Koppeln für kurze Zeit alle statt nur ihn. Trag nie eine Adresse ein, die nicht dein Proxy ist; wer sie hat,
könnte sich als beliebiger Absender ausgeben.

### Gut zu wissen

- Container mit `--read-only --cap-drop=ALL --security-opt=no-new-privileges`, Benutzer 99:100, nur `/data` beschreibbar.
- Der Proxy muss WebSocket durchlassen und den ursprünglichen `Host` weitergeben (im Nginx Proxy Manager „Websockets Support").
- Ausgehend braucht er nur `fcm.googleapis.com` und `*.push.apple.com`, jeweils https.
- `/health` antwortet mit 200, sobald er eingerichtet ist.
- **Erster PC:** Der Einmalcode steht im Protokoll des Containers. Er gilt 10 Minuten; danach erscheint ein neuer, sobald sich
  ein Gerät meldet. Alle weiteren PCs und Mobilgeräte koppelst du in EveN_Code unter „Einstellungen, Geräte".
- **`/data`:** `devices.json` (Geräte und Push-Adressen) und `vapid.json` (Schlüssel für Meldungen). Beides gehört in die
  Sicherung und an niemanden weitergegeben.
- **Meldungen**, die gerade nicht hinausgehen, hält der PC bis zu 12 Stunden bereit, aber nur im Speicher: Beendest du dort
  EveN_Code vorher, kommen sie nicht mehr.
- **Ein Gerät verloren:** in EveN_Code unter „Einstellungen, Geräte" entfernen, und zwar an jedem PC. Die anderen PCs erfahren
  davon nur über diesen Server; wäre er übernommen, könnte er es ihnen verschweigen.
- **Alle Geräte verloren:** eine leere Datei `reset-devices` in den Datenordner legen und neu starten.
