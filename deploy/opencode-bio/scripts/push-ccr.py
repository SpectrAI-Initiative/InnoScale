#!/usr/bin/env python3
"""Cross-platform Tencent Cloud CCR push & verification tool.

Safety guarantees:
  - ZERO hardcoded credentials: reads CCR_USER and CCR_PASS from environment only.
  - NEVER runs `docker login` and NEVER modifies ~/.docker/config.json: writes
    an ephemeral config.json into a temporary directory passed via `docker --config`,
    and deletes it unconditionally in `finally`.
  - Unconditionally refuses to overwrite `:v2.4.3`.
  - Refuses to overwrite an already-existing remote tag unless `--allow-overwrite`
    is explicitly passed.
  - Retries `docker push` with exponential backoff on transient CCR EOF/502 errors.
  - Queries the remote OCI manifest via scoped Registry v2 Bearer auth to verify
    every compressed layer size (< 150 MiB target; warns > 150 MiB; fails > 200 MiB).
  - Pulls back `<repo>@<digest>` and asserts `/usr/local/bin/opencode` matches the
    pinned SHA256 (`7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109`).

Usage:
  CCR_USER=<account-id> CCR_PASS=<password> \
    python3 deploy/opencode-bio/scripts/push-ccr.py \
      --local innoscale-opencode-runtime:v2.4.3-bio17 \
      --remote ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17
"""

from __future__ import annotations

import argparse
import base64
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

PIN_BINARY_SHA256 = "7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109"
HTTP_TIMEOUT_S = 30
LAYER_WARN_MIB = 150.0
LAYER_FAIL_MIB = 200.0
DIGEST_LINE_RE = re.compile(r"digest:\s*(sha256:[0-9a-f]{64})")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
WWW_AUTH_PARAM_RE = re.compile(r'([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))')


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

MANIFEST_ACCEPT = ", ".join([
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
])


def parse_remote_ref(remote: str) -> tuple[str, str, str]:
    ref = remote.strip()
    if "/" not in ref:
        raise ValueError(f"remote ref must include registry and repository: {remote}")
    registry, rest = ref.split("/", 1)
    if "@" in rest:
        raise ValueError(f"remote ref must specify a :tag, not a @digest: {remote}")
    if ":" not in rest:
        raise ValueError(f"remote ref must include an explicit :tag: {remote}")
    repo, tag = rest.rsplit(":", 1)
    if not registry or not repo or not tag or "/" in tag:
        raise ValueError(f"invalid remote image reference: {remote}")
    return registry, repo, tag


def parse_www_authenticate(header: str) -> dict[str, str]:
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


def get_registry_bearer_token(registry: str, repo: str, user: str, password: str, scope_actions: str = "pull") -> str:
    """Obtain a scoped Registry v2 Bearer token (never scopeless)."""
    base_url = f"https://{registry}/v2/"
    realm = f"https://{registry}/service/token"
    service = registry
    try:
        with urllib.request.urlopen(urllib.request.Request(base_url, method="GET"), timeout=HTTP_TIMEOUT_S) as resp:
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


def fetch_manifest(registry: str, repo: str, reference: str, token: str) -> tuple[int, dict | None]:
    url = f"https://{registry}/v2/{repo}/manifests/{reference}"
    headers = {"Accept": MANIFEST_ACCEPT}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            return resp.status, body
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return 404, None
        raise format_http_error(f"manifest fetch for {reference}", exc) from None


