FROM node:20-slim AS builder

WORKDIR /app
RUN npm i -g pnpm

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY artifacts/api-server/package.json artifacts/api-server/

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .

# Build only the api-server engine
RUN cd artifacts/api-server && node ./build.mjs

# --- Production stage ---
FROM node:20-slim

WORKDIR /app

# Copy workspace files needed for pnpm catalog resolution
COPY --from=builder /app/pnpm-lock.yaml /app/pnpm-workspace.yaml /app/package.json ./

# Copy api-server package and built output
COPY --from=builder /app/artifacts/api-server/package.json artifacts/api-server/
COPY --from=builder /app/artifacts/api-server/dist artifacts/api-server/dist/

# Install only production dependencies for api-server within the workspace context
RUN npm i -g pnpm && \
    pnpm install --prod --ignore-scripts --filter @workspace/api-server && \
    pnpm store prune

WORKDIR /app/artifacts/api-server

EXPOSE 8787
ENV PORT=8787
ENV NODE_ENV=production

CMD ["node", "dist/cockpit.mjs"]