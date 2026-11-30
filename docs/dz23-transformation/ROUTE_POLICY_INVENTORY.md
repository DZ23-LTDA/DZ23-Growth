# Route Policy inventory

Baseline runtime capturado em 2026-09-06 no commit posterior a `dacafc46`.
O inventário é obtido pelo hook `onRoute` do Fastify, portanto mede as rotas
realmente registradas, incluindo `HEAD` criado automaticamente para `GET`.

| Estado | Rotas método+caminho |
|---|---:|
| Total registrado no runtime | 1.122 |
| Com Route Policy explícita | 189 |
| Sem Route Policy | 933 |

As cento e oitenta e nove cobertas incluem os quatro endpoints públicos de
saúde, as três operações de Business Units, os oito métodos+caminhos de
`/api/tasks`, os sete de `/api/calendar`, os sete de `/api/work-orders`, os
sete de `/api/projects`, os sete de `/api/purchases`, os sete de
`/api/workshop-inspections`, os sete de `/api/clinic-encounters`, os sete de
`/api/beauty-treatment-records`, os sete de `/api/employee-punches`, os sete de `/api/gym-checkins`, os sete de `/api/restaurant-tables`, os sete de
`/api/restaurant-orders`, os sete de `/api/restaurant-deliveries`, os vinte e
nove de `gas-water` (quatro recursos operacionais + ação de conclusão) a
importação fiscal recebida, e as rotas já migradas de `/api/inventory`,
`/api/pos`, `/api/tracking/field` e a entrada pública `POST /api/public/gym/checkins`.
Os
namespace operacionais aplicam a policy no `preHandler` e conservam
autorização de recurso no handler como defesa em profundidade.

Maiores grupos descobertos sem policy (agrupamento pelos três primeiros
segmentos do caminho):

| Prefixo | Rotas |
|---|---:|
| `/api/sign/envelopes` | 12 |
| `/api/integrations/google` | 10 |
| `/api/automation-gateway/v1` | 9 |
| `/api/auth/passkeys` | 9 |
| `/api/webhooks/meta` | 9 |
| `/api/fiscal/documents` | 9 |

`/api/tracking/field` foi retirado desta shortlist porque o checkpoint já está
production-proven e não pode reentrar na fila pendente. Se ele aparecer em
outros inventários históricos, isso deve ser tratado como evidência de estado
consolidado, não como trabalho novo.

Este número é inventário, não alegação de vulnerabilidade: várias rotas legadas
já aplicam autenticação e autorização em hooks/handlers. O gap é a ausência do
contrato Route Policy central que permitiria enforcement global verificável.

## Gate de migração

O teste `route-policy-inventory.test.ts` fixa o baseline em 1.122/189/933 e
falha se uma rota for adicionada sem revisão do inventário. O enforcement global
permanece desligado até:

1. classificar explicitamente públicas, opcionais, autenticadas e permissionadas;
2. fazer `HEAD` herdar com segurança a policy de `GET`;
3. migrar por namespace, começando por uma jornada operacional canônica;
4. comprovar 401/403 e isolamento tenant/empresa/unidade por namespace;
5. chegar a zero rotas não classificadas.

O total continua em 1.122 porque o inventário conta rotas realmente
registradas. A cobertura cresceu sete com o acréscimo de
`employee-punches`, que passou a registrar os recursos sob Route Policy
explícita. O aumento da cobertura veio das namespaces POS, inventory,
tracking/field, purchases, workshop-inspections, clinic-encounters, restaurant,
gas-water, gym-checkins, beauty-treatment-records e agora employee-punches já
migradas, sem ocultar a nova superfície.

## Estado consolidado

- `tracking/field` foi implantado e production-proven em produção na linha de
  commits `08bf16d3` → `266c39c6` → `0fc93801`.
