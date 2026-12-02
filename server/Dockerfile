# Build context is the repository root: the server imports modules from client/src.
# docker build -f server/Dockerfile .

FROM oven/bun:1.4-slim AS deps
WORKDIR /app/server
COPY server/package.json server/bun.lock ./
RUN bun install --frozen-lockfile --production && mkdir -p node_modules

FROM oven/bun:1.4-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/server/node_modules ./server/node_modules
COPY server/package.json ./server/
COPY server/src ./server/src
# only the shared core and storage modules; they use Node built-ins and no packages
COPY client/src/core ./client/src/core
COPY client/src/storage ./client/src/storage
# repository data lives in a volume mounted here; create it owned by the runtime user
RUN mkdir -p /data && chown bun:bun /data
USER bun
WORKDIR /app/server
EXPOSE 3000
CMD ["bun", "src/index.ts", "/data"]
