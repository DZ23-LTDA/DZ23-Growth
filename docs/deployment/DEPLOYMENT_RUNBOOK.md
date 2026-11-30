# Runbook de deploy — Admin Master

**Estado:** `DRAFT — NOT AUTHORIZED FOR PRODUCTION`  
**Atualizado:** 2026-11-22

## Pré-requisitos de promoção

1. CI com jobs executados e logs disponíveis.
2. Typecheck, testes unitários, integração PostgreSQL/RLS e E2E críticos aprovados em homologação.
3. Adapter read-only do Core configurado com identidade de serviço de menor privilégio.
4. MFA/step-up do `platform_owner` testado em homologação.
5. Backup restaurável e plano de rollback revisados.
6. Aprovação explícita para migration e deploy de produção.

## Sequência de homologação

1. Registrar SHA e imagem a promover.
2. Aplicar migrations somente no banco de homologação e verificar schema/roles.
3. Subir UI Admin e API em serviços segregados com healthcheck.
4. Verificar TLS, CORS de `adm.dz23.com.br`, 401 anônimo, 403 de usuário comum e acesso de owner MFA.
5. Exercitar o adapter do Core contra dados de teste e registrar fontes indisponíveis.
6. Capturar logs, métricas e evidência de rollback antes da aprovação.

## Produção

Não executar esta seção sem autorização explícita. O deploy deve ser gradual, com observação de healthchecks e logs. Não incluir secrets em saída de CI, imagem ou documentação.
