# Basis: Docker Hub library/node:24-alpine (Node 24.24.0), Index-Digest mit linux/amd64.
# Ermittelt am 27.12.2026 ueber registry-1.docker.io/v2/library/node/manifests/24-alpine.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# Keine Abhaengigkeiten, kein npm install. tzdata ist nicht noetig: Node bringt ICU samt Zeitzonen mit.
# UV_USE_IO_URING=0: io_uring wuerde den Rechtewechsel in entry.js nicht mitmachen.
ENV NODE_ENV=production \
    TZ=Europe/Berlin \
    DATA_DIR=/data \
    UV_USE_IO_URING=0

WORKDIR /app
COPY package.json ./
COPY src ./src

EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(async r=>{await r.arrayBuffer();process.exitCode=r.ok?0:1},()=>{process.exitCode=1})"]

# Kein USER: Der Start als root ist gewollt. entry.js uebergibt /data an 99:100 und gibt danach alle
# Rechte ab, bevor der Server geladen wird.
CMD ["node", "src/entry.js"]
