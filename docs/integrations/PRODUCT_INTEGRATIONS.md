# Integrações entre produtos

> Documento histórico; o produto atual não inclui Barber/Beleza (ver `PLANO-MESTRE.md`).

**Estado:** `NOT_YET_VERIFIED_END_TO_END`  
**Atualizado:** 2026-11-22

## Contrato implementado em código: inventário administrativo

Cada produto deve expor ao Core um contrato read-only, autenticado como serviço, com versão e timeout explícitos. O contrato mínimo não contém credenciais, e-mail, documento, conteúdo de conversas ou dados financeiros de clientes.

| Campo | Uso | Classificação |
| --- | --- | --- |
| `product`, `id` | identificar a origem | operacional |
| `name`, `vertical`, `status` | catálogo administrativo | operacional |
| `services`, `professionals` | capacidade resumida | agregado |
| `contractVersion` | compatibilidade do contrato | operacional |

Os verticais expõem `GET /api/internal/platform/inventory`. O Core chama cada adapter com Bearer de serviço, prazo configurável (padrão: 3 s) e valida a versão `2026-11-22` antes de aceitar qualquer linha. Uma falha parcial devolve `unavailable` para a origem; nunca devolve métricas inventadas.

## Situação atual

- Core possui endpoint protegido `GET /api/platform/aggregate` e testes de autorização/mascaramento em `backend/tests/platform-aggregate.test.ts`.
- As migrações dos verticais criam `public.dz23_platform_inventory()`, uma projeção `SECURITY DEFINER` com `search_path` explícito, execução revogada de `PUBLIC` e sem PII. As rotas internas exigem `DZ23_PLATFORM_INVENTORY_TOKEN`, usam comparação em tempo constante e recusam campos, contagens ou verticais inválidos em vez de convertê-los em zero.
- O contrato ainda está `NOT_YET_VERIFIED_END_TO_END`: não foi aplicada migração, configurado segredo, publicado endpoint ou chamado ambiente remoto nesta iteração.
- Evolution/WhatsApp permanece fora do fluxo de agregado. Não foram lidas nem enviadas mensagens durante esta auditoria.

## Critérios para marcar como integrado

1. Aplicar as migrações primeiro em homologação e configurar um token distinto por vertical, somente no runtime.
2. Instalar dependências e executar testes de rota/contrato em cada repositório vertical.
3. Smoke test em homologação com dados de teste, incluindo timeout e token inválido, sem escrever no banco produtivo.
4. Só então autorizar publicação e repetir o smoke test pós-deploy.
