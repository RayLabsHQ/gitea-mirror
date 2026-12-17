# syntax=docker/dockerfile:1.4

FROM oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa AS base
WORKDIR /app
RUN apt-get update && apt-get -y upgrade && apt-get install -y --no-install-recommends \
  python3 make g++ gcc wget sqlite3 openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# ----------------------------
FROM base AS builder
COPY package.json ./
COPY bun.lock* ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build
RUN mkdir -p dist/scripts && \
  for script in scripts/*.ts; do \
  if [ "$(basename "$script")" = "runtime-server.ts" ]; then continue; fi; \
  bun build "$script" --target=bun --outfile=dist/scripts/$(basename "${script%.ts}.js"); \
  done

# ----------------------------
FROM base AS pruner
COPY package.json ./
COPY bun.lock* ./
RUN bun install --production --omit=peer --frozen-lockfile
# astro brings its build toolchain along as dependencies: vite with rolldown,
# esbuild and lightningcss, the React plugin's babel, tailwind, svgo with the
# CSS selector packages only it uses, and the .astro compiler. The server never
# imports them, so they go, together with type definitions and the musl builds
# of native packages (the runtime below is glibc). This runs here, before the
# runner copies node_modules: deleting them in a later layer would leave them
# in the image.
RUN rm -rf node_modules/vite node_modules/rollup node_modules/@rollup \
  node_modules/rolldown node_modules/@rolldown \
  node_modules/esbuild node_modules/@esbuild \
  node_modules/lightningcss node_modules/lightningcss-* \
  node_modules/@babel node_modules/caniuse-lite \
  node_modules/tailwindcss node_modules/@tailwindcss \
  node_modules/svgo node_modules/css-select node_modules/css-what \
  node_modules/@astrojs/compiler-binding node_modules/@astrojs/compiler-binding-* \
  node_modules/@astrojs/compiler-rs \
  node_modules/@types \
  node_modules/*-musl node_modules/@*/*-musl node_modules/@img/*linuxmusl*

# ----------------------------
# The runtime is Wolfi, a minimal glibc distribution that follows upstream
# releases closely, so git and the libraries it loads carry current fixes.
# Debian's git also pulls in perl and expat, which kept unfixed CVEs in the
# image.
FROM cgr.dev/chainguard/wolfi-base:latest@sha256:cc7d4006ee760d035bbfb8475cabbed324d2ee400bfce8972742a318608d31fd AS runner
WORKDIR /app
# git: pre-sync backups and push destinations. wget: the healthcheck, here and
# in the compose files. sqlite: the sqlite3 tool the backup docs use. Gitea and
# Forgejo fetch LFS objects themselves, so the image needs no git-lfs.
# Keep the shell (busybox): the entrypoint and the healthcheck are shell
# scripts, and git runs the push engine's credential helper through /bin/sh.
RUN apk upgrade --no-cache && apk add --no-cache git wget sqlite tzdata ca-certificates-bundle
# Bun from the pinned base image, so the runtime matches the build stages.
COPY --from=base /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx \
  && mkdir -p /usr/local/bun-node-fallback-bin \
  && ln -s /usr/local/bin/bun /usr/local/bun-node-fallback-bin/node
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bun-node-fallback-bin
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
ENV BUN_INSTALL_BIN=/usr/local/bin
# The app runs as an unprivileged user and never calls a setuid helper.
RUN find / -xdev -type f -perm /6000 -exec chmod a-s '{}' +
COPY --from=pruner /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/docker-entrypoint.sh ./docker-entrypoint.sh
COPY --from=builder /app/scripts/runtime-server.ts ./scripts/runtime-server.ts
# The log filter that runtime-server.ts loads before the app (LOG_LEVEL).
COPY --from=builder /app/src/lib/log-level.ts /app/src/lib/log-level-install.ts ./src/lib/
COPY --from=builder /app/drizzle ./drizzle

# Database commands must use the bundled script: sources are not shipped.
RUN sed -i 's#bun scripts/manage-db.ts#bun dist/scripts/manage-db.js#g' package.json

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
  CMD sh -c 'BASE="${BASE_URL:-/}"; if [ "$BASE" = "/" ]; then BASE=""; else BASE="${BASE%/}"; fi; wget --no-verbose --tries=1 --spider "http://localhost:4321${BASE}/api/health" || exit 1'

ENTRYPOINT ["./docker-entrypoint.sh"]
