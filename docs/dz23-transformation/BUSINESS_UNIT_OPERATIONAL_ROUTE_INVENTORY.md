# Business Unit operational route inventory

Baseline auditado em 2026-09-06 a partir das rotas Fastify, recursos canônicos,
schemas e serviços efetivamente registrados no SHA `d9ddd465`. Este documento
classifica escopo; não ativa autorização por associação nominal.

## Contrato já aplicado

| Namespace | Escopo | Estado |
|---|---|---|
| `/api/tasks` | unidade opcional; legado company-wide | aplicado e production-proven |
| `/api/calendar` | unidade opcional; legado company-wide | aplicado e production-proven |
| `/api/projects` | unidade opcional; legado company-wide | aplicado e production-proven |
| `/api/pos` | unidade opcional; legado company-wide | aplicado e production-proven |
| `/api/purchases` | unidade opcional; legado company-wide | aplicado e production-proven |
| `/api/workshop-inspections` | unidade opcional; legado company-wide | aplicado e production-proven |
| `/api/tracking/field` | unidade opcional; legado company-wide | aplicado e production-proven |

## Rotas operacionais que exigem unidade

Prioridade indica ordem de migração, não maturidade da capacidade.

| Prioridade | Namespace ou recurso | Motivo e cuidado de migração |
|---|---|---|
| P2 | `/api/finance`, `deals`, contratos e documentos operacionais | unidade é dimensão opcional; políticas contábil, comercial e de confidencialidade precisam ser definidas antes do enforcement |

## Dados mestres preservados como company-wide

`contacts`, `products`, `services` representados no catálogo, fornecedores,
veículos, pacientes, equipamentos, perfis de colaborador e arquivos canônicos
não serão automaticamente particionados por unidade. Jornadas operacionais os
referenciam sem criar cópias por filial.

## Regras da migração

1. `businessUnitId` ausente preserva registros legados como company-wide até
   existir política explícita de atribuição/migração.
2. Registro com unidade exige membership ativa em create/list/read/update/delete
   e em ações especializadas, jobs e efeitos.
3. A unidade é imutável nos handlers genéricos; transferência exige jornada
   auditada futura.
4. O filtro SQL canônico precisa ser aplicado a listagens, buscas auxiliares,
   agregações e bulk antes de declarar o domínio protegido.
5. Dados mestres não recebem escopo apenas porque uma operação os referencia.

## Estado consolidado da fila

- Não há mais superfície P0/P1 pendente neste inventário operacional; o
  próximo checkpoint efetivo sai deste mapa e passa para o backlog de produto
  geral.

## Correção honesta do baseline de projetos

O baseline tinha 1.115 rotas porque `projects` não existia em
`workspaceRecordResources`; portanto não havia `/api/projects` para migrar.
Criar o contrato registra sete métodos+caminhos. O baseline esperado após esse
incremento é 1.122 total, 36 com Route Policy e 1.086 ainda sem policy. Manter o
total em 1.115 ocultaria a nova superfície e violaria o gate de inventário.
