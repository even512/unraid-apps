# serien-push

Web-App (PWA) mit Push-Nachrichten zu neuen Folgen, Staffeln und Startterminen, Node 24 ohne Abhängigkeiten.
Dieser Ordner wird aus dem Projekt erzeugt (tools/sync-unraid.mjs), Änderungen hier gehen verloren.

Der Container startet als root, gibt /data an 99:100 und legt danach alle Rechte ab (src/entry.js).
Einrichtung: Template claude-serien-push; Daten samt vapid.json gehören in die Sicherung.
