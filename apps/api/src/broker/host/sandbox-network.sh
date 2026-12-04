#!/usr/bin/env bash
# Isolated Docker network + host firewall for agent sandboxes (docker provider).
# Sandbox 需求 §7: least-privilege network, no cloud metadata, no internal
# networks, no sandbox-to-sandbox traffic. Run as root on the Docker host,
# at boot and after Docker restarts (rules do not survive a reboot).
#
#   sudo apps/api/src/broker/host/sandbox-network.sh          # apply
#   sudo apps/api/src/broker/host/sandbox-network.sh --check  # rules present? exit 1 if missing
#   sudo apps/api/src/broker/host/sandbox-network.sh --verify # probe from throwaway sandboxes that isolation works
#   sudo apps/api/src/broker/host/sandbox-network.sh --down   # remove rules and network
#
# Settings (environment):
#   SANDBOX_DOCKER_NETWORK      network name            (default innoscale-sandbox)
#   SANDBOX_DOCKER_SUBNET       sandbox subnet          (default 10.250.0.0/24; must not overlap the VPC)
#   SANDBOX_DOCKER_IP_RANGE     range Docker assigns to sandboxes (default 10.250.0.128/25)
#   SANDBOX_DOCKER_CONTROL_IP   fixed IP of the control-plane container on this network (default 10.250.0.2);
#                               must be outside IP_RANGE so no sandbox can ever be given it
#   SANDBOX_DOCKER_CONTROL_PORTS ports sandboxes may reach on CONTROL_IP, e.g. the LLM relay (default 8787)
#   SANDBOX_DOCKER_HOST_PORTS   ports sandboxes may reach on the host itself (default none; dev only)
#   SANDBOX_EGRESS              internet | none         (default internet: public internet allowed)
set -euo pipefail

NETWORK="${SANDBOX_DOCKER_NETWORK:-innoscale-sandbox}"
SUBNET="${SANDBOX_DOCKER_SUBNET:-10.250.0.0/24}"
IP_RANGE="${SANDBOX_DOCKER_IP_RANGE:-10.250.0.128/25}"
CONTROL_IP="${SANDBOX_DOCKER_CONTROL_IP:-10.250.0.2}"
CONTROL_PORTS="${SANDBOX_DOCKER_CONTROL_PORTS:-8787}"
HOST_PORTS="${SANDBOX_DOCKER_HOST_PORTS:-}"
EGRESS="${SANDBOX_EGRESS:-internet}"
BRIDGE="br-innosbx"
FWD_CHAIN="INNOSCALE-SBX"
IN_CHAIN="INNOSCALE-SBX-IN"
# Never reachable from a sandbox: cloud metadata/link-local, RFC1918, CGNAT, loopback, multicast.
BLOCKED_CIDRS="169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 127.0.0.0/8 224.0.0.0/4 240.0.0.0/4"

