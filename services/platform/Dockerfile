FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package*.json ./
COPY --chown=node:node migrations ./migrations
USER node
# The API defaults to container loopback. With bridge networking, use these docker run
# options to publish only on the host's loopback interface for a reverse proxy.
# API は既定でコンテナ内のループバックで待ち受けます。ブリッジネットワークでホストの
# リバースプロキシから接続するには、次のオプションでホストのループバックだけに公開します。
#   -e HOST=0.0.0.0 -p 127.0.0.1:18787:8787
EXPOSE 8787
CMD ["node", "dist/main.js"]
