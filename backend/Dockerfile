FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN apk upgrade --no-cache \
  && npm ci

FROM deps AS build
COPY . .
RUN apk add --no-cache chromium
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium-browser
RUN npm run build

FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS rotation-verifier
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN apk upgrade --no-cache \
  && npm ci --omit=dev \
  && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/scripts/rotation-verifier-core-run.js"]

FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS runner
ARG SERVICE_VERSION=1.0.0
ARG SOURCE_COMMIT=unknown
ARG BUILD_SHA=unknown
WORKDIR /app
ENV NODE_ENV=production
ENV SERVICE_VERSION=${SERVICE_VERSION}
ENV SOURCE_COMMIT=${SOURCE_COMMIT}
ENV BUILD_SHA=${BUILD_SHA}

# Identidade OCI. O backup coordenado NÃO procura a imagem do Core por tag: ele filtra
# docker image ls --filter label=org.opencontainers.image.revision=<commit>. Sem estas
# duas linhas a imagem não tem label nenhum (Labels: null), o filtro devolve ZERO
# candidatos, e dz23-coordinated-backup aborta com "Core API image resolution is
# ambiguous for the backup release" — o que derruba em cascata o receipt e o ensaio de
# restore. Lacuna conhecida de imagens que não carregam o binário de restore.
LABEL org.opencontainers.image.revision=${SOURCE_COMMIT}
LABEL org.opencontainers.image.version=${BUILD_SHA}
COPY package.json package-lock.json* ./
RUN apk upgrade --no-cache \
  && apk add --no-cache postgresql-client \
  && npm ci --omit=dev --omit=optional \
  && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/dist ./dist
COPY --from=build /app/.env.production.example ./
COPY --from=build /app/docs ./docs
COPY --from=build /app/api/src/database/migration/scripts ./api/src/database/migration/scripts
# F2-A5/FIX15: tabelas fiscais oficiais (NCM, CEST, NBS, cClassTrib) para a carga dentro do contêiner:
# node dist/scripts/importar-tabelas-fiscais.js (lê /app/data/tabelas-fiscais; DATABASE_MIGRATION_URL).
COPY --from=build /app/data/tabelas-fiscais ./data/tabelas-fiscais
# Regras de imposto e os originais oficiais que a carga confere. O CMD carrega as regras antes de subir o programa: se a carga falha,
# ele não sobe e a versão anterior continua no ar (docs/operacao/roteiro-regras-fiscais.md).
COPY --from=build /app/data/regras-fiscais ./data/regras-fiscais
COPY --from=build /app/data/originais ./data/originais
COPY --from=build /app/api/src/plugins/internal-routes.ts ./api/src/plugins/internal-routes.ts
COPY --from=build /app/api/src/routes/system.ts ./api/src/routes/system.ts
EXPOSE 3333
USER node
# Liveness only, deliberately: /api/health answers without touching a dependency.
# Pointing this at /api/ready would mark the container unhealthy whenever
# Postgres, Redis or storage blink — and restarting the API does not fix a
# database, it just adds a restart storm on a single replica. The real gap is
# that nothing watches /api/ready from outside; that belongs in monitoring, not
# in the container's own liveness probe. scripts.test.ts enforces this choice.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3333/api/health').then((response)=>{if(!response.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["sh", "-c", "node dist/api/src/database/migration/runner.js && DATABASE_URL=$DATABASE_MIGRATION_URL node dist/scripts/billing-plans-seed.js && node dist/scripts/importar-regras-fiscais.js && unset DATABASE_MIGRATION_URL && exec node dist/api/src/main.js"]