die() { echo "sandbox-network: $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "run as root"
command -v iptables >/dev/null || die "iptables not found"
[[ "$EGRESS" == internet || "$EGRESS" == none ]] || die "SANDBOX_EGRESS must be internet or none"

ip_to_int() { local IFS=.; read -r a b c d <<<"$1"; echo $(( (a << 24) | (b << 16) | (c << 8) | d )); }
in_cidr() { # ip cidr
  local net="${2%/*}" bits="${2#*/}"
  local mask=$(( bits == 0 ? 0 : (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF ))
  (( ($(ip_to_int "$1") & mask) == ($(ip_to_int "$net") & mask) ))
}
# The control plane is trusted by IP. If Docker could hand that IP to a
# sandbox, the sandbox would inherit the trust, so keep it out of the pool.
in_cidr "$CONTROL_IP" "$SUBNET" || die "CONTROL_IP $CONTROL_IP is not inside SUBNET $SUBNET"
in_cidr "$CONTROL_IP" "$IP_RANGE" && die "CONTROL_IP $CONTROL_IP must be outside IP_RANGE $IP_RANGE"
in_cidr "${IP_RANGE%/*}" "$SUBNET" || die "IP_RANGE $IP_RANGE is not inside SUBNET $SUBNET"

ensure_jump() { # chain-from chain-to match...
  local from="$1" to="$2"; shift 2
  iptables -C "$from" "$@" -j "$to" 2>/dev/null || iptables -I "$from" 1 "$@" -j "$to"
}

remove_rules() {
  iptables -D DOCKER-USER -i "$BRIDGE" -j "$FWD_CHAIN" 2>/dev/null || true
  iptables -D INPUT -i "$BRIDGE" -j "$IN_CHAIN" 2>/dev/null || true
  for chain in "$FWD_CHAIN" "$IN_CHAIN"; do
    iptables -F "$chain" 2>/dev/null || true
    iptables -X "$chain" 2>/dev/null || true
  done
}

check() {
  local ok=0
  [[ "$(docker network inspect -f '{{index .Options "com.docker.network.bridge.enable_icc"}}' "$NETWORK" 2>/dev/null)" == "false" ]] \
    || { echo "missing: network $NETWORK with icc disabled"; ok=1; }
  [[ "$(docker network inspect -f '{{range .IPAM.Config}}{{.IPRange}}{{end}}' "$NETWORK" 2>/dev/null)" == "$IP_RANGE" ]] \
    || { echo "missing: ip-range $IP_RANGE on $NETWORK"; ok=1; }
  iptables -C DOCKER-USER -i "$BRIDGE" -j "$FWD_CHAIN" 2>/dev/null || { echo "missing: DOCKER-USER jump"; ok=1; }
  iptables -C INPUT -i "$BRIDGE" -j "$IN_CHAIN" 2>/dev/null || { echo "missing: INPUT jump"; ok=1; }
  [[ $ok -eq 0 ]] && echo "sandbox network isolation OK ($NETWORK, $SUBNET, egress=$EGRESS)"
  return $ok
}

verify() {
  local image="${SANDBOX_VERIFY_IMAGE:-busybox:1.36}" fail=0 a b bip gw
  check >/dev/null || die "rules missing; run without arguments first"
  docker pull -q "$image" >/dev/null
  a="innoscale-sbx-verify-a"; b="innoscale-sbx-verify-b"
  docker rm -f "$a" "$b" >/dev/null 2>&1 || true
  for name in "$a" "$b"; do
    docker run -d --name "$name" --network "$NETWORK" --init --cap-drop ALL --label innoscale.sandbox.verify=1 \
      "$image" sh -c 'echo ok > /tmp/index.html; httpd -f -p 4096 -h /tmp' >/dev/null
  done
  sleep 1
  bip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NETWORK\").IPAddress}}" "$b")"
  gw="$(docker network inspect -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}' "$NETWORK")"
  probe() { # label target expect
    local got=blocked
    docker exec "$a" timeout 6 nc -w 4 "${2% *}" "${2#* }" </dev/null >/dev/null 2>&1 && got=reachable
    printf '  %-34s %-9s %s\n' "$1" "$got" "$([[ $got == "$3" ]] && echo ok || echo FAIL)"
    [[ $got == "$3" ]] || fail=1
  }
  echo "probing from a throwaway sandbox on $NETWORK:"
  probe "other sandbox" "$bip 4096" blocked
  probe "cloud metadata 169.254.0.23" "169.254.0.23 80" blocked
  probe "cloud metadata 169.254.169.254" "169.254.169.254 80" blocked
  probe "host via bridge gateway :22" "$gw 22" blocked
  for host_ip in $(hostname -I 2>/dev/null); do
    [[ "$host_ip" == *:* || "$host_ip" == "$gw" ]] && continue
    probe "host address $host_ip :22" "$host_ip 22" blocked
  done
  if docker exec "$a" timeout 10 wget -q -T 8 -O /dev/null https://registry.npmmirror.com/ 2>/dev/null; then
    echo "  public internet                    reachable $([[ $EGRESS == internet ]] && echo ok || echo FAIL)"
    [[ $EGRESS == internet ]] || fail=1
  else
    echo "  public internet                    blocked   $([[ $EGRESS == none ]] && echo ok || echo 'check (egress=internet but no answer)')"
  fi
  docker rm -f "$a" "$b" >/dev/null
  [[ $fail -eq 0 ]] && echo "sandbox network isolation verified" || echo "sandbox network isolation FAILED"
  return $fail
}

case "${1:-}" in
  --verify)
    verify; exit $? ;;
  --down)
    remove_rules
    docker network rm "$NETWORK" >/dev/null 2>&1 || true
    echo "removed sandbox network rules and $NETWORK"
    exit 0 ;;
  --check)
    check; exit $? ;;
  "") ;;
  *) die "unknown option $1" ;;
