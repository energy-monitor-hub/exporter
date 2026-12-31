# syntax=docker/dockerfile:1

# Base image pinned by tag AND digest. Update both by hand, to a tag older than 7 days.
ARG NODE_IMAGE=node:22.23.5-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
# Node 22 ships npm 10, which ignores `min-release-age` (.npmrc). Pin npm 12.
# npm-pin: npm
ARG NPM_VERSION=12.2.3

FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NODE_ENV=production
# Local write queue (SQLite). Mount a volume here so queued rows survive container restarts.
ENV BUFFER_PATH=/data/buffer.sqlite
# Exporter login (OAuth tokens, secret) lives on the same volume.
ENV OAUTH_TOKEN_PATH=/data/oauth.json
# EcoFlow credentials from the status page's setup form, encrypted (key held by Supabase)
ENV CREDENTIALS_PATH=/data/credentials.json
# Signed decoder packs: last good index and packs (docs/DECODER_PACKS.md)
ENV DECODER_CACHE_DIR=/data/decoders
# The dashboard's last exporter.json (which Supabase project to write to), for restarts offline
ENV DASHBOARD_CACHE_PATH=/data/dashboard.json
# node:sqlite is still flagged experimental in Node 22; the warning is noise.
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
# Listen on all interfaces inside the container; compose publishes the ports on the host's
# 127.0.0.1 only. Published ports arrive from the bridge gateway, not from loopback, so the
# setup endpoints rely on the loopback Host check alone (UI_PEER_CHECK=off). Publish the
# ports on 127.0.0.1, never on all interfaces.
ENV LISTEN_HOST=0.0.0.0
ENV UI_PEER_CHECK=off

# --- dev: all deps, tsx watch; source is synced in by `docker compose watch`
FROM base AS dev
ENV NODE_ENV=development
RUN mkdir -p /data && chown node:node /data
ARG NPM_VERSION
RUN npm install -g npm@${NPM_VERSION} && npm cache clean --force
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
EXPOSE 9101
CMD ["npx", "tsx", "watch", "--clear-screen=false", "src/index.ts"]

# --- build: compile TypeScript, then keep the runtime deps only. Runs on the builder's own
# architecture: the result is plain JS, the same for every platform, and Node under QEMU
# crashes and hangs at random.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /app
ARG NPM_VERSION
RUN npm install -g npm@${NPM_VERSION} && npm cache clean --force
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm ci --omit=dev
# A native addon would be built for the wrong architecture.
RUN test -z "$(find node_modules -name '*.node')"
RUN mkdir /data

# --- prod: runtime deps + compiled JS only. No RUN here: it would need emulation.
FROM base AS prod
COPY --from=build --chown=node:node /data /data
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 9101
CMD ["node", "dist/index.js"]
