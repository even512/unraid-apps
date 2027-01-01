# Bruecke zur Kamera: aventproxy 2026.12.0 (MIT), statisch gebaut
FROM ghcr.io/thekoma/aventproxy-bridge:2026.12.0@sha256:6a8e08f0e75865a3f4b1bbdc0fdd1031d1d098c5110f0fcbf896c05ed182a7b8 AS bridge

# Videoserver fuer den Browser: go2rtc 1.11.0 (MIT), statisch gebaut
FROM alexxit/go2rtc:1.11.0@sha256:9d36e11da12b098efae2342c50f11e4531874762f4b275151ddb23fe8f3e2a81 AS go2rtc

# Basis: Node 24 auf Alpine
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

# Keine Abhaengigkeiten, kein npm install.
# UV_USE_IO_URING=0: io_uring wuerde den Rechtewechsel in entry.js nicht mitmachen.
ENV NODE_ENV=production \
    TZ=Europe/Berlin \
    DATA_DIR=/data \
    PORT=8080 \
    UV_USE_IO_URING=0

COPY --from=bridge /usr/local/bin/avent-webrtc-bridge /usr/local/bin/avent-webrtc-bridge
COPY --from=go2rtc /usr/local/bin/go2rtc /usr/local/bin/go2rtc

WORKDIR /app
COPY package.json THIRD-PARTY-LICENSES.txt ./
COPY docker ./docker
COPY src ./src
COPY web ./web

# Rauchtest als derselbe Benutzer wie spaeter: Beide Programme starten, der Server antwortet ohne Konfiguration
USER 99:100
RUN node docker/smoke.js
USER root

EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(async r=>{await r.arrayBuffer();process.exitCode=r.ok?0:1},()=>{process.exitCode=1})"]

# Der Start als root ist gewollt: entry.js uebergibt /data an 99:100 und gibt danach alle Rechte ab, bevor
# der Server geladen wird. Noetig: --cap-drop=ALL --cap-add=CHOWN,SETUID,SETGID und no-new-privileges.
CMD ["node", "src/entry.js"]
