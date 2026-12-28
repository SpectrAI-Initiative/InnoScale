#!/usr/bin/env python3
"""Make a pre environment's sandbox egress match its own cloud resources.

A sandbox runs in VPC mode with no route to the internet, so its traffic has to
leave through the squid proxy on the environment's own CVM. Three things have to
agree for that to work, and all three used to be set by hand on each host:

  * the host security group lets the sandbox subnet in on 3128
  * the sandbox security group lets 3128 out to the host, ordered BEFORE the
    blanket "deny the private range" rule (appending it is a no-op)
  * the AGS tool carries the proxy variables and the runtime image

Nothing here is configuration a person has to keep in sync: the subnets and the
sandbox security group come from the tool's own VpcConfig, the host security
group from the CVM that owns the relay address, and the image from what the
control plane already reads. Give it the tool name and the relay address and it
derives the rest.

It only ever adds a missing rule or corrects a field that differs. Nothing is
deleted, and without --apply nothing is changed at all.

  scripts/ensure-sandbox-egress.py --tool-name innoscale-opencode-2-4-3-pre3 \
      --relay-bind 172.17.16.12 --image ccr.../innoscale-opencode-runtime:v2.4.3-bio23
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request

PROXY_PORT = 3128
# The pre stacks share one Tencent account, so an environment is identified by
# its own tool; never by a name pattern that another stack could also match.
TOOL_PAGE = 50


class ApiError(RuntimeError):
    pass


def _sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def call(service: str, action: str, version: str, region: str, payload: dict,
         *, secret_id: str, secret_key: str) -> dict:
    """One TC3-signed POST. Stdlib only, so this runs anywhere python3 does."""
    host = f"{service}.tencentcloudapi.com"
    body = json.dumps(payload or {}, separators=(",", ":"))
    now = int(time.time())
    date = time.strftime("%Y-%m-%d", time.gmtime(now))
    signed_headers = "content-type;host;x-tc-action"
    canonical = "\n".join([
        "POST", "/", "",
        f"content-type:application/json\nhost:{host}\nx-tc-action:{action.lower()}\n",
        signed_headers,
        hashlib.sha256(body.encode("utf-8")).hexdigest(),
    ])
    scope = f"{date}/{service}/tc3_request"
    to_sign = "\n".join([
        "TC3-HMAC-SHA256", str(now), scope,
        hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
    ])
    key = _sign(("TC3" + secret_key).encode("utf-8"), date)
    key = _sign(key, service)
    key = _sign(key, "tc3_request")
    signature = hmac.new(key, to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    request = urllib.request.Request(f"https://{host}/", data=body.encode("utf-8"), method="POST")
    request.add_header("Content-Type", "application/json")
    request.add_header("Host", host)
    request.add_header("X-TC-Action", action)
    request.add_header("X-TC-Version", version)
    request.add_header("X-TC-Region", region)
    request.add_header("X-TC-Timestamp", str(now))
    request.add_header(
        "Authorization",
        f"TC3-HMAC-SHA256 Credential={secret_id}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}",
    )
    try:
        with urllib.request.urlopen(request, timeout=40) as response:
            parsed = json.loads(response.read())["Response"]
    except urllib.error.HTTPError as error:  # the body still carries the reason
        raise ApiError(f"{action} HTTP {error.code}: {error.read()[:300]!r}") from None
    if "Error" in parsed:
        raise ApiError(f"{action}: {parsed['Error'].get('Code')} {parsed['Error'].get('Message')}")
    return parsed


# ---------------------------------------------------------------- matching

def _ports(spec: str) -> set[int] | None:
    """The ports a rule covers; None means every port."""
    spec = (spec or "ALL").strip()
    if spec.upper() == "ALL":
        return None
    covered: set[int] = set()
    for piece in spec.split(","):
        piece = piece.strip()
        if "-" in piece:
            low, _, high = piece.partition("-")
            covered.update(range(int(low), int(high) + 1))
        elif piece:
            covered.add(int(piece))
    return covered


def _covers_port(policy: dict, port: int) -> bool:
    ports = _ports(policy.get("Port", "ALL"))
    return ports is None or port in ports


def _covers_protocol(policy: dict) -> bool:
    return (policy.get("Protocol") or "ALL").upper() in ("ALL", "TCP")


def _covers_address(policy: dict, address: str) -> bool:
    """True when the rule's CIDR contains `address` (an IP or a network)."""
    import ipaddress

    cidr = policy.get("CidrBlock") or policy.get("Ipv6CidrBlock")
    if not cidr:
        return False  # a security-group or template reference: never assume it matches
    try:
        block = ipaddress.ip_network(cidr, strict=False)
        want = ipaddress.ip_network(address, strict=False)
    except ValueError:
        return False
    return want.subnet_of(block)


