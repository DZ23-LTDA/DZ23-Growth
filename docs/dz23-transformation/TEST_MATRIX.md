# Test matrix

| Gate | Baseline desta missão | Próxima evidência |
|---|---|---|
| Lint/typecheck/build | histórico PASS; atual pendente | executar após primeira mudança |
| Unit | histórico PASS | suíte completa + lifecycle |
| Integration/database | histórico PASS | empty DB e upgrade |
| Contract/OpenAPI | histórico PASS | comparar clients/API/schema |
| Tenant isolation | HTTP histórico PASS | matriz transversal A/B |
| Onboarding | engine/review inicial PASS | persistência, retomada e idempotência DB |
| Sofia | parcial | tools × role × unit × risk |
| Browser/a11y/mobile | histórico datado | repetir após mudança de UX |
| Production smoke | não executado nesta missão | após release seguro |

## Evidência do checkpoint

- Backend direcionado: 33/33 testes.
- Backend completo: 2.607 pass, 8 skip, 0 fail (398 arquivos).
- Frontend completo: 822 pass, 0 fail (203 arquivos).
- Typecheck backend/frontend: PASS.
- Lint backend/frontend: PASS.
- Build backend/frontend + prerender: PASS; o primeiro prerender foi bloqueado
  pelo sandbox ao abrir porta local e passou fora dele sem mudança de código.
- OpenAPI: 536 paths, artefato regenerado e validação PASS.

Segundo incremento: migration count 173 PASS; OpenAPI 537 paths PASS; testes
direcionados backend 25/25 e frontend 7/7; lifecycle/RLS possuem contrato
estático adicional. Integração PostgreSQL da nova tabela ainda depende do banco
de teste configurado.

Business Units inicial: 22/22 testes dirigidos PASS cobrindo CRUD mínimo
idempotente, isolamento entre empresas, 401 anônimo, 403 viewer/cross-company,
declaração de políticas e regressão membership/RBAC. Typecheck, lint, build,
migration validation 175 e OpenAPI 539 paths PASS. Aplicação PostgreSQL real e
RLS adversarial ficam condicionados ao deploy controlado deste incremento.
Suíte backend completa após a correção do inventário: 395 arquivos PASS, 6
skip; 2.617 testes PASS, 8 skip, zero falhas.
Produção: migration 175 aplicada, `production:check` PASS, endpoint anônimo 401
e prova RLS PostgreSQL 1/0/0 com rollback integral.

Contexto de unidade em membership/sessão (migration 176): typecheck e build
PASS; migration validation 176/176 PASS; 68/68 testes dirigidos PASS. As provas
incluem claim divergente da sessão = 401, claim ausente da membership viva =
negação, RBAC fora da unidade = negação e snapshot vazio para sessões legadas.
O Security Diff Scan formal não foi executável neste ambiente porque o Python
3.10 do runner não fornece `tomllib`/`tomli`; nenhuma alegação de scan formal é
feita e os gates nativos permanecem obrigatórios.

Estoque por Business Unit: 46/46 testes dirigidos e 25/25 no gate focal final;
backend/frontend typecheck, backend lint/build, OpenAPI 541 e migration validate
177 PASS. PostgreSQL 16 descartável aplicou 177/177 migrations e o teste HTTP
real comprovou dois saldos isolados (7/2), não inferência de movimentos, forjas
read/write 403 e ledger global 0→7→9. Security Diff Scan formal revisou 12
arquivos de produção e terminou sem achado reportável; TAC indisponível mantém
somente a limitação de exibição protegida.
Frontend production build: Vite compilou 1.996 módulos, PWA e cinco artefatos de
prerender PASS fora do sandbox; dentro dele somente `listen 0.0.0.0:4179` foi
negado com `EPERM`. Secret scan PASS. A suíte monolítica foi limitada a 240s e
reproduziu exclusivamente cinco `spawnSync EPERM` e dois testes que exigem
egress (9 pass/2 fail na reprodução isolada); portanto não é declarada verde.
