# The static build is platform-independent. Keep Chromium on the native build
# platform; running it through QEMU in an ARM64 build aborts before prerender.
FROM --platform=$BUILDPLATFORM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM --platform=$BUILDPLATFORM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS builder
WORKDIR /app

# Chromium apenas nesta etapa. O build pré-renderiza as páginas públicas num
# navegador de verdade, porque sem isso o HTML servido tem 28 caracteres e todo
# rastreador que não executa JavaScript vê uma página em branco.
#
# O Playwright não baixa binário no Alpine, então usamos o Chromium do sistema.
# A imagem final é nginx e copia só o `dist`: nada disto é publicado.
RUN apk upgrade --no-cache \
  && apk add --no-cache chromium nss freetype harfbuzz ttf-freefont
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium-browser

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# A API do ambiente: o padrão é a de produção. O compose local passa
# https://api.dz23.localhost. O JS (VITE_API_URL) e a CSP do nginx saem do MESMO
# valor, validado antes do build: se for inválido, o build para aqui.
ARG VITE_API_URL=https://api.dz23.com.br
ENV VITE_API_URL=$VITE_API_URL
# Host do Admin Master (isAdminMasterHost). No PC o compose passa adm.dz23.localhost.
ARG VITE_ADMIN_HOST=adm.dz23.com.br
ENV VITE_ADMIN_HOST=$VITE_ADMIN_HOST
RUN node scripts/nginx-api-origin.mjs nginx.conf /app/nginx.generated.conf
# O guarda de escopo (test:product-scope) lê backend/, que não entra nesta imagem
# (.dockerignore): ele roda no `npm run build` local e no CI; aqui roda o mesmo build sem ele.
RUN npm run build:imagem

FROM nginxinc/nginx-unprivileged:1.31.7-alpine3.24@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runner
USER root
RUN apk upgrade --no-cache
USER 101
COPY --from=builder /app/nginx.generated.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:8080/ || exit 1
CMD ["nginx", "-g", "daemon off;"]
