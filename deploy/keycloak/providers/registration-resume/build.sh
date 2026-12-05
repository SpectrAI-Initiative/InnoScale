#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "$0")" && pwd)"
output_dir="$(cd "$1" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/META-INF/services"
printf '%s\n' cn.innoscale.oneid.ResumeRegistration > "$stage/META-INF/services/org.keycloak.authentication.FormActionFactory"
docker run --rm --user "$(id -u):$(id -g)" --entrypoint /bin/sh \
  -v "$source_dir:/code:ro" -v "$stage:/out" quay.io/keycloak/keycloak:26.8.2 \
  -c 'classpath=$(printf "%s:" /opt/keycloak/lib/lib/main/*.jar); java /code/Compile.java -cp "$classpath" -d /out /code/ResumeRegistration.java'
(cd "$stage" && zip -qr "$output_dir/innoscale-registration-resume.jar" META-INF cn)
