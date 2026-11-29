# The cloud backend, with the browser UI.
#
# Built from the repository root, which docker-compose.yml in this folder sets
# as the context: the UI imports shared/ (the email policy both clients
# enforce) and its install runs scripts/patch-tooling.cjs, neither of which
# lives under desktop/backend.
#
# For an API-only image (phone access, no browser UI), desktop/backend/Dockerfile
# still builds with desktop/backend as its context.

# ── Browser UI ──────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim AS web
WORKDIR /src
COPY scripts/ scripts/
COPY shared/ shared/
COPY desktop/frontend/package.json desktop/frontend/package-lock.json desktop/frontend/
RUN cd desktop/frontend && npm ci
COPY desktop/frontend/ desktop/frontend/
RUN cd desktop/frontend && npm run build

# ── Backend ─────────────────────────────────────────────────────────────────
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3001 \
    HERMES_DATA_DIR=/data \
    HERMES_FRONTEND_DIST=/app/frontend/dist

WORKDIR /app/backend

COPY desktop/backend/package.json desktop/backend/package-lock.json ./
RUN npm ci --omit=dev

COPY desktop/backend/ ./
COPY --from=web /src/desktop/frontend/dist /app/frontend/dist
RUN mkdir -p /data && chown -R node:node /app /data

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
