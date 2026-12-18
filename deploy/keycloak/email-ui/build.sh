#!/usr/bin/env bash
set -euo pipefail
source_dir="$(cd "$(dirname "$0")" && pwd)"
compiler_dir="$(cd "$source_dir/../providers/registration-resume" && pwd)"
output_dir="$(cd "$1" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/META-INF/services"
printf '%s\n' cn.innoscale.oneid.PendingRegistrationPasswordForm cn.innoscale.oneid.ContinueRegistration > "$stage/META-INF/services/org.keycloak.authentication.AuthenticatorFactory"
printf "%s\n" cn.innoscale.oneid.FirstPassword > "$stage/META-INF/services/org.keycloak.authentication.RequiredActionFactory"
docker run --rm --user "$(id -u):$(id -g)" --entrypoint /bin/sh \
  -v "$source_dir:/code:ro" -v "$compiler_dir:/compiler:ro" -v "$stage:/out" quay.io/keycloak/keycloak:26.8.2 \
  -c 'classpath=$(printf "%s:" /opt/keycloak/lib/lib/main/*.jar); java /compiler/Compile.java -cp "$classpath" -d /out /code/*.java'
(cd "$stage" && zip -qr "$output_dir/innoscale-email-resume.jar" META-INF cn)
