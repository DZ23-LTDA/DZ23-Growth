# Onboarding adaptativo

## Baseline

O fluxo atual coleta segmento, oferta, equipe, canais, cobrança e atendimento;
o backend resolve dependências e entitlements e grava tudo em uma transação
idempotente por empresa. Entretanto, `requestedModules` ainda chega do cliente,
as regras são pouco ramificadas e não existe etapa persistida de recomendação e
revisão antes do provisionamento.

## Contrato alvo

`CompanyProfile + IndustryPack + Answers + Entitlements + ExistingState +
CompatibilityRules -> DeploymentPlan`.

O plano terá versão de regras, hash de entrada, módulos required/recommended/
optional, dependências, papéis, menus, dashboard, automações, integrações,
configuração e Sofia. `reviewedAt/reviewedBy` será obrigatório antes de aplicar.

## Incremento implementado

- `POST /api/onboarding/operational/plan` produz um draft determinístico sem
  provisionar nem gravar configuração empresarial.
- Regras possuem versão `2026-09-05.1`; a identidade deriva de SHA-256 das
  respostas canônicas, portanto reordenação não muda o plano.
- A interface solicita e exibe o plano antes da confirmação.
- O provisionamento recebe `deploymentPlanId` e recusa com
  `DEPLOYMENT_PLAN_STALE` quando as respostas mudam.

O segundo incremento persiste drafts por tenant+company com expiração de sete
dias, `reviewedAt/reviewedBy`, `appliedAt/appliedBy`, lifecycle validado e RLS
forçado. `POST /api/onboarding/operational/plan/review` registra a decisão antes
do apply.

Limite honesto: provisionamento e transição para `APPLIED` ainda ocorrem em duas
transações consecutivas. O fluxo é recuperável por replay idempotente, mas não
é atomicidade física; isso permanece no backlog.