def verify_remote_layers(registry: str, repo: str, digest: str, user: str, password: str) -> None:
    print(f"== checking remote OCI manifest layer sizes for {repo}@{digest}")
    token = get_registry_bearer_token(registry, repo, user, password, scope_actions="pull")
    status, manifest = fetch_manifest(registry, repo, digest, token)
    if status != 200 or not manifest:
        raise RuntimeError(f"failed to fetch manifest for {digest} (HTTP {status})")

    # Resolve OCI index / Docker manifest list to linux/amd64 image manifest when needed,
    # skipping BuildKit attestation entries (platform os/arch == "unknown").
    if "manifests" in manifest and "layers" not in manifest:
        chosen = None
        for item in manifest["manifests"]:
            plat = item.get("platform") or {}
            if plat.get("os") == "linux" and plat.get("architecture") == "amd64":
                chosen = item["digest"]
                break
        if not chosen:
            for item in manifest["manifests"]:
                plat = item.get("platform") or {}
                if plat.get("os") not in (None, "", "unknown") and plat.get("architecture") not in (None, "", "unknown"):
                    chosen = item["digest"]
                    break
        if not chosen and manifest["manifests"]:
            chosen = manifest["manifests"][0]["digest"]
        if not chosen:
            raise RuntimeError("manifest index contains no child manifests")
        status, manifest = fetch_manifest(registry, repo, chosen, token)
        if status != 200 or not manifest:
            raise RuntimeError(f"failed to fetch child manifest {chosen} (HTTP {status})")

    layers = manifest.get("layers") or []
    if not layers:
        raise RuntimeError("manifest contains zero layers")

    mib_sizes = [int(layer.get("size", 0)) / (1024 * 1024) for layer in layers]
    total_mib = sum(mib_sizes)
    max_mib = max(mib_sizes)
    over_warn = [(i, sz) for i, sz in enumerate(mib_sizes) if sz > LAYER_WARN_MIB]
    over_fail = [(i, sz) for i, sz in enumerate(mib_sizes) if sz > LAYER_FAIL_MIB]

    print(f"   layers={len(layers)}, max_compressed={max_mib:.1f} MiB, total_compressed={total_mib:.1f} MiB")
    for idx, sz in over_warn:
        level = "FAIL" if sz > LAYER_FAIL_MIB else "WARN"
        print(f"   [{level}] layer #{idx}: {sz:.1f} MiB compressed (threshold warn={LAYER_WARN_MIB:.0f}, fail={LAYER_FAIL_MIB:.0f})", file=sys.stderr)
    if over_fail:
        raise RuntimeError(
            f"{len(over_fail)} compressed layer(s) exceed {LAYER_FAIL_MIB:.0f} MiB CCR hard limit"
        )
    if not over_warn:
        print(f"   [PASS] all {len(layers)} compressed layers are under {LAYER_WARN_MIB:.0f} MiB")


