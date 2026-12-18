#!/usr/bin/env bash
# 下载并校验 OneID 身份插件。只依赖 curl + shasum/sha256sum，不需要本地 JDK/Maven。
# 用法：bash fetch-providers.sh [输出目录]（默认 ./providers）
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${1:-$here/providers}"
mkdir -p "$out"

sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

python3 - "$here/providers.lock.json" <<'PY' > /tmp/oneid-providers.tsv
import json,sys
d=json.load(open(sys.argv[1]))
for p in d["providers"]:
    print("\t".join([p["name"], p["version"], p["url"], p["sha256"]]))
PY

while IFS=$'\t' read -r name version url want; do
  file="$out/${name}-${version}.jar"
  if [ -n "${KC_PROVIDER_CACHE:-}" ] && [ -f "$KC_PROVIDER_CACHE/$name-$version.jar" ]; then
    cp "$KC_PROVIDER_CACHE/$name-$version.jar" "$file"
  fi
  if [ -f "$file" ] && [ "$(sha "$file")" = "$want" ]; then
    echo "ok      $name $version"
    continue
  fi
  echo "fetch   $name $version"
  curl -fsSL --retry 3 --max-time 300 -o "$file.tmp" "$url"
  got="$(sha "$file.tmp")"
  if [ "$got" != "$want" ]; then
    rm -f "$file.tmp"
    echo "checksum mismatch for $name: got $got want $want" >&2
    exit 1
  fi
  mv "$file.tmp" "$file"
done < /tmp/oneid-providers.tsv
echo "providers ready in $out"
