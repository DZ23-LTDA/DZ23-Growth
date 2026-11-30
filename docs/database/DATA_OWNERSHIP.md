# Ownership de dados

**Estado:** `AUDIT_BASELINE`  
**Atualizado:** 2026-11-22

## Fonte de verdade por domínio

| Domínio | Fonte de verdade | Consumo pelo Admin Master | Estado |
| --- | --- | --- | --- |
| Identidade, login e dados de usuários | Supabase Cloud | API administrativa, nunca por chave no frontend | Direção aprovada; integração de owner/MFA ainda pendente de E2E |
| Core: tenants, empresas e memberships | Banco do Core | Função read-only limitada, atrás da API Core | Implementado localmente |
| Billing e receita | Stripe, único provedor de cobrança (D10) | Somente dados conciliados e verificáveis | Indisponível; UI não deve apresentar zeros como métricas reais |
| Eventos de auditoria administrativa | API Core / banco de auditoria | Escrita backend-only | Parcial |

## Evidências

- Core: migration `backend/api/src/database/migration/scripts/20261119150000_platform_tenant_inventory.sql` cria `dz23_api.list_platform_tenant_inventory()` com escopo de metadados de tenant.

## Regras obrigatórias

- Não replicar PII de clientes para um banco global apenas para analytics.
- O frontend usa somente chave pública e RLS; chaves privilegiadas ficam exclusivamente no runtime de backend.
- Consultas administrativas são minimizadas, mascaram contato quando aplicável e geram evento de auditoria.
- Mudanças de schema exigem migration versionada, plano de backfill e rollback.

## Limite aberto

O agregado do Admin Master consulta apenas a fonte autoritativa do Core (o DZ23 é um produto só, D2); não há banco compartilhado com outros produtos.
