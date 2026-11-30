# Core — DZ23

Lógica transversal usada por todas as features. Cada subpasta expõe um `index.ts`
estável; a implementação real (API DZ23, billing, RBAC) virá depois.

- `auth/` — sessão, guards, tipos `User`/`Session`
- `billing/` — planos, assinaturas, limites
- `tenant/` — resolução do tenant ativo
- `permissions/` — RBAC, `has-role`, policies
- `audit/` — log de ações
- `notifications/` — wrapper de toasts e centro de notificações
- `featureFlags/` — flags por tenant/plano
