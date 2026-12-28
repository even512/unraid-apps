# Baut nur zusammen, was `npm run build:mobile && npm run build:server` nach server/dist gelegt hat; nichts wird geladen.
# node:24-slim, Index-Digest von registry-1.docker.io, ermittelt am 28.12.2026.
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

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
