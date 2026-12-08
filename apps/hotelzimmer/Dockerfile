# Statischer Build aus <werkstatt>/hotelzimmer (npm run build -> dist/), hier eingecheckt.
# download/ enthält den Installer der nativen App (Tauri, <werkstatt>/hotelzimmer/desktop).
FROM nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
COPY index.html /usr/share/nginx/html/index.html
COPY assets/ /usr/share/nginx/html/assets/
COPY download/ /usr/share/nginx/html/download/
EXPOSE 8080
