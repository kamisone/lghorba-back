# syntax=docker/dockerfile:1.7
#
# Production image of the back. Built by .github/workflows/deploy-preprod.yml and
# run by deploy/docker-compose.yml. No secret is baked in: every setting comes from
# the server's .env at run time.

ARG NODE_IMAGE=node:20-bookworm-slim

# ── Build: full install, compile, then drop dev dependencies ─────────────────
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY . .
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="vitecamion-back" \
      com.vitecamion.app="back"
ENV NODE_ENV=production \
    TZ=UTC \
    BACK_PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
# Chromium for the calendar scripts (npm run calendar:probe / calendar:block).
RUN npx --no playwright install-deps chromium && rm -rf /var/lib/apt/lists/*
USER node
RUN npx --no playwright install --only-shell chromium
COPY --from=build --chown=node:node /app/tsconfig.json ./tsconfig.json
COPY --from=build --chown=node:node /app/scripts ./scripts
COPY --from=build --chown=node:node /app/dist ./dist
EXPOSE 3000

# /health answers 200 with {"status": "ok" | "degraded" | "down"}; only "down"
# (database or Redis unreachable) marks the container unhealthy. The start period
# covers the migrations, which run at boot.
HEALTHCHECK --interval=15s --timeout=5s --start-period=180s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.BACK_PORT||3000)+'/health').then(r=>r.json()).then(j=>process.exit(j.status==='down'?1:0)).catch(()=>process.exit(1))"

CMD ["node", "dist/main"]
