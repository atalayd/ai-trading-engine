FROM node:24-slim
WORKDIR /app
RUN npm install --global pnpm@10.33.2

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY artifacts/api-server/package.json artifacts/api-server/
RUN pnpm install --frozen-lockfile

COPY artifacts/api-server/src/ artifacts/api-server/src/
COPY artifacts/api-server/public/ artifacts/api-server/public/
COPY data/sample/ data/sample/
RUN pnpm build

# The dashboard listens only on loopback. Use host networking on Linux.
WORKDIR /app/artifacts/api-server
CMD ["node", "dist/cockpit.mjs"]
