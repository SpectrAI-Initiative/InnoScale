#!/usr/bin/env bash
# 编译手机号准入 SPI：在 Keycloak 镜像里用它的 lib 直接 javac，不需要 Maven。
#   bash build.sh <输出目录>
set -euo pipefail

source_dir="$(cd "$(dirname "$0")" && pwd)"
output_dir="$(cd "${1:?usage: build.sh <output-dir>}" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/META-INF/services"
printf '%s\n' 'cn.innoscale.identitygate.EnsurePhoneBound$Factory' \
              'cn.innoscale.identitygate.InnoScaleUsernameForm$Factory' \
  > "$stage/META-INF/services/org.keycloak.authentication.AuthenticatorFactory"

printf '%s\n' 'cn.innoscale.identitygate.TencentSender' > "$stage/META-INF/services/cc.coopersoft.keycloak.phone.providers.spi.MessageSenderServiceProviderFactory"
docker run --rm -v "$output_dir:/deps:ro"  --user "$(id -u):$(id -g)" --entrypoint /bin/sh \
  -v "$source_dir:/code:ro" -v "$stage:/out" quay.io/keycloak/keycloak:26.8.2 \
  -c 'classpath=$(printf "%s:" /deps/keycloak-phone-provider-*.jar /opt/keycloak/lib/lib/main/*.jar /opt/keycloak/lib/lib/boot/*.jar); \
      java /code/Compile.java -cp "$classpath" -d /out \
        $(find /code/src -name "*.java")'

(cd "$stage" && zip -qr "$output_dir/innoscale-identity-gate.jar" META-INF cn)
echo "built $output_dir/innoscale-identity-gate.jar"
