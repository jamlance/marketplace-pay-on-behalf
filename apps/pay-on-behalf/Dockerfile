# Multi-stage build for the Pay-on-behalf embedded app.
# Build context is the repo root (Coolify base_directory = /).

# --------------------------------------------------------------- builder
FROM node:20-alpine AS builder
WORKDIR /work
RUN apk add --no-cache git python3 make g++
RUN npm install -g pnpm@9

COPY package.json pnpm-workspace.yaml ./
COPY packages/core ./packages/core
COPY apps/pay-on-behalf ./apps/pay-on-behalf

RUN pnpm install --no-frozen-lockfile

WORKDIR /work/apps/pay-on-behalf
RUN pnpm exec vite build

# --------------------------------------------------------------- runtime
FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache git

COPY --from=builder /work/package.json /work/pnpm-workspace.yaml ./
COPY --from=builder /work/node_modules ./node_modules
COPY --from=builder /work/packages ./packages
COPY --from=builder /work/apps/pay-on-behalf/package.json ./apps/pay-on-behalf/package.json
COPY --from=builder /work/apps/pay-on-behalf/node_modules ./apps/pay-on-behalf/node_modules
COPY --from=builder /work/apps/pay-on-behalf/dist ./apps/pay-on-behalf/dist

COPY apps/pay-on-behalf/server.js ./apps/pay-on-behalf/server.js

EXPOSE 3000
ENV PORT=3000 HOST=0.0.0.0
WORKDIR /app/apps/pay-on-behalf
CMD ["node", "server.js"]
