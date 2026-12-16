# syntax=docker/dockerfile:1
FROM node:24.20.0-trixie-slim@sha256:50c3b2f6988dfc307b86e5301d69611af31f4789bdf232863b07d3b02fe55ae0 AS base
WORKDIR /app
# Git checkouts can use umask 077. Make only the image source readable by
# the configured non-root UID. Runtime data and secrets are separate mounts.
COPY --chmod=u=rwX,go=rX package*.json ./
COPY --chmod=u=rwX,go=rX packages/baileys/package.json packages/baileys/
ENV NODE_ENV=production
ENTRYPOINT ["node"]

FROM base AS dependencies
RUN npm ci --workspaces=false --omit=dev --ignore-scripts --no-audit --no-fund

FROM dependencies AS common
COPY --chmod=u=rwX,go=rX src/shared src/shared
COPY --chmod=u=rwX,go=rX src/runtime/common.ts src/runtime/health.ts src/runtime/
USER node

FROM common AS gate
COPY --chmod=u=rwX,go=rX src/gate src/gate
COPY --chmod=u=rwX,go=rX src/runtime/gate.ts src/runtime/
CMD ["src/runtime/gate.ts"]

FROM dependencies AS media
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

FROM media AS core
COPY --chmod=u=rwX,go=rX src/shared src/shared
COPY --chmod=u=rwX,go=rX src/core src/core
COPY --chmod=u=rwX,go=rX src/runtime/common.ts src/runtime/health.ts src/runtime/adapter.ts src/runtime/core.ts src/runtime/
USER node
CMD ["src/runtime/core.ts"]

FROM common AS tools
COPY --chmod=u=rwX,go=rX src/core/backfill.ts src/core/
COPY --chmod=u=rwX,go=rX src/runtime/adapter.ts src/runtime/import.ts src/runtime/import-cli.ts src/runtime/replay.ts src/runtime/
CMD ["src/runtime/replay.ts"]

# Layer an inbound-only filter on top of Docker's default seccomp profile.
# Generate the native filter at build time. No compiler or Python in the viewer.
FROM base AS viewer-filter
RUN apt-get update && apt-get install -y --no-install-recommends python3-seccomp
RUN python3 - <<'PYFILTER'
import errno
import seccomp
policy = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
for syscall in ('connect', 'sendto', 'sendmsg', 'sendmmsg', 'io_uring_setup'):
    policy.add_rule(seccomp.ERRNO(errno.EPERM), syscall)
with open('/inbound-only.bpf', 'wb') as output:
    policy.export_bpf(output)
PYFILTER

FROM media AS playground
COPY --chmod=u=rwX,go=rX src/shared src/shared
COPY --chmod=u=rwX,go=rX src/core/memory src/core/memory
COPY --chmod=u=rwX,go=rX src/core/media src/core/media
COPY --chmod=u=rwX,go=rX src/core/answer.ts src/core/evidence.ts src/core/
COPY --chmod=u=rwX,go=rX src/playground src/playground
COPY --chmod=u=rwX,go=rX src/runtime/common.ts src/runtime/bridge.ts src/runtime/playground.ts src/runtime/
USER node
CMD ["src/runtime/playground.ts"]

FROM playground AS playground-demo
COPY --from=viewer-filter /inbound-only.bpf /
ENTRYPOINT ["setpriv", "--no-new-privs", "--seccomp-filter", "/inbound-only.bpf", "node"]
CMD ["src/runtime/playground.ts"]

FROM base AS viewer
COPY --from=viewer-filter /inbound-only.bpf /
ENTRYPOINT ["setpriv", "--no-new-privs", "--seccomp-filter", "/inbound-only.bpf", "node"]
COPY --chmod=u=rwX,go=rX src/viewer src/viewer
COPY --chmod=u=rwX,go=rX src/runtime/bridge.ts src/runtime/viewer.ts src/runtime/
USER node
CMD ["src/runtime/viewer.ts"]

FROM base AS baileys
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chmod=u=rwX,go=rX packages/baileys/src packages/baileys/src
COPY --chmod=u=rwX,go=rX src/shared src/shared
COPY --chmod=u=rwX,go=rX src/transport src/transport
COPY --chmod=u=rwX,go=rX src/runtime/common.ts src/runtime/health.ts src/runtime/adapter.ts src/runtime/baileys.ts src/runtime/
USER node
CMD ["src/runtime/baileys.ts"]
