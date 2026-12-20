# syntax=docker/dockerfile:1.4

FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS base
WORKDIR /app

# ----------------------------
FROM base AS builder
COPY package.json ./
COPY bun.lock* ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build
# The server compiled to machine code, with its packages and the client files
# inside, so the image needs no node_modules. The Bun runtime is left out: the
# Bun below runs this file, and it has to be the same version and platform as
# the one that compiles it. Nothing in the server needs eval, and without it
# zod takes its compiled path instead of generating code at run time.
RUN bun run build:server
RUN mkdir -p dist/scripts && \
  for script in scripts/*.ts; do \
  if [ "$(basename "$script")" = "runtime-server.ts" ]; then continue; fi; \
  bun build "$script" --target=bun --outfile=dist/scripts/$(basename "${script%.ts}.js"); \
  done

# ----------------------------
# The runtime is Wolfi, a minimal glibc distribution that follows upstream
# releases closely, so git and the libraries it loads carry current fixes.
# Debian's git also pulls in perl and expat, which kept unfixed CVEs in the
# image.
FROM cgr.dev/chainguard/wolfi-base:latest@sha256:08fde33c72c0d405d41a7176291e445d12572ce9adc8fe494aa0be6e92f826a5 AS runner
WORKDIR /app
# git: pre-sync backups and push destinations. wget: the healthcheck, here and
# in the compose files. sqlite: the sqlite3 tool the backup docs use. Gitea and
# Forgejo fetch LFS objects themselves, so the image needs no git-lfs.
# Keep the shell (busybox): the entrypoint and the healthcheck are shell
# scripts, and git runs the push engine's credential helper through /bin/sh.
# The base pins its own packages to exact versions in /etc/apk/world, and
# `apk upgrade` skips pinned packages, so the pins go first. Without that, glibc
# and OpenSSL only get their fixes when the digest above changes.
RUN sed -i 's/=.*//' /etc/apk/world && apk upgrade --no-cache && apk add --no-cache git wget sqlite tzdata ca-certificates-bundle
# Bun from the pinned base image. It only runs a server.aot that the same
# version compiled.
COPY --from=base /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx \
  && mkdir -p /usr/local/bun-node-fallback-bin \
  && ln -s /usr/local/bin/bun /usr/local/bun-node-fallback-bin/node
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bun-node-fallback-bin
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
ENV BUN_INSTALL_BIN=/usr/local/bin
# The app runs as an unprivileged user and never calls a setuid helper.
RUN find / -xdev -type f -perm /6000 -exec chmod a-s '{}' +
COPY --from=builder /app/dist/server.aot ./dist/server.aot
COPY --from=builder /app/dist/scripts ./dist/scripts
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/docker-entrypoint.sh ./docker-entrypoint.sh
COPY --from=builder /app/drizzle ./drizzle

# `bun run` commands must use the compiled server and the bundled scripts:
# sources are not shipped.
RUN sed -i -E -e 's#bun scripts/runtime-server\.ts#bun --aot-program-file ./dist/server.aot#g' \
  -e 's#bun scripts/([a-z-]+)\.ts#bun dist/scripts/\1.js#g' package.json

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4321
ENV DATABASE_URL=file:data/gitea-mirror.db
ENV BASE_URL=/

# Directories and the app user, uid and gid 1001 as before, so existing data
# folders keep working.
RUN mkdir -p /app/certs /app/data /home/gitea-mirror && \
  chmod +x ./docker-entrypoint.sh && \
  echo "nodejs:x:1001:" >> /etc/group && \
  echo "gitea-mirror:x:1001:1001:gitea-mirror:/home/gitea-mirror:/bin/sh" >> /etc/passwd && \
  chown -R 1001:1001 /app/data /app/certs /home/gitea-mirror

USER gitea-mirror

VOLUME /app/data
EXPOSE 4321

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD sh -c 'BASE="${BASE_URL:-/}"; if [ "$BASE" = "/" ]; then BASE=""; else BASE="${BASE%/}"; fi; wget --no-verbose --tries=1 --spider "http://localhost:${PORT:-4321}${BASE}/api/health" || exit 1'

ENTRYPOINT ["./docker-entrypoint.sh"]