esac

# 1. Network: fixed bridge name and subnet, container-to-container traffic off (icc=false).
if ! docker network inspect "$NETWORK" >/dev/null 2>&1; then
  docker network create \
    --driver bridge \
    --subnet "$SUBNET" \
    --ip-range "$IP_RANGE" \
    --opt com.docker.network.bridge.name="$BRIDGE" \
    --opt com.docker.network.bridge.enable_icc=false \
    --label innoscale.sandbox=1 \
    --label innoscale.sandbox.isolated=1 \
    "$NETWORK" >/dev/null
  echo "created network $NETWORK ($SUBNET, bridge $BRIDGE)"
else
  [[ "$(docker network inspect -f '{{index .Options "com.docker.network.bridge.enable_icc"}}' "$NETWORK")" == "false" ]] \
    || die "network $NETWORK exists without icc=false; remove it (no sandboxes running) and rerun"
  [[ "$(docker network inspect -f '{{index .Options "com.docker.network.bridge.name"}}' "$NETWORK")" == "$BRIDGE" ]] \
    || die "network $NETWORK exists with another bridge name; remove it and rerun"
  [[ "$(docker network inspect -f '{{range .IPAM.Config}}{{.IPRange}}{{end}}' "$NETWORK")" == "$IP_RANGE" ]] \
    || die "network $NETWORK exists without ip-range $IP_RANGE (the control IP could be handed to a sandbox); remove it and rerun"
fi

# 2. Forwarded traffic leaving a sandbox (DOCKER-USER runs before Docker's own rules).
iptables -N "$FWD_CHAIN" 2>/dev/null || iptables -F "$FWD_CHAIN"
iptables -A "$FWD_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Control plane (fixed IP on this bridge) may open connections to sandboxes.
iptables -A "$FWD_CHAIN" -o "$BRIDGE" -s "$CONTROL_IP" -j ACCEPT
# Sandboxes may reach the control plane only on the allowed ports (LLM relay).
for port in ${CONTROL_PORTS//,/ }; do
  iptables -A "$FWD_CHAIN" -o "$BRIDGE" -d "$CONTROL_IP" -p tcp --dport "$port" -j ACCEPT
done
# Everything else between containers on this bridge (sandbox ↔ sandbox) is dropped.
iptables -A "$FWD_CHAIN" -o "$BRIDGE" -j DROP
for cidr in $BLOCKED_CIDRS; do
  iptables -A "$FWD_CHAIN" -d "$cidr" -j REJECT --reject-with icmp-net-prohibited
done
if [[ "$EGRESS" == none ]]; then
  iptables -A "$FWD_CHAIN" -j REJECT --reject-with icmp-net-prohibited
fi
iptables -A "$FWD_CHAIN" -j RETURN
ensure_jump DOCKER-USER "$FWD_CHAIN" -i "$BRIDGE"

# 3. Traffic from a sandbox to the host itself (bridge gateway, host services).
iptables -N "$IN_CHAIN" 2>/dev/null || iptables -F "$IN_CHAIN"
iptables -A "$IN_CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for port in ${HOST_PORTS//,/ }; do
  iptables -A "$IN_CHAIN" -p tcp --dport "$port" -j ACCEPT
done
iptables -A "$IN_CHAIN" -j REJECT --reject-with icmp-port-unreachable
ensure_jump INPUT "$IN_CHAIN" -i "$BRIDGE"

check
