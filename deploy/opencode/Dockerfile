# OpenCode runtime image for the InnoScale bridge.
# A thin wrapper around one pinned upstream release:
#   - runs as the app uid so files match under the shared workspace mount
#   - gives that user a writable HOME for SQLite and config
# Override OPENCODE_IMAGE to use a mirror or a different pin.
ARG OPENCODE_IMAGE=ghcr.io/anomalyco/opencode:2.1.4
FROM ${OPENCODE_IMAGE} AS opencode

# Same uid/gid as apps/api (shared /research mount). Numeric on purpose:
# the upstream image has no user name that matches the app's.
ARG APP_UID=999
ARG APP_GID=999

ENV HOME=/var/lib/opencode

RUN mkdir -p /var/lib/opencode /etc/opencode \
    && chown -R "${APP_UID}:${APP_GID}" /var/lib/opencode

COPY deploy/opencode/opencode.json /etc/opencode/opencode.json
ENV OPENCODE_CONFIG=/etc/opencode/opencode.json

USER ${APP_UID}:${APP_GID}

FROM python:3.14-slim AS scientific-plot-config
WORKDIR /config
COPY deploy/opencode/opencode.json deploy/opencode/scientific-plot.json deploy/opencode/with-scientific-plot.py ./
RUN python with-scientific-plot.py

FROM opencode AS scientific-plot
COPY --from=scientific-plot-config /config/opencode.scientific-plot.json /etc/opencode/opencode.scientific-plot.json
ENV OPENCODE_CONFIG=/etc/opencode/opencode.scientific-plot.json

FROM opencode AS runtime
