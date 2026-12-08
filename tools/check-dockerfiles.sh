#!/bin/bash
# Prüft Dockerfiles auf Lieferketten-Regeln (CI):
#   - jedes FROM nutzt ein per Digest gepinntes Image (@sha256:<64 hex>) oder eine vorherige Build-Stufe
#   - kein ADD von http(s)-URLs
#   - kein curl|sh / wget|sh (auch bash/ash/zsh/dash/python/perl/ruby/node, auch über Zeilenfortsetzung)
#   - kein $(curl ...), $(wget ...), <(curl ...), <(wget ...)
#   - keine "# syntax="-Zeile (lädt ein fremdes Build-Frontend)
#   - COPY/ADD --from= und RUN --mount=...from= nur mit Stage-Namen, nie mit externem Image (enthält / : @)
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
  # "# syntax=" ist ein Kommentar, lädt aber ein fremdes Build-Frontend-Image: vor dem Kommentar-Filter prüfen.
  if sed -e 's/\r$//' "$f" | grep -qiE '^[[:space:]]*#[[:space:]]*syntax[[:space:]]*='; then
    err "$f" "# syntax=-Zeile nicht erlaubt"
  fi
  # Zeilenfortsetzungen (Backslash am Zeilenende) zusammenführen, Kommentarzeilen entfernen.
  joined="$(sed -e 's/\r$//' -e '/^[[:space:]]*#/d' "$f" | sed -e ':a' -e '/\\$/{N;s/\\\n/ /;ta' -e '}')"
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
    if [[ "${line,,}" =~ (curl|wget)[^|]*\|[[:space:]]*(sudo[[:space:]]+)?([/a-z]*/)?(python[0-9.]*|perl|ruby|node)([[:space:]]|\;|\&|\)|$) ]]; then
      err "$f" "curl|<Interpreter> bzw. wget|<Interpreter> nicht erlaubt"
    fi
    if [[ "${line,,}" =~ (\$|\<)\([[:space:]]*(curl|wget)([[:space:]]|\)|$) ]]; then
      err "$f" "\$(curl|wget) bzw. <(curl|wget) nicht erlaubt"
    fi
    if [[ "$line" =~ ^[[:space:]]*([Cc][Oo][Pp][Yy]|[Aa][Dd][Dd])[[:space:]] ]]; then
      while IFS= read -r ref; do
        ref="${ref#*=}"
        if [[ "$ref" == *[/:@]* ]]; then
          err "$f" "--from= mit externem Image nicht erlaubt: $ref"
        fi
      done < <(grep -oiE -- '--from=[^[:space:]]*' <<< "$line" || true)
    fi
    if [[ "$line" =~ ^[[:space:]]*[Rr][Uu][Nn][[:space:]] ]] && [[ "${line,,}" == *--mount* ]]; then
      while IFS= read -r ref; do
        ref="${ref#*=}"
        if [[ "$ref" == *[/:@]* ]]; then
          err "$f" "--mount ...from= mit externem Image nicht erlaubt: $ref"
        fi
      done < <(grep -oiE '(^|[ ,=])from=[^[:space:],]*' <<< "$line" | sed -E 's/^[ ,=]//' || true)
    fi
  done <<< "$joined"
done

if [ "$status" -eq 0 ]; then
  echo "Dockerfiles ok ($#)."
fi
exit "$status"
