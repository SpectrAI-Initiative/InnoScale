# OpenCode runtime image for the InnoScale bridge.
# A thin wrapper around one pinned upstream release:
#   - runs as the app uid so files match under the shared workspace mount
#   - gives that user a writable HOME for SQLite and config
# Override OPENCODE_IMAGE to use a mirror or a different pin.
ARG OPENCODE_IMAGE=ghcr.io/anomalyco/opencode:2.4.3
FROM ${OPENCODE_IMAGE}

# Same uid/gid as apps/api (shared /research mount). Numeric on purpose:
# the upstream image has no user name that matches the app's.
ARG APP_UID=999
ARG APP_GID=999

ENV HOME=/var/lib/opencode

RUN mkdir -p /var/lib/opencode /etc/opencode \
    && chown -R "${APP_UID}:${APP_GID}" /var/lib/opencode

COPY deploy/opencode/opencode.json /etc/opencode/opencode.json
# COPY keeps the checkout's mode; under umask 077 that is 0600 owned by the
# builder, which the runtime user cannot read, and OpenCode 2.4.3 then ignores
# the file without an error (only the built-in provider is left).
RUN chmod 0644 /etc/opencode/opencode.json
ENV OPENCODE_CONFIG=/etc/opencode/opencode.json

USER ${APP_UID}:${APP_GID}
