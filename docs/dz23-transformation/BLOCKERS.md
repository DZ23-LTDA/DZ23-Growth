# Blockers

Nenhum bloqueio externo impede a auditoria e a convergência local inicial.

Pendências externas históricas (Google recrawl, INP de campo, build/aparelho
mobile e algumas credenciais) não bloqueiam modelagem, testes locais ou a
implementação das ondas iniciais.

## Limitações do runner local observadas em 2026-09-06

A corrida Evolution/Sofia foi corrigida na causa raiz. As falhas de DNS/egress
e `spawnSync npm EPERM` observadas no sandbox aninhado não configuram bloqueio
de produto: fora do sandbox, no mesmo host autorizado, o comando
`cd /home/ubuntu/dz23-codex-current/backend && npm test -- --run tests/developer-event-dispatch.test.ts tests/scripts.test.ts`
concluiu com `2 files passed` e `35/35 tests passed`.

## POS/fiscal RLS — prova runtime resolvida em 2026-09-06

O bloqueio externo relatado anteriormente para `RLS_DATABASE_INTEGRATION_URL`
foi resolvido com um runtime PostgreSQL descartável e isolado no mesmo host
autorizado. O teste `tests/database-rls-pos-fiscal.integration.test.ts` passou
`2/2` após replay da migration chain em `184/184`, com os grants de app role e
o select de `companies` para o trigger de unidade ajustados em migrations
aditivas. Não há bloqueio aberto nessa frente.

## Estado reconciliado dos regressions

- `tests/developer-event-dispatch.test.ts` e `tests/scripts.test.ts` não são
  mais bloqueios abertos para esta rodada; a evidência válida do host
  autorizado mostrou os dois verdes.
- O rerun dentro do sandbox aninhado continua reproduzindo `HTTP 500` e
  `spawnSync npm EPERM`; isso fica classificado como limitação do runner,
  não como regressão funcional do checkpoint de gym.
- O review de `platform-admin-routes.test.ts` ficou como correção contratual
  genuína: o contrato observado em runtime aceita `configuration` e
  `configuration_and_network`, então a asserção foi ajustada sem afrouxar a
  regra.

## Publicação local via Coolify confirmada em 2026-09-06

O checkpoint POS ficou verde localmente e a via oficial de rollout existe neste
host por meio do Coolify local, usando o helper/compose persistido já
documentado nas evidências anteriores. Não há bloqueio externo válido para esta
rodada.

Este checkout já está no host autorizado `/home/ubuntu/dz23-codex-current`; não
há dependência de SSH externo para `dz23-prod` nem para `150.230.85.211` nesta
fase.

## POS/fiscal RLS — histórico do bloqueio

O bloqueio de ambiente acima ficou apenas como histórico. A evidência válida
da rodada atual confirma que o contrato funciona em um banco de integração
isolado e descartável.

## Pacote externo mínimo ainda necessário para os últimos smokes e hardening

These are the remaining external inputs that are not proven in this checkout
and should be provisioned as secure operator-owned artifacts, not pasted into
chat:

1. `smoke:e2e:users` real auth files:
   - `E2E_ADMIN_PASSWORD_FILE`
   - `E2E_TEST_PASSWORD_FILE`
   - local files outside the repository, removed after the run
2. `authenticated-production-smoke` real auth files:
   - `AUTH_SMOKE_EMAIL`
   - `AUTH_SMOKE_PASSWORD_FILE` or `AUTH_SMOKE_PASSWORD`
   - `AUTH_SMOKE_TENANT_SLUG`
   - `AUTH_SMOKE_COMPANY_SLUG`
   - `AUTH_SMOKE_CHECKOUT_CONFIRM=professional-monthly`
3. Enterprise self-service pricing, if Enterprise must stay automatic:
4. Off-site backup target:
   - S3-compatible repository endpoint reachable from the host
   - bucket, access key and secret key supplied through existing secret
     handling, never printed
   - bundle format already aligned to the live six-artifact contract
5. Management-port hardening:
   - the alternate HTTPS login route is already proven at
     `https://painel-coolify.exemplo.invalid/login`
   - current host bindings can be audited read-only with:

     ```bash
     sudo docker ps --format 'table {{.Names}}\t{{.Ports}}\t{{.Status}}'
     curl -fsS https://painel-coolify.exemplo.invalid/login >/dev/null
     curl -fsS https://painel-coolify.exemplo.invalid/ >/dev/null || true
     ```

   - the exact allowlist/VPN/source-IP path must be proven before any firewall
     change that would hide `:8000` or `:8080`
   - non-lockout sequence:
     1. prove alternate HTTPS login access;
     2. record the current host bindings and proxy routes;
     3. stage the allowlist / VPN / source-IP change in a reversible manner;
     4. validate login after the change;
     5. only then consider restricting direct management exposure.

These are dependencies for remaining verification and hardening work, not
evidence of product failure in the completed slices.
