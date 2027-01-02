# DZ23

ERP em nuvem para pequenas e grandes empresas: vendas, PDV, estoque, financeiro, bancos e cobrança, notas fiscais e
Reforma Tributária, com a assistente Sofia. O repositório tem o aplicativo web (React) e a API (Node.js).
A visão de produto está em [`docs/PRODUCT_NORTH_STAR.md`](docs/PRODUCT_NORTH_STAR.md) e os termos do negócio em
[`docs/GLOSSARIO.md`](docs/GLOSSARIO.md).

## Como rodar

Requisitos: Node.js 22 ou superior e um PostgreSQL para a API.

Aplicativo web (porta 8080):

```bash
npm install
cp .env.example .env.local      # ajuste VITE_API_URL para a API local
npm run dev
```

API (porta 3333 por padrão):

```bash
cd backend
npm install
cp .env.development.example .env   # preencha DATABASE_URL e os segredos de desenvolvimento
npm run build
npm run db:migration:run           # aplica as migrações
npm run db:seed                    # dados de desenvolvimento
npm run dev
```

Nenhuma chave secreta fica no código. As variáveis públicas do aplicativo usam o prefixo `VITE_`; a produção força
`VITE_API_MODE="api"`. Os exemplos de ambiente da API estão em `backend/.env.*.example`.

## Como testar

Aplicativo web (raiz):

```bash
npm run lint
npm run typecheck
npm test                    # Vitest
npm run test:scripts        # contratos dos scripts de build, backup e escopo
npm run build               # guarda de escopo, tipos, build, orçamento de bundle e pré-renderização
npm run e2e                 # Playwright (precisa de Chromium: npx playwright install chromium)
```

API (`backend/`):

```bash
npm run typecheck
npm run lint
npm run test:rapido         # tudo, exceto as suítes *.integration.test.ts
npm test                    # inclui as suítes de integração (exigem PostgreSQL de teste)
```

## Estrutura

| Pasta | Conteúdo |
| --- | --- |
| `src/` | Aplicativo web: páginas, componentes, serviços, estado e PWA |
| `public/` | Arquivos estáticos, ícones e manifesto |
| `e2e/` | Testes Playwright |
| `scripts/` | Verificações de build, contratos de operação e testes `*.test.mjs` |
| `packages/api-client/` | Cliente tipado da API |
| `backend/api/` | API Fastify: rotas, domínios, migrações SQL e agendadores |
| `backend/shared/` | Regras de negócio compartilhadas entre a API e o app (dinheiro, datas, fiscal, planos) |
| `backend/tests/` | Testes da API |
| `backend/docs/` | Contratos OpenAPI e manuais técnicos da API |
| `backend/data/` | Tabelas e regras fiscais versionadas |
| `docs/` | Decisões de arquitetura (`adr/`), matriz de guarda, plano de reversão de migrações e runbooks de recuperação |
| `infra/`, `ops/` | Backup, restauração, métricas, carga e unidades systemd |

## Integração contínua

O workflow `.github/workflows/ci.yml` roda a cada push em `main`/`release/**` e a cada pull request:
aplicativo web (tipos, lint, build, bundle, testes e cobertura), jornadas Playwright responsivas, API (tipos, lint,
build, testes, segredos, exemplos de ambiente e migrações), integração com PostgreSQL, primeiro uso de ponta a ponta
(cadastro e login de verdade), smoke público, CodeQL, SBOM e varredura da imagem de contêiner.

## Versões fixadas em `overrides`

O `package.json` não aceita comentário, então o motivo fica aqui. Todas são ferramentas de montagem e teste.

| Override (raiz) | Por quê | Quando tirar |
|---|---|---|
| `workbox-build` → `glob` 15.0.14 | O Workbox 7.4.1 (o mais novo) pede o `glob` 11, que o `npm audit` aponta | Quando o `workbox-build` pedir `glob` 15.0.14 ou mais |
| `source-map-js` 1.2.2 | Fixado no endurecimento das dependências de produção | Quando a versão que o npm escolher sozinho passar no `npm audit` |

Ao tirar um, ajuste `src/app/build-toolchain-security-contract.test.ts`, rode `npm install` e confira o `npm audit`.

## Publicação

O aplicativo vai em uma imagem Docker (`Dockerfile`, Nginx com `nginx.conf`; o painel administrativo usa
`Dockerfile.admin`) e a API em `backend/Dockerfile`. Os runbooks de implantação e recuperação estão em
`backend/docs/` e `docs/`.
