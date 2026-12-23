#!/usr/bin/env python3
"""Cross-platform Tencent Cloud CCR pull & read-only registry inspection tool.

Why this script exists:
  `docker login ccr.ccs.tencentyun.com` fails with `401 unauthorized: no scope specify`
  because CCR rejects scopeless token requests. This script writes an ephemeral
  `config.json` into a temporary directory passed via `docker --config <tmpdir>`,
  pulls by `:tag` or `@sha256:...` digest with exponential backoff, and removes the
  temporary directory unconditionally in `finally`. It NEVER runs `docker login` and
  NEVER modifies `~/.docker/config.json`.

Safety guarantees:
  - ZERO hardcoded credentials: reads CCR_USER and CCR_PASS from environment only.
  - Credentials are never printed or included in error messages.
  - Supports read-only `--inspect-only` (OCI manifest / compressed layer sizes without
    downloading blobs) and `--list-tags` (sorted remote tag list).

Usage:
  # Pull latest bio17 baseline
  CCR_USER=<account-id> CCR_PASS=<password> \
    python3 deploy/opencode-bio/scripts/pull-ccr.py \
      --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17

  # Pull bio15 base image and also tag locally
  CCR_USER=<account-id> CCR_PASS=<password> \
    python3 deploy/opencode-bio/scripts/pull-ccr.py \
      --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio15 \
      --tag-as innoscale-opencode-runtime:v2.4.3-bio15

  # Pull delivered v2.4.3 pin by immutable @sha256 digest
  CCR_USER=<account-id> CCR_PASS=<password> \
    python3 deploy/opencode-bio/scripts/pull-ccr.py \
      --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime@sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec

  # Read-only manifest & compressed layer inspection (no blob download)
  CCR_USER=<account-id> CCR_PASS=<password> \
    python3 deploy/opencode-bio/scripts/pull-ccr.py --inspect-only \
      --image ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17

  # Read-only sorted tag list
  CCR_USER=<account-id> CCR_PASS=<password> \
    python3 deploy/opencode-bio/scripts/pull-ccr.py --list-tags
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_IMAGE = "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17"
HTTP_TIMEOUT_S = 30
LAYER_WARN_MIB = 150.0
LAYER_FAIL_MIB = 200.0
SHA256_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
WWW_AUTH_PARAM_RE = re.compile(r'([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))')
LINK_NEXT_RE = re.compile(r'<([^>]+)>\s*;\s*rel="?next"?', re.IGNORECASE)

MANIFEST_ACCEPT = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])


def configure_stdio() -> None:
    """Prevent UnicodeEncodeError on Windows GBK/non-UTF-8 consoles."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except OSError:
                pass


def rmtree_force(path: str) -> None:
    """Remove a directory tree reliably on Windows even if files are marked read-only."""
    def _handle_readonly(func, p, _exc_info):
        try:
            os.chmod(p, stat.S_IWRITE | stat.S_IREAD)
            func(p)
        except OSError:
            pass

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=_handle_readonly)
    else:
        shutil.rmtree(path, onerror=_handle_readonly)


def parse_image_ref(image_ref: str, require_reference: bool = True) -> tuple[str, str, str]:
    """Parse registry/repo[:tag][@sha256:...] -> (registry, repo, reference)."""
    ref = image_ref.strip()
    if "/" not in ref:
        raise ValueError(f"image ref must include registry and repository: {image_ref}")
    registry, rest = ref.split("/", 1)
    if not registry or not rest:
        raise ValueError(f"invalid image reference: {image_ref}")

    if "@" in rest:
        repo_part, digest = rest.split("@", 1)
        if ":" in repo_part:
            repo_part = repo_part.rsplit(":", 1)[0]
        if not repo_part or not SHA256_DIGEST_RE.match(digest):
            raise ValueError(f"invalid @sha256 digest in image reference: {image_ref}")
        return registry, repo_part, digest

    if ":" in rest:
        repo_part, tag = rest.rsplit(":", 1)
        if not repo_part or not tag or "/" in tag:
            raise ValueError(f"invalid :tag in image reference: {image_ref}")
        return registry, repo_part, tag

    if require_reference:
        raise ValueError(f"image ref must include an explicit :tag or @sha256:... digest: {image_ref}")
    return registry, rest, ""


