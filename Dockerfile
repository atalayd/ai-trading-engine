FROM node:24-slim
WORKDIR /app
RUN npm install --global pnpm@10.33.2

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/api-server/package.json apps/api-server/
RUN pnpm install --frozen-lockfile

COPY apps/api-server/src/ apps/api-server/src/
COPY apps/api-server/public/ apps/api-server/public/
COPY data/sample/ data/sample/
RUN pnpm build

# The dashboard listens only on loopback. Use host networking on Linux.
WORKDIR /app/apps/api-server
CMD ["node", "dist/cockpit.mjs"]
