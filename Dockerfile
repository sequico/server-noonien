# syntax=docker/dockerfile:1
#
# Container build of the stdio MCP server, used by Glama to build, start and
# introspect the server, and available to anyone who runs the project in a
# container. The distribution channel stays npm; this image only runs the server.
#
# The transport is stdio, so no port is exposed. State lives in the `dir` setting
# of config.json (`~/.noonien` by default; a legacy `NOONIEN_DIR` first-start
# migration input is honoured until the v2 file exists), and backends are
# configured through those settings.

# Build stage: compile the TypeScript sources with the full toolchain.
# The build needs `typescript`, a devDependency: `--include=dev` keeps it even when
# the surrounding environment sets NODE_ENV=production, where a plain `npm ci` would
# strip the compiler and `npm run build` fails with `tsc: not found`.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY tsconfig.json tsconfig.build.json ./
COPY packages/client/package.json packages/client/tsconfig.json ./packages/client/
COPY packages/client/src ./packages/client/src
COPY src ./src
RUN npm run build

# Runtime stage: `dist/` plus the production dependencies only.
FROM node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
# The licence and the notice travel with every distribution, the image included.
COPY LICENSE NOTICE ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# The `node` user shipped with the image owns the state directory (`dir`,
# `~/.noonien` by default), so nothing needs to write as root inside the container.
USER node
ENTRYPOINT ["node", "dist/index.js"]