def parse_www_authenticate(header: str) -> dict[str, str]:
    """Parse Registry v2 Www-Authenticate parameters (quoted or unquoted)."""
    params: dict[str, str] = {}
    for key, quoted_val, unquoted_val in WWW_AUTH_PARAM_RE.findall(header):
        params[key.lower()] = quoted_val if quoted_val != "" else unquoted_val
    return params


def format_http_error(action: str, exc: urllib.error.HTTPError) -> RuntimeError:
    """Format an HTTPError with a bounded body snippet without leaking auth headers."""
    snippet = ""
    try:
        raw = exc.read(512)
        if raw:
            snippet = " ".join(raw.decode("utf-8", errors="replace").split())
    except OSError:
        snippet = ""
    detail = f"{action} failed with HTTP {exc.code} ({exc.reason})"
    if snippet:
        detail += f": {snippet}"
    return RuntimeError(detail)


def get_registry_bearer_token(
    registry: str,
    repo: str,
    user: str,
    password: str,
    scope_actions: str = "pull",
) -> str:
    """Obtain a scoped Registry v2 Bearer token (never scopeless)."""
    base_url = f"https://{registry}/v2/"
    realm = f"https://{registry}/service/token"
    service = registry
    try:
        with urllib.request.urlopen(
            urllib.request.Request(base_url, method="GET"),
            timeout=HTTP_TIMEOUT_S,
        ) as resp:
            _ = resp.read()
            return ""
    except urllib.error.HTTPError as exc:
        if exc.code != 401:
            raise format_http_error("registry challenge", exc) from None
        www_auth = (exc.headers.get("Www-Authenticate") or "") if exc.headers else ""
        parsed = parse_www_authenticate(www_auth)
        realm = parsed.get("realm", realm)
        service = parsed.get("service", service)

    query = urllib.parse.urlencode({
        "service": service,
        "scope": f"repository:{repo}:{scope_actions}",
    })
    token_url = f"{realm}?{query}" if "?" not in realm else f"{realm}&{query}"
    basic = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    req = urllib.request.Request(token_url, headers={"Authorization": f"Basic {basic}"})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise format_http_error("registry token exchange", exc) from None
    token = payload.get("token") or payload.get("access_token") or ""
    if not token:
        raise RuntimeError("registry token service returned an empty token")
    return token


def fetch_manifest(
    registry: str,
    repo: str,
    reference: str,
    token: str,
) -> tuple[int, dict | None, str]:
    """Fetch OCI/Docker manifest and return (status, parsed_json, content_digest)."""
    url = f"https://{registry}/v2/{repo}/manifests/{reference}"
    headers = {"Accept": MANIFEST_ACCEPT}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
            raw = resp.read()
            digest = (resp.headers.get("Docker-Content-Digest") or "").strip()
            if not digest:
                digest = "sha256:" + hashlib.sha256(raw).hexdigest()
            return resp.status, json.loads(raw.decode("utf-8")), digest
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return 404, None, ""
        raise format_http_error(f"manifest fetch for {reference}", exc) from None


def select_platform_manifest(entries: list[dict]) -> tuple[str, str]:
    """Select linux/amd64 child manifest from an OCI index, skipping attestations."""
    for item in entries:
        plat = item.get("platform") or {}
        if plat.get("os") == "linux" and plat.get("architecture") == "amd64":
            variant = plat.get("variant")
            arch = f"linux/amd64/{variant}" if variant else "linux/amd64"
            return item["digest"], arch
    for item in entries:
        plat = item.get("platform") or {}
        os_name = plat.get("os") or ""
        arch_name = plat.get("architecture") or ""
        if os_name and os_name != "unknown" and arch_name and arch_name != "unknown":
            variant = plat.get("variant")
            platform_str = f"{os_name}/{arch_name}/{variant}" if variant else f"{os_name}/{arch_name}"
            return item["digest"], platform_str
    if entries:
        return entries[0]["digest"], "unknown/unknown"
    raise RuntimeError("manifest index contains no child manifests")


def fetch_config_platform(registry: str, repo: str, config_digest: str, token: str) -> str:
    """Best-effort lookup of os/architecture from the image config blob (tiny JSON)."""
    if not config_digest:
        return "unknown"
    url = f"https://{registry}/v2/{repo}/blobs/{config_digest}"
    headers = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
            cfg = json.loads(resp.read().decode("utf-8"))
        os_name = cfg.get("os") or "unknown"
        arch_name = cfg.get("architecture") or "unknown"
        variant = cfg.get("variant")
        return f"{os_name}/{arch_name}/{variant}" if variant else f"{os_name}/{arch_name}"
    except (urllib.error.URLError, ValueError, OSError):
        return "unknown"


