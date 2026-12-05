FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV CI=true ELECTRON_SKIP_BINARY_DOWNLOAD=1 ALTER_BRAIN_RUNTIME=/opt/alter/brain-runtime
RUN npm install --global pnpm@11.3.0
ARG ALTER_COMMIT
COPY . .
RUN pnpm --filter '@alter/gateway...' --filter '@alter/web...' --filter '@alter/node...' install --frozen-lockfile \
    && pnpm -C packages/web build \
    && node scripts/build-brain-runtime.mjs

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
ENV NODE_ENV=production ALTER_RUNTIME=container ALTER_DATA_DIR=/data ALTER_GATEWAY_DATA=/data/gateway \
    ALTER_DEPLOY_LOG=/data/deploy.log ALTER_BROWSER=node ALTER_AUTH=gateway ALTER_ROLE=admin \
    ALTER_BRAIN_RUNTIME=/opt/alter/brain-runtime ALTER_GATEWAY_HOST=0.0.0.0 ALTER_WEB_HOST=127.0.0.1 ALTER_NODE_HOME=/node
EXPOSE 4300
USER node
CMD ["node", "scripts/container-start.mjs"]