def decide(policies: list[dict], address: str, port: int) -> tuple[str, dict | None]:
    """What the group does with `address` on `port`, by rule order."""
    for policy in policies:
        if _covers_protocol(policy) and _covers_port(policy, port) and _covers_address(policy, address):
            return (policy.get("Action") or "").upper(), policy
    return "NONE", None  # security groups default to deny


# --------------------------------------------------------------- discovery

def find_tool(api, tool_name: str) -> dict:
    offset = 0
    while True:
        page = api("ags", "DescribeSandboxToolList", "2025-09-20",
                   {"Limit": TOOL_PAGE, "Offset": offset})
        tools = page.get("SandboxToolSet") or []
        for tool in tools:
            if tool.get("ToolName") == tool_name:
                return tool
        if len(tools) < TOOL_PAGE:
            raise ApiError(f"no AGS tool named {tool_name}")
        offset += TOOL_PAGE


def host_group_of(api, relay_bind: str) -> str:
    found = api("cvm", "DescribeInstances", "2017-03-12",
                {"Filters": [{"Name": "private-ip-address", "Values": [relay_bind]}]})
    instances = found.get("InstanceSet") or []
    if len(instances) != 1:
        raise ApiError(f"{len(instances)} CVMs own {relay_bind}; expected exactly one")
    groups = instances[0].get("SecurityGroupIds") or []
    if len(groups) != 1:
        raise ApiError(f"CVM {instances[0].get('InstanceId')} has {len(groups)} security groups; "
                       "say which one with --host-security-group")
    return groups[0]


# ------------------------------------------------------------------ ensure

def ensure_host_ingress(api, group: str, cidrs: list[str], *, apply: bool) -> list[str]:
    """The host accepts the proxy port from each sandbox subnet."""
    changes: list[str] = []
    described = api("vpc", "DescribeSecurityGroupPolicies", "2017-03-12", {"SecurityGroupId": group})
    policy_set = described.get("SecurityGroupPolicySet") or {}
    ingress = policy_set.get("Ingress") or []
    for cidr in cidrs:
        verdict, _ = decide(ingress, cidr, PROXY_PORT)
        if verdict == "ACCEPT":
            print(f"  ok   {group} 入站 {PROXY_PORT} ← {cidr}")
            continue
        changes.append(f"{group} 入站 {PROXY_PORT} ← {cidr}（当前 {verdict}）")
        print(f"  ADD  {group} 入站 {PROXY_PORT} ← {cidr}（当前 {verdict}）")
        if apply:
            api("vpc", "CreateSecurityGroupPolicies", "2017-03-12", {
                "SecurityGroupId": group,
                "SecurityGroupPolicySet": {"Ingress": [{
                    "Protocol": "TCP", "Port": str(PROXY_PORT), "CidrBlock": cidr,
                    "Action": "ACCEPT", "PolicyDescription": "egress proxy from AGS sandboxes",
                }]},
            })
    return changes


