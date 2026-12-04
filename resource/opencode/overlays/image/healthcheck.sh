#!/bin/sh
# Docker HEALTHCHECK: the server is up when /api/info answers.
#
# Docker runs this with the container's configured environment, not the entrypoint's, so the password
# is resolved here again from its variable or its file. It reaches curl on standard input rather than
# its command line, where every process of this user could read it.
#
# Without a password the server made one up that nobody knows, and /api/info answers 401 to this check
# as to anything else that has no ticket: that is the server up and asking, which is all this check can
# see then. The Broker learns that the runtime is ready by asking /api/info with a ticket itself.
set -eu
url="http://127.0.0.1:${PORT:-4096}/api/info"
if [ -n "${OPENCODE_SERVER_PASSWORD:-}" ]; then
  password="$OPENCODE_SERVER_PASSWORD"
elif [ -n "${OPENCODE_SERVER_PASSWORD_FILE:-}" ]; then
  password="$(cat "$OPENCODE_SERVER_PASSWORD_FILE")"
  # The CR at the end of a line of a file written on Windows is not part of the password, and the
  # entrypoint drops it; kept here, this check answered 401 to a server that was up, and Docker took
  # the container for unhealthy (found in the fourteenth round).
  cr="$(printf '\r')"
  password="${password%"${password##*[!$cr]}"}"
else
  code="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 "$url" || true)"
  case "$code" in
    2?? | 3?? | 4??) exit 0 ;;
  esac
  echo "innoscale-opencode-healthcheck: /api/info answered '${code:-nothing}'" >&2
  exit 1
fi
escaped="$(printf '%s' "$password" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
printf 'user = "opencode:%s"\n' "$escaped" \
  | curl --config - --fail --silent --show-error --max-time 5 "$url" >/dev/null
