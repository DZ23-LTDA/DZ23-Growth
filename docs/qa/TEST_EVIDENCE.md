# Evidências de teste — DZ23 Core e Admin Master

**Data:** 2026-11-22  
**Branch:** `codex/ecosystem-audit-20261122`

## Executado nesta iteração

| Área | Comando | Resultado | Evidência |
| --- | --- | --- | --- |
| API Admin Master | `backend/node_modules/.bin/vitest.cmd run tests/platform-admin-routes.test.ts --reporter=dot --maxWorkers=1` | `PASS` — 11 testes | Contratos, envelopes, autorização e declaração explícita de billing indisponível. |
| API agregado multi-produto | `backend/node_modules/.bin/vitest.cmd run tests/platform-aggregate.test.ts --reporter=dot --maxWorkers=1` | `PASS` — 16 testes | Autorização, máscara de contato, adapter HTTP, contrato inválido, fonte indisponível e vertical sem adapter. |
| API Admin Master | `backend/node_modules/.bin/tsc.cmd -p tsconfig.json --noEmit` | `PASS` | Typecheck após alteração de contrato. |
| UI Admin Master | `node_modules/.bin/vitest.cmd run src/pages/admin-master/pages.test.tsx src/components/platform-admin/PlatformShell.test.tsx --reporter=dot --maxWorkers=1` | `PASS` — 13 testes | Inclui billing sem zeros inventados e telemetria ausente renderizada como `—`. |
| UI Admin Master | `node_modules/.bin/tsc.cmd -p tsconfig.build.json --noEmit` | `PASS` | Typecheck após alteração de tipos. |
| Core — MFA do Admin Master | `backend/vitest run tests/platform-admin-routes.test.ts tests/platform-aggregate.test.ts --maxWorkers=1` | `PASS` — 28 testes | Owner só com senha recebe `AUTH_STEP_UP_REQUIRED`; token WebAuthn recente mantém os contratos administrativos e de agregação. |
| UI — entrada MFA do Admin Master | `vitest run src/components/platform-admin/AdminMasterMfaGate.test.tsx src/components/platform-admin/PlatformGate.test.tsx src/components/platform-admin/PlatformShell.test.tsx --maxWorkers=1` | `PASS` — 5 testes | Não renderiza conteúdo administrativo antes da passkey e mantém o bloqueio quando a confirmação falha. |
| Core frontend — bundle de produção | `vite build --emptyOutDir false` | `PASS` | 4.232 módulos transformados; artefatos Admin Master e PWA gerados após o gate MFA. O script completo `npm run build` excedeu o limite do terminal nas pré-validações e não é marcado como aprovado. |
| Produção, acesso anônimo | `GET https://api.dz23.com.br/api/platform/{overview,aggregate,tenants,billing,settings}` sem bearer | `PASS` — 401 em todos | A API não expôs dados administrativos anonimamente. |
| Produção, autorização UI | Login de conta de teste não privilegiada em `https://adm.dz23.com.br/auth/login` | `PASS` | Após autenticação, a UI exibiu a tela de acesso restrito e não exibiu dados administrativos. |

## Não aprovado / não concluído

| Área | Estado | Evidência e próxima ação |
| --- | --- | --- |
| Suíte unitária completa do frontend Core | `NOT_TESTED` | `npm test -- --reporter=dot` excedeu 120 s e foi interrompido; houve avisos React sobre `act(...)`. Reexecutar com runner sem limite curto e preservar o relatório. |
| Integração PostgreSQL/RLS | `NOT_TESTED` | Requer inicializar o serviço PostgreSQL de teste definido no CI. Executar antes de migrations ou release. |
| E2E autenticado de owner | `NOT_TESTED` | Não há conta de owner/MFA provisionada para teste automatizado. Não criar owner em produção sem processo de provisionamento autorizado. |
| Testes de rota/contrato dos verticais | `PARTIAL` | Cobertura unitária local aprovada para autenticação, projeção mínima e falha segura; falta aplicar migration/configurar segredo e executar contrato contra Supabase de homologação. |
| CI GitHub Actions | `BLOCKED_BY_EXTERNAL_DEPENDENCY` | Actions estão habilitadas no repositório, mas o job `backend` da execução `44645122934` falhou sem runner, etapas ou logs; investigar limite/política da conta/organização antes de confiar no gate remoto. |

## Aviso de ferramenta

O Vitest do backend mostra aviso sobre `vitest.config.cts` com sintaxe ESM sob CommonJS. Os testes passaram; a modernização da configuração deve ser feita em mudança separada, pois não é requisito desta correção e não deve ser escondida por supressão de aviso.

## Evidência incremental — 2026-11-23

| Área | Comando | Resultado | Limite declarado |
| --- | --- | --- | --- |

O navegador necessário para os smokes (`playwright chromium`) foi instalado localmente para execução de testes. Não foram publicados builds nem modificados serviços remotos.

## Mudanças cobertas

- `f4c0e3a` — billing indisponível deixa de aparecer como receita/assinaturas/churn zerados.
- `f65d9f5` — webhooks e serviços deixam de declarar 100% de entrega, último evento atual ou 0 ms quando não existe telemetria medida.
