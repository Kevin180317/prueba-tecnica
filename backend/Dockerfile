# syntax=docker/dockerfile:1
# bun para instalar, node para correr
FROM oven/bun:1.1.38 AS bun

FROM node:22-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile
COPY prisma ./prisma
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build bun x prisma generate
COPY tsconfig.json ./
COPY src ./src
RUN bun run build

# docker compose --profile test run --rm test
FROM build AS test
COPY vitest.config.ts ./
COPY test ./test
CMD ["bun", "run", "test"]

FROM node:22-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile --production
COPY prisma ./prisma
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build bun x prisma generate
COPY --from=build /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/server.js"]
