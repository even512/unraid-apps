#!/bin/bash
# Prüft Dockerfiles auf Lieferketten-Regeln (CI):
#   - jedes FROM nutzt ein per Digest gepinntes Image (@sha256:<64 hex>) oder eine vorherige Build-Stufe
#   - kein ADD von http(s)-URLs
#   - kein curl|sh / wget|sh (auch bash/ash/zsh/dash, auch über Zeilenfortsetzung)
# Aufruf: bash tools/check-dockerfiles.sh [Dockerfile ...]   (ohne Argumente: apps/*/Dockerfile)
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "$#" -eq 0 ]; then
  shopt -s nullglob
  set -- apps/*/Dockerfile
  shopt -u nullglob
fi

status=0
err() { echo "FEHLER: $1: $2" >&2; status=1; }

for f in "$@"; do
  if [ ! -f "$f" ]; then
    err "$f" "Datei fehlt"
    continue
  fi
  # Zeilenfortsetzungen zusammenführen, Kommentarzeilen entfernen.
  joined="$(sed -e 's/\r$//' -e '/^[[:space:]]*#/d' "$f" | sed -e ':a' -e '/\$/N; s/\\n/ /; ta')"
  stages=" "
  while IFS= read -r line; do
    if [[ "$line" =~ ^[[:space:]]*[Ff][Rr][Oo][Mm][[:space:]]+(.*)$ ]]; then
      rest="${BASH_REMATCH[1]}"
      read -r -a words <<< "$rest"
      img=""
      alias=""
      i=0
      while [ "$i" -lt "${#words[@]}" ]; do
        w="${words[$i]}"
        if [[ "$w" == --* ]]; then
          i=$((i + 1))
          continue
        fi
        if [ -z "$img" ]; then
          img="$w"
        elif [[ "${w,,}" == "as" ]] && [ $((i + 1)) -lt "${#words[@]}" ]; then
          alias="${words[$((i + 1))],,}"
          break
        fi
        i=$((i + 1))
      done
      if [ -z "$img" ]; then
        err "$f" "FROM ohne Image"
      elif [[ "$stages" == *" ${img,,} "* ]]; then
        : # Verweis auf eine vorherige Build-Stufe
      elif ! [[ "$img" =~ ^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$ ]]; then
        err "$f" "FROM ohne Digest-Pin (@sha256:...): $img"
      fi
      if [ -n "$alias" ]; then
        stages="$stages$alias "
      fi
    fi
    if [[ "$line" =~ ^[[:space:]]*[Aa][Dd][Dd][[:space:]] ]] && [[ "${line,,}" =~ (https?|ftp):// ]]; then
      err "$f" "ADD mit URL nicht erlaubt"
    fi
    if [[ "${line,,}" =~ (curl|wget)[^|]*\|[[:space:]]*(sudo[[:space:]]+)?(/usr)?(/bin/)?(ba|a|z|da)?sh([[:space:]]|$) ]]; then
      err "$f" "curl|sh bzw. wget|sh nicht erlaubt"
    fi
  done <<< "$joined"
done

if [ "$status" -eq 0 ]; then
  echo "Dockerfiles ok ($#)."
fi
exit "$status"
