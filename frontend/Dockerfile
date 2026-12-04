# syntax=docker/dockerfile:1
FROM oven/bun:1.1.38 AS bun

FROM node:22-slim AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile
COPY . .
ARG API_URL=http://api:3000
ENV API_URL=$API_URL
RUN bun run build

FROM node:22-alpine
WORKDIR /app
ARG API_URL=http://api:3000
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 API_URL=$API_URL
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
EXPOSE 3000
CMD ["node", "server.js"]
