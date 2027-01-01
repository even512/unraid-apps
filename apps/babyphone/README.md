# Babyphone

Zeigt Bild, Ton, Temperatur und Musik einer Philips Avent SCD921 im Browser und schlägt Alarm bei
Geräuschen und Verbindungsabbruch. Läuft als ein Container ohne Home Assistant.

Kein geprüftes Sicherheitsgerät. Der Zugang zur Kamera ist inoffiziell, die Philips-App bleibt die Reserve.

Baut auf [aventproxy](https://github.com/thekoma/aventproxy) und
[go2rtc](https://github.com/AlexxIT/go2rtc) auf, beide MIT.

## Betrieb
- Einstellungen: `.env.example`. Alles Bleibende liegt in `/data`: Kamera-Sitzung, Cookie-Schlüssel, Cache der Brücke.
- Container: ein Port (8080), `--security-opt=no-new-privileges --cap-drop=ALL --cap-add=CHOWN --cap-add=SETUID --cap-add=SETGID`.
- Kamera verbinden: in der Seite, oder eine `philips_avent_bridge.json` aus `avent_login.py` nach `/data` legen und neu starten.

## Sicherheit
- **Den Port nie ins Internet freigeben.** Die Seite ist für das Heimnetz gebaut und spricht unverschlüsseltes http.
  Von unterwegs: Philips-App oder VPN.
- Passwort: 8 bis 200 Zeichen. Ein Wechsel meldet alle Geräte ab.
- Erreichbar ist die Seite über die IP-Adresse und übliche Heimnetz-Namen. Andere Namen gehören in `ALLOWED_HOSTS`.
- Hinter einem Reverse-Proxy haben alle Geräte für den Server dieselbe Adresse. Sie teilen sich dann die Bremse für
  falsche Passwörter und die Grenze für unangemeldete Verbindungen.
- Das Cookie gilt je Hostname, nicht je Port: Andere Dienste auf demselben Server bekommen es vom Browser mitgeschickt.

## Prüfung beim Bau
Beim Bau des Images läuft `docker/smoke.js`: Brücke und go2rtc müssen starten, und der Server muss ohne
Einstellungen antworten. Sonst bricht der Bau ab. Die ausführlichen Tests liegen im Entwicklungs-Repo.