def push_with_retries(docker_cmd: list[str], cfg_dir: str, remote_tag: str, retries: int) -> str:
    delay = 5
    last_output = ""
    for attempt in range(1, retries + 1):
        print(f"== pushing {remote_tag} (attempt {attempt}/{retries})")
        proc = subprocess.Popen(
            [*docker_cmd, "--config", cfg_dir, "push", remote_tag],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        lines: list[str] = []
        assert proc.stdout is not None
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            lines.append(line)
        rc = proc.wait()
        last_output = "".join(lines)
        if rc == 0:
            digests = DIGEST_LINE_RE.findall(last_output) or DIGEST_RE.findall(last_output)
            if not digests:
                raise RuntimeError("docker push succeeded but reported no sha256 digest")
            return digests[-1]
        if attempt < retries:
            print(
                f"   push attempt {attempt} exited {rc} (possible transient CCR EOF/502); retrying in {delay}s...",
                file=sys.stderr,
            )
            time.sleep(delay)
            delay = min(delay * 2, 60)

    raise RuntimeError(f"docker push failed after {retries} attempts")


def pull_with_retries(docker_cmd: list[str], cfg_dir: str, image_ref: str, retries: int) -> None:
    delay = 5
    for attempt in range(1, retries + 1):
        print(f"== pulling back by digest: {image_ref} (attempt {attempt}/{retries})")
        proc = subprocess.Popen(
            [*docker_cmd, "--config", cfg_dir, "pull", image_ref],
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
                f"   pullback attempt {attempt} exited {rc} (possible transient CCR EOF/timeout); retrying in {delay}s...",
                file=sys.stderr,
            )
            time.sleep(delay)
            delay = min(delay * 2, 60)

    raise RuntimeError(f"docker pull failed after {retries} attempts for {image_ref}")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Push a verified bio runtime image to Tencent Cloud CCR with ephemeral auth and pullback check."
    )
    parser.add_argument("--local", required=True, help="Local Docker image tag to push")
    parser.add_argument("--remote", required=True, help="Remote CCR image tag (registry/repo:tag)")
    parser.add_argument("--retries", type=int, default=5, help="Push retries on transient CCR errors (default: 5)")
    parser.add_argument(
        "--allow-overwrite",
        action="store_true",
        help="Allow overwriting an existing remote tag (still refuses :v2.4.3 unconditionally)",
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

    try:
        registry, repo, tag = parse_remote_ref(args.remote)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    if tag == "v2.4.3":
        print("ERROR: refusing to overwrite delivered :v2.4.3 pin (unconditionally blocked)", file=sys.stderr)
        return 1

    ccr_user = os.environ.get("CCR_USER", "").strip()
    ccr_pass = os.environ.get("CCR_PASS", "").strip()
    if not ccr_user or not ccr_pass:
        print("ERROR: set CCR_USER and CCR_PASS environment variables (never hardcode credentials)", file=sys.stderr)
        return 2

    docker_cmd = shlex.split(args.docker_bin)

    # Verify local image exists before contacting registry
    probe = subprocess.run([*docker_cmd, "image", "inspect", args.local], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if probe.returncode != 0:
        print(f"ERROR: local image not found: {args.local}", file=sys.stderr)
        return 1

    # Check if remote tag already exists
    print(f"== checking remote tag existence: {args.remote}")
    try:
        token = get_registry_bearer_token(registry, repo, ccr_user, ccr_pass, scope_actions="pull")
        status, _ = fetch_manifest(registry, repo, tag, token)
        if status == 200:
            if not args.allow_overwrite:
                print(
                    f"ERROR: remote tag {args.remote} already exists! "
                    "Choose a new tag (recommended) or pass --allow-overwrite explicitly.",
                    file=sys.stderr,
                )
                return 1
            print(f"   [WARN] remote tag {args.remote} exists; overwriting because --allow-overwrite was passed")
        else:
            print(f"   remote tag {args.remote} does not exist yet (safe new push)")
    except Exception as exc:
        print(f"ERROR: failed to query remote registry before push: {exc}", file=sys.stderr)
        return 1

    cfg_dir = tempfile.mkdtemp(prefix="ccr_cfg_")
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

        print(f"== tagging {args.local} -> {args.remote}")
        subprocess.run([*docker_cmd, "--config", cfg_dir, "tag", args.local, args.remote], check=True)

        digest = push_with_retries(docker_cmd, cfg_dir, args.remote, args.retries)
        print(f"\n== registry reported digest: {digest}")

        verify_remote_layers(registry, repo, digest, ccr_user, ccr_pass)

        by_digest = f"{registry}/{repo}@{digest}"
        if args.local != args.remote:
            subprocess.run([*docker_cmd, "--config", cfg_dir, "rmi", args.remote], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        pull_with_retries(docker_cmd, cfg_dir, by_digest, args.retries)

        sha_proc = subprocess.run(
            [*docker_cmd, "run", "--rm", "--entrypoint", "sha256sum", by_digest, "/usr/local/bin/opencode"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
        got_sha = sha_proc.stdout.strip().split()[0]
        if got_sha != PIN_BINARY_SHA256:
            print(
                f"FAIL: pulled image /usr/local/bin/opencode sha256={got_sha}, expected {PIN_BINARY_SHA256}",
                file=sys.stderr,
            )
            return 1
        print(f"   [PASS] pulled image /usr/local/bin/opencode matches pin sha256 ({PIN_BINARY_SHA256})")

        print(
            "\nPUSHED AND VERIFIED:\n"
            f"  by tag    : {args.remote}\n"
            f"  by digest : {by_digest}\n"
            "\nPin the @sha256 digest in AGS / SANDBOX_RUNTIME_IMAGE for immutable deployments.\n"
            "The delivered :v2.4.3 pin remains untouched."
        )
        return 0
    finally:
        rmtree_force(cfg_dir)


if __name__ == "__main__":
    sys.exit(main())
