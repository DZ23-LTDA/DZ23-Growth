# Developer API keys — migração e rotação

## Estado após a migration

- Chaves criadas anteriormente no registro `developer_api_key` são copiadas para
  `developer_api_keys` mantendo apenas o digest SHA-256, metadados, permissões,
  allowlist, expiração e escopo tenant/company.
- O token original não é lido, reconstruído nem devolvido. Um digest migrado
  continua válido até expirar, ser revogado ou rotacionado.
- A antiga credencial global da API pública da Sofia não é migrada porque não
  possui vínculo verificável com tenant/company. Ela deixa de autorizar chamadas.

## Rotação operacional

1. Para cada empresa que usa a API pública, criar ou rotacionar uma chave no
   painel Developers com a permissão mínima `modules:read`.
2. Copiar o token exibido uma única vez para o cofre do consumidor.
3. Validar a chamada com o `channelKey` da mesma empresa.
4. Trocar o segredo no consumidor e confirmar uma autenticação auditada.
5. Revogar a chave anterior. Revogação é imediata e preserva a trilha de
   auditoria; o registro não é apagado.

## Rollback

O rollback remove as tabelas novas, mas não recria uma chave global nem reabre o
caminho inseguro. Em caso de rollback de aplicação, a API pública deve permanecer
indisponível até que a versão tenant-scoped seja restaurada.

## Consulta de alcance após a correção

```sql
SELECT
  count(DISTINCT tenant_id) AS tenants_com_chave_ativa,
  count(*) AS chaves_ativas
FROM developer_api_keys
WHERE active
  AND (expires_at IS NULL OR expires_at > now());
```

## Consulta de tentativas cross-scope

```sql
SELECT
  occurred_at,
  request_id,
  api_key_id,
  tenant_id AS key_tenant_id,
  company_id AS key_company_id,
  route_tenant_id,
  route_company_id,
  reason_code
FROM developer_api_key_audit_events
WHERE outcome = 'denied'
  AND reason_code = 'DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED'
  AND (tenant_id, company_id) IS DISTINCT FROM
      (route_tenant_id, route_company_id)
ORDER BY occurred_at DESC;
```

Essas consultas são instruções operacionais. Não foram executadas em produção
durante a correção.
