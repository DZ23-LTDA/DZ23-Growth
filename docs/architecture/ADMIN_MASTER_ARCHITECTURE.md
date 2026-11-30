# Arquitetura do Admin Master

**Estado:** `PARTIAL_IMPLEMENTATION`  
**Atualizado:** 2026-11-22

## Decisão arquitetural

O Admin Master é o *control plane* da DZ23. Sua UI é uma aplicação independente em `adm.dz23.com.br`; ela consome exclusivamente a API administrativa do Core. A autorização é sempre reavaliada no backend: o guard visual não é uma fronteira de segurança.

```mermaid
flowchart LR
  Owner["Platform owner + MFA"] --> Admin["adm.dz23.com.br"]
  Admin --> API["Core Admin API\n/api/platform/*"]
  API --> Core["Core: adapter read-only"]
  API --> Audit["Auditoria e eventos"]
```

O browser nunca recebe credenciais de serviço nem acessa bancos diretamente.

## Implementado e verificado

- Entrada dedicada do Admin Master: `src/app/AdminMasterRoot.tsx`.
- Proteção de UI: `src/components/platform-admin/PlatformGate.tsx`.
- Entrada MFA explícita: `AdminMasterMfaGate` bloqueia a renderização de conteúdo administrativo até a confirmação de passkey; o backend permanece a fronteira obrigatória.
- Rotas administrativas no backend: `backend/api/src/routes/platform/`.
- As rotas `/api/platform/*` exigem WebAuthn recente no backend; a rota de agregado exige adicionalmente `platform:read` e o papel `platform_owner`: `backend/api/src/routes/platform/`.
- O bootstrap inicial do proprietário é CLI-only, sem endpoint público: `backend/api/src/platform/initial-owner/`.

## Limite atual importante

`backend/api/src/routes/platform/platform-aggregate.repository.ts` consulta apenas a fonte autoritativa do Core (o DZ23 é um produto só, D2).