def inspect_remote_image(registry: str, repo: str, reference: str, user: str, password: str) -> int:
    print(f"== inspecting remote manifest (read-only, no blobs downloaded): {registry}/{repo} ({reference})")
    token = get_registry_bearer_token(registry, repo, user, password, scope_actions="pull")
    status, manifest, top_digest = fetch_manifest(registry, repo, reference, token)
    if status == 404 or not manifest:
        print(f"ERROR: remote reference not found: {registry}/{repo} ({reference})", file=sys.stderr)
        return 1

    platform_str = "unknown"
    resolved_digest = top_digest
    index_digest = ""

    if "manifests" in manifest and "layers" not in manifest:
        index_digest = top_digest
        child_digest, platform_str = select_platform_manifest(manifest["manifests"])
        status, manifest, resolved_digest = fetch_manifest(registry, repo, child_digest, token)
        if status != 200 or not manifest:
            print(f"ERROR: failed to fetch child manifest {child_digest} (HTTP {status})", file=sys.stderr)
            return 1
    else:
        cfg_digest = (manifest.get("config") or {}).get("digest", "")
        platform_str = fetch_config_platform(registry, repo, cfg_digest, token)

    layers = manifest.get("layers") or []
    if not layers:
        print("ERROR: manifest contains zero layers", file=sys.stderr)
        return 1

    mib_sizes = [int(layer.get("size", 0)) / (1024 * 1024) for layer in layers]
    total_mib = sum(mib_sizes)
    max_mib = max(mib_sizes)
    max_idx = mib_sizes.index(max_mib)
    over_warn = [(i, sz) for i, sz in enumerate(mib_sizes) if sz > LAYER_WARN_MIB]
    over_fail = [(i, sz) for i, sz in enumerate(mib_sizes) if sz > LAYER_FAIL_MIB]

    if index_digest:
        print(f"   index digest       : {index_digest}")
    print(f"   manifest digest    : {resolved_digest}")
    print(f"   platform           : {platform_str}")
    print(f"   layer count        : {len(layers)}")
    print(f"   total compressed   : {total_mib:.1f} MiB")
    print(f"   largest layer      : #{max_idx} = {max_mib:.1f} MiB compressed")
    print(f"   immutable pin ref  : {registry}/{repo}@{top_digest}")

    for idx, sz in over_warn:
        level = "FAIL" if sz > LAYER_FAIL_MIB else "WARN"
        print(
            f"   [{level}] layer #{idx}: {sz:.1f} MiB compressed "
            f"(CCR threshold warn={LAYER_WARN_MIB:.0f}, fail={LAYER_FAIL_MIB:.0f})",
            file=sys.stderr,
        )
    if not over_warn:
        print(f"   [PASS] all {len(layers)} compressed layers are under {LAYER_WARN_MIB:.0f} MiB")
    return 1 if over_fail else 0


