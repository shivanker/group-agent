# syntax=docker/dockerfile:1
FROM node:24.20.0-trixie-slim@sha256:50c3b2f6988dfc307b86e5301d69611af31f4789bdf232863b07d3b02fe55ae0 AS base
WORKDIR /app
COPY package*.json ./
COPY packages/whatsapp/package.json packages/whatsapp/
ENV NODE_ENV=production
ENTRYPOINT ["node"]

FROM base AS dependencies
RUN npm ci --workspaces=false --omit=dev --ignore-scripts --no-audit --no-fund

FROM dependencies AS common
COPY src/shared src/shared
COPY src/runtime/common.ts src/runtime/health.ts src/runtime/
USER node

FROM common AS gate
COPY src/gate src/gate
COPY src/runtime/gate.ts src/runtime/
CMD ["src/runtime/gate.ts"]

FROM dependencies AS media
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

FROM media AS core
COPY src/shared src/shared
COPY src/core src/core
COPY src/runtime/common.ts src/runtime/health.ts src/runtime/adapter.ts src/runtime/core.ts src/runtime/
USER node
CMD ["src/runtime/core.ts"]

FROM common AS tools
COPY src/core/backfill.ts src/core/
COPY src/runtime/adapter.ts src/runtime/import.ts src/runtime/import-cli.ts src/runtime/replay.ts src/runtime/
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

FROM base AS viewer
COPY --from=viewer-filter /inbound-only.bpf /
ENTRYPOINT ["setpriv", "--no-new-privs", "--seccomp-filter", "/inbound-only.bpf", "node"]
COPY src/viewer src/viewer
COPY src/runtime/viewer.ts src/runtime/
USER node
CMD ["src/runtime/viewer.ts"]

FROM base AS whatsapp
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY packages/whatsapp/src packages/whatsapp/src
COPY src/shared src/shared
COPY src/runtime/common.ts src/runtime/health.ts src/runtime/adapter.ts src/runtime/whatsapp.ts src/runtime/
USER node
CMD ["src/runtime/whatsapp.ts"]