def ensure_sandbox_egress(api, groups: list[str], relay_bind: str, *, apply: bool) -> list[str]:
    """Sandboxes reach the proxy. The rule must sit BEFORE the private-range deny."""
    changes: list[str] = []
    want = f"{relay_bind}/32"
    for group in groups:
        described = api("vpc", "DescribeSecurityGroupPolicies", "2017-03-12", {"SecurityGroupId": group})
        egress = (described.get("SecurityGroupPolicySet") or {}).get("Egress") or []
        verdict, policy = decide(egress, want, PROXY_PORT)
        if verdict == "ACCEPT":
            print(f"  ok   {group} 出站 {PROXY_PORT} → {want}")
            continue
        blocker = (policy or {}).get("CidrBlock", "默认拒绝")
        changes.append(f"{group} 出站 {PROXY_PORT} → {want}（被 {blocker} 的 {verdict} 挡住）")
        print(f"  ADD  {group} 出站 {PROXY_PORT} → {want}（被 {blocker} 的 {verdict} 挡住，插到首位）")
        if apply:
            api("vpc", "CreateSecurityGroupPolicies", "2017-03-12", {
                "SecurityGroupId": group,
                # Index 0: appending leaves it behind the deny that caused this.
                "SecurityGroupPolicySet": {"Egress": [{
                    "PolicyIndex": 0,
                    "Protocol": "TCP", "Port": str(PROXY_PORT), "CidrBlock": want,
                    "Action": "ACCEPT", "PolicyDescription": "egress proxy on the pre CVM",
                }]},
            })
    return changes


def proxy_env(relay_bind: str) -> dict[str, str]:
    url = f"http://{relay_bind}:{PROXY_PORT}"
    skip = f"{relay_bind},localhost,127.0.0.1"
    return {
        "HTTP_PROXY": url, "HTTPS_PROXY": url, "NO_PROXY": skip,
        "http_proxy": url, "https_proxy": url, "no_proxy": skip,
    }


def ensure_tool(api, tool: dict, relay_bind: str, image: str | None, *, apply: bool) -> list[str]:
    """The tool hands every sandbox the proxy variables, and runs `image`."""
    changes: list[str] = []
    config = dict(tool.get("CustomConfiguration") or {})
    env = {entry.get("Name"): entry.get("Value") for entry in (config.get("Env") or [])}
    wanted = proxy_env(relay_bind)
    missing = {name: value for name, value in wanted.items() if env.get(name) != value}
    if missing:
        changes.append(f"工具代理变量 {sorted(missing)}")
        print(f"  ADD  工具代理变量 → {relay_bind}:{PROXY_PORT}: {sorted(missing)}")
    else:
        print(f"  ok   工具代理变量已指向 {relay_bind}:{PROXY_PORT}")
    if image and config.get("Image") != image:
        changes.append(f"工具镜像 {config.get('Image')} → {image}")
        print(f"  SET  工具镜像 {config.get('Image')} → {image}")
    elif image:
        print(f"  ok   工具镜像已是 {image}")
    if not changes or not apply:
        return changes
    env.update(wanted)
    if image:
        config["Image"] = image
    # ImageDigest is rejected on update, and a stale one would pin the old image.
    config.pop("ImageDigest", None)
    config["Env"] = [{"Name": name, "Value": value} for name, value in sorted(env.items())]
    # StorageMounts cannot be re-sent ("only StorageSource.Image is supported");
    # leaving it out keeps the COS mount the tool already has.
    api("ags", "UpdateSandboxTool", "2025-09-20", {
        "ToolId": tool["ToolId"], "CustomConfiguration": config,
    })
    print("  note DescribeSandboxToolList lags minutes behind this write; re-read later, not now.")
    return changes


def render_clients(directory: str, cidrs: list[str], relay_bind: str) -> None:
    """The two files squid.conf reads, so the conf itself stays environment-free."""
    os.makedirs(directory, exist_ok=True)
    for name, lines in (("sandbox-clients.txt", cidrs), ("probe-clients.txt", [f"{relay_bind}/32"])):
        path = os.path.join(directory, name)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("# generated by scripts/ensure-sandbox-egress.py; do not edit by hand\n")
            handle.write("".join(f"{line}\n" for line in lines))
        print(f"  wrote {path}: {', '.join(lines)}")


# -------------------------------------------------------------------- main

