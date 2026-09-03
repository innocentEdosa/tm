FROM node:20-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

# ── Build ───────────────────────────────────────────────────────────
FROM base AS builder
WORKDIR /app

# Copy only the manifests needed to resolve the dependency graph first — see apps/web/Dockerfile's
# identical comment for why (`COPY . .` before install previously busted the install cache on every
# single source edit anywhere in the repo, not just on a dependency change).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY packages/ui/package.json ./packages/ui/package.json
COPY packages/form-builder/package.json ./packages/form-builder/package.json
COPY packages/types/package.json ./packages/types/package.json
COPY packages/tsconfig/package.json ./packages/tsconfig/package.json
COPY packages/eslint-config/package.json ./packages/eslint-config/package.json
RUN --mount=type=cache,id=s/b7d62d37-3298-43b2-a345-3b953ed05994-pnpm,target=/pnpm/store pnpm install --frozen-lockfile

COPY . .
RUN pnpm --filter=api build

# ── Bundle only prod deps via pnpm deploy ───────────────────────────
FROM base AS deployer
WORKDIR /app
COPY --from=builder /app .
RUN pnpm --filter=api deploy --prod /deploy

# ── Slim production image ───────────────────────────────────────────
FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deployer /deploy .
COPY --from=builder /app/apps/api/dist ./dist

EXPOSE 3001
CMD ["node", "dist/index.js"]
