FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV CI=true ELECTRON_SKIP_BINARY_DOWNLOAD=1 ALTER_BRAIN_RUNTIME=/opt/alter/brain-runtime
RUN npm install --global pnpm@11.3.0
# Download packages from the lockfile alone so this layer stays cached until dependencies change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
ARG ALTER_COMMIT
ARG ALTER_BUILD_FROM
ARG ALTER_BUILD_SUBJECTS
COPY . .
RUN pnpm --filter alter --filter '@alter/hub...' --filter '@alter/brain...' --filter '@alter/plugin-*...' --filter '@alter/web...' --filter '@alter/node...' install --frozen-lockfile --offline \
    && pnpm -C apps/web build \
    && node scripts/build-brain-runtime.mjs \
    # The runtime needs only production dependencies of the hub, Brain and node; the web app is already built.
    && rm -rf node_modules apps/*/node_modules packages/*/node_modules plugins/*/node_modules evals/node_modules \
    && pnpm --filter alter --filter '@alter/hub...' --filter '@alter/brain...' --filter '@alter/plugin-*...' --filter '@alter/node...' install --frozen-lockfile --prod --offline \
    && rm -rf apps/desktop evals apps/*/test packages/*/test plugins/*/test

FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @earendil-works/pi-coding-agent@1.8.0 \
    && npm cache clean --force \
    && install -d -o node -g node -m 0700 /data /node /work
WORKDIR /app
COPY --from=build /app /app
COPY --from=build /opt/alter/brain-runtime /opt/alter/brain-runtime
ARG ALTER_COMMIT
ARG ALTER_BUILD_FROM
ARG ALTER_BUILD_SUBJECTS
ENV ALTER_COMMIT=${ALTER_COMMIT} ALTER_BUILD_FROM=${ALTER_BUILD_FROM} ALTER_BUILD_SUBJECTS=${ALTER_BUILD_SUBJECTS}
ENV NODE_ENV=production ALTER_RUNTIME=container ALTER_DATA_DIR=/data ALTER_GATEWAY_DATA=/data/gateway \
    ALTER_DEPLOY_LOG=/data/deploy.log ALTER_BROWSER=node ALTER_AUTH=gateway \
    ALTER_BRAIN_RUNTIME=/opt/alter/brain-runtime ALTER_GATEWAY_HOST=0.0.0.0 ALTER_WEB_HOST=127.0.0.1 ALTER_NODE_HOME=/node
EXPOSE 4300
USER node
CMD ["node", "scripts/container-start.mjs"]