def read_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            name, _, value = line.partition("=")
            values[name.strip()] = value.strip().strip('"').strip("'")
    return values


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--env-file", help="read the settings below from a materialised .env.docker.<slug>")
    parser.add_argument("--tool-name", help="SANDBOX_AGS_TOOL_NAME")
    parser.add_argument("--relay-bind", help="the CVM private address sandboxes dial (from SANDBOX_RELAY_BASE_URL)")
    parser.add_argument("--image", help="SANDBOX_RUNTIME_IMAGE; left alone when omitted")
    parser.add_argument("--region", default=os.environ.get("SANDBOX_AGS_REGION", "ap-shanghai"))
    parser.add_argument("--host-security-group", help="override when the CVM has more than one")
    parser.add_argument("--render-dir", help="write sandbox-clients.txt / probe-clients.txt here")
    parser.add_argument("--apply", action="store_true", help="make the changes; otherwise only print them")
    args = parser.parse_args()

    settings = read_env_file(args.env_file) if args.env_file else {}
    tool_name = args.tool_name or settings.get("SANDBOX_AGS_TOOL_NAME")
    relay_url = settings.get("SANDBOX_RELAY_BASE_URL", "")
    relay_bind = args.relay_bind
    if not relay_bind and relay_url:
        host = relay_url.split("//", 1)[-1].split("/", 1)[0]
        relay_bind = host.rsplit(":", 1)[0]
    image = args.image or settings.get("SANDBOX_RUNTIME_IMAGE")
    secret_id = settings.get("TENCENTCLOUD_SECRET_ID") or os.environ.get("TENCENTCLOUD_SECRET_ID", "")
    secret_key = settings.get("TENCENTCLOUD_SECRET_KEY") or os.environ.get("TENCENTCLOUD_SECRET_KEY", "")
    if not tool_name or not relay_bind:
        print("need --tool-name and --relay-bind (or an --env-file carrying them)", file=sys.stderr)
        return 2
    if not secret_id or not secret_key:
        print("need TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY", file=sys.stderr)
        return 2

    def api(service: str, action: str, version: str, payload: dict) -> dict:
        return call(service, action, version, args.region, payload,
                    secret_id=secret_id, secret_key=secret_key)

    try:
        tool = find_tool(api, tool_name)
        vpc_config = (tool.get("NetworkConfiguration") or {}).get("VpcConfig") or {}
        subnet_ids = vpc_config.get("SubnetIds") or []
        sandbox_groups = vpc_config.get("SecurityGroupIds") or []
        if not subnet_ids or not sandbox_groups:
            raise ApiError(f"{tool_name} has no VPC subnets or security groups to derive from")
        subnets = api("vpc", "DescribeSubnets", "2017-03-12", {"SubnetIds": subnet_ids})
        cidrs = [subnet["CidrBlock"] for subnet in (subnets.get("SubnetSet") or [])]
        host_group = args.host_security_group or host_group_of(api, relay_bind)

        print(f"环境: 工具 {tool['ToolId']} ({tool_name})")
        print(f"  沙箱子网 {', '.join(f'{i}={c}' for i, c in zip(subnet_ids, cidrs))}")
        print(f"  沙箱安全组 {', '.join(sandbox_groups)} / 宿主安全组 {host_group} / 代理 {relay_bind}:{PROXY_PORT}")
        print("计划" if not args.apply else "执行")
        changes = ensure_host_ingress(api, host_group, cidrs, apply=args.apply)
        changes += ensure_sandbox_egress(api, sandbox_groups, relay_bind, apply=args.apply)
        changes += ensure_tool(api, tool, relay_bind, image, apply=args.apply)
        if args.render_dir:
            render_clients(args.render_dir, cidrs, relay_bind)
    except ApiError as error:
        print(f"失败: {error}", file=sys.stderr)
        return 1

    if not changes:
        print("已经一致，无需改动。")
    elif args.apply:
        print(f"已改动 {len(changes)} 项。")
    else:
        print(f"待改动 {len(changes)} 项；加 --apply 才会真正执行。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