def list_remote_tags(registry: str, repo: str, user: str, password: str) -> int:
    print(f"== listing remote tags (read-only): {registry}/{repo}")
    token = get_registry_bearer_token(registry, repo, user, password, scope_actions="pull")
    tags: set[str] = set()
    next_url: str | None = f"https://{registry}/v2/{repo}/tags/list?n=1000"
    pages = 0

    while next_url and pages < 20:
        pages += 1
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(next_url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
                link_hdr = resp.headers.get("Link") or ""
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                print(f"ERROR: repository not found: {registry}/{repo}", file=sys.stderr)
                return 1
            raise format_http_error("tags/list query", exc) from None

        for tag in payload.get("tags") or []:
            tags.add(str(tag))

        match = LINK_NEXT_RE.search(link_hdr)
        if match:
            next_url = urllib.parse.urljoin(f"https://{registry}", match.group(1))
        else:
            next_url = None

    sorted_tags = sorted(tags)
    print(f"   found {len(sorted_tags)} tag(s):")
    for tag in sorted_tags:
        print(f"   - {tag}")
    return 0


def pull_with_retries(docker_cmd: list[str], cfg_dir: str, image: str, retries: int) -> None:
    delay = 5
    for attempt in range(1, retries + 1):
        print(f"== pulling {image} (attempt {attempt}/{retries})")
        proc = subprocess.Popen(
            [*docker_cmd, "--config", cfg_dir, "pull", image],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
        rc = proc.wait()
        if rc == 0:
            return
        if attempt < retries:
            print(
                f"   pull attempt {attempt} exited {rc} (possible transient CCR timeout/EOF); retrying in {delay}s...",
                file=sys.stderr,
            )
            time.sleep(delay)
            delay = min(delay * 2, 60)

    raise RuntimeError(f"docker pull failed after {retries} attempts")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Pull or inspect images from Tencent Cloud CCR using ephemeral scoped auth (never runs docker login)."
    )
    parser.add_argument(
        "--image",
        default=DEFAULT_IMAGE,
        help=f"Remote CCR image ref (:tag or @sha256:...) (default: {DEFAULT_IMAGE})",
    )
    parser.add_argument(
        "--tag-as",
        default=None,
        help="Optional additional local Docker tag to apply after pull (e.g. innoscale-opencode-runtime:v2.4.3-bio15)",
    )
    parser.add_argument(
        "--inspect-only",
        action="store_true",
        help="Read-only: inspect remote OCI manifest (digest, arch, layer count, compressed MiB) without downloading blobs",
    )
    parser.add_argument(
        "--list-tags",
        action="store_true",
        help="Read-only: query /v2/<repo>/tags/list and print sorted tags without downloading blobs",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=5,
        help="Pull retries with exponential backoff on transient CCR timeouts/EOF (default: 5)",
    )
    parser.add_argument(
        "--docker-bin",
        default="docker",
        help='Docker CLI command (default: docker; e.g. "sudo -n docker")',
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    args = parse_args(argv)
    if args.retries < 1:
        print("ERROR: --retries must be >= 1", file=sys.stderr)
        return 2
    if args.inspect_only and args.list_tags:
        print("ERROR: --inspect-only and --list-tags are mutually exclusive", file=sys.stderr)
        return 2
    if args.tag_as and (args.inspect_only or args.list_tags):
        print("ERROR: --tag-as cannot be combined with --inspect-only or --list-tags", file=sys.stderr)
        return 2

    try:
        registry, repo, reference = parse_image_ref(args.image, require_reference=not args.list_tags)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    ccr_user = os.environ.get("CCR_USER", "").strip()
    ccr_pass = os.environ.get("CCR_PASS", "").strip()
    if not ccr_user or not ccr_pass:
        print("ERROR: set CCR_USER and CCR_PASS environment variables (never hardcode credentials)", file=sys.stderr)
        return 2

    try:
        if args.list_tags:
            return list_remote_tags(registry, repo, ccr_user, ccr_pass)
        if args.inspect_only:
            return inspect_remote_image(registry, repo, reference, ccr_user, ccr_pass)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    docker_cmd = shlex.split(args.docker_bin)
    cfg_dir = tempfile.mkdtemp(prefix="ccr_pull_cfg_")
    try:
        try:
            os.chmod(cfg_dir, 0o700)
        except OSError:
            pass
        auth_b64 = base64.b64encode(f"{ccr_user}:{ccr_pass}".encode("utf-8")).decode("ascii")
        cfg_path = os.path.join(cfg_dir, "config.json")
        with open(cfg_path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump({"auths": {registry: {"auth": auth_b64}}}, fh)
            fh.write("\n")
        try:
            os.chmod(cfg_path, 0o600)
        except OSError:
            pass

        pull_with_retries(docker_cmd, cfg_dir, args.image, args.retries)

        if args.tag_as:
            print(f"== tagging {args.image} -> {args.tag_as}")
            subprocess.run([*docker_cmd, "--config", cfg_dir, "tag", args.image, args.tag_as], check=True)

        proc = subprocess.run(
            [*docker_cmd, "image", "inspect", args.tag_as or args.image],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
        info = json.loads(proc.stdout)[0]
        labels = (info.get("Config") or {}).get("Labels") or {}
        size_bytes = int(info.get("Size", 0))
        layers = (info.get("RootFS") or {}).get("Layers") or []
        print("\nPULLED SUCCESSFULLY:")
        print(f"  source    : {args.image}")
        if args.tag_as:
            print(f"  local tag : {args.tag_as}")
        print(f"  image id  : {info.get('Id')}")
        print(f"  size      : {size_bytes:,} bytes ({size_bytes / (1024 ** 3):.2f} GiB), {len(layers)} layers")
        print(f"  bio-tag   : {labels.get('ai.innoscale.opencode.bio-tag', '<unset>')}")
        return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    finally:
        rmtree_force(cfg_dir)


if __name__ == "__main__":
    sys.exit(main())
