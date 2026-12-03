# OpenCode runtime image for the InnoScale bridge.
# A thin wrapper around one pinned upstream release:
#   - runs as the app uid so files match under the shared workspace mount
#   - gives that user a writable HOME for SQLite and config
# Override OPENCODE_IMAGE to use a mirror or a different pin.
ARG OPENCODE_IMAGE=ghcr.io/anomalyco/opencode:2.1.4
FROM ${OPENCODE_IMAGE}

# Same uid/gid as the app image (see the root Dockerfile). Numeric on purpose:
# the upstream image has no user name that matches the app's.
ARG APP_UID=1000
ARG APP_GID=1000

ENV HOME=/var/lib/opencode

RUN mkdir -p /var/lib/opencode \
    && chown -R "${APP_UID}:${APP_GID}" /var/lib/opencode

USER ${APP_UID}:${APP_GID}
