# Baut nur zusammen, was `npm run build:mobile && npm run build:server` nach server/dist gelegt hat; nichts wird geladen.
# node:24-slim, Index-Digest von registry-1.docker.io, ermittelt am 28.12.2026.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

WORKDIR /app
COPY dist/ ./
# Ohne diese Datei hielte Node main.js für CommonJS.
RUN echo '{"type":"module"}' > package.json && mkdir /data && chown 99:100 /data

# nobody:users wie bei Unraid; läuft mit --read-only, --cap-drop=ALL und no-new-privileges.
USER 99:100
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>{process.exitCode=r.ok?0:1},()=>{process.exitCode=1})"]

CMD ["node", "main.js"]
