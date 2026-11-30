# Plano de rollback

**Estado:** `DRAFT — TEST REQUIRED`  
**Atualizado:** 2026-11-22

## Gatilhos

- healthcheck ou readiness falha após promoção;
- falha de autorização, acesso cross-tenant ou erro de adapter;
- aumento sustentado de erros 5xx;
- migration não concluída ou incompatibilidade de contrato.

## Procedimento

1. Pausar a promoção e preservar logs/correlation IDs.
2. Reverter UI/API para a imagem SHA imediatamente anterior e confirmar healthchecks.
3. Para migrations, executar somente rollback previamente testado e compatível; nunca apagar dados para "voltar".
4. Invalidar/revogar credenciais de serviço novas se houver suspeita de exposição.
5. Registrar incidente, impacto, decisão e verificação pós-rollback.

## Estado atual

Nenhum deploy ou migration de produção foi feito nesta auditoria. Não existe evidência de um restore completo testado; este é um critério pendente antes de uma mudança crítica.
