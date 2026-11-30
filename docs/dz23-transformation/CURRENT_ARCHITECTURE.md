# Arquitetura atual — baseline 2026-09-05

## Stack observada

- Web: React 19, React Router 8, Vite 8, TanStack Query, Zustand e Zod.
- API: Node 22, TypeScript, Fastify 5, Drizzle e PostgreSQL.

## Forma arquitetural real

- Monorepo sem gerenciador de workspaces: frontend na raiz, API em `backend/`.
- O backend possui domínios separados por diretórios, mas somente poucos estão
  expostos como módulos formais em `backend/api/src/modules`.
- Grande parte dos dados de negócio genéricos e dos estados de módulos usa
  `workspace_records` + JSONB.
- Catálogo e dependências vivem em
  `backend/api/src/workspace-records/workspace-module-catalog.ts`.
- Onboarding possui serviço e transação backend, mas conclui e provisiona na
  mesma operação; não há Deployment Plan revisável persistido.
- O estado legado de módulo é `enabled: boolean`; a convergência para lifecycle
  explícito começou de modo compatível em
  `workspace-capability-lifecycle.ts`.

## Runtime e banco observados

- Produção: frontend no build `ce69c769`; API no build `c75408c`, portanto há
  divergência de release a reconciliar antes de publicar.
- PostgreSQL possui 168 tabelas; 172/172 migrations estão aplicadas sem falha.
- Existem 172 migrations up e 111 down: 61 não têm rollback dedicado.
- Há 64 policies e 56 tabelas públicas com RLS. Diversas tabelas `tenant_id`,
  inclusive fundações de identidade, não possuem RLS; isolamento é `PARTIAL`.
- A API real está com filesystem gravável, divergindo do exemplo versionado com
  `read_only: true`.
- Scheduler usa leases/fencing reais, mas roda dentro da API; não há worker
  durável independente provado para todas as filas.
- O compose dev não reproduz Postgres/Redis/MinIO/Qdrant, logo o gate empty DB
  até startup ainda não é reproduzível em um comando versionado.

Este documento é baseline de código. Alegações históricas de produção são
mantidas como evidência datada, não como validação automática deste novo norte.
