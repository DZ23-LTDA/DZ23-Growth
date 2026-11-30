# Runbook — rotação controlada de segredos DZ23

Este documento descreve a ordem segura para substituir credenciais usadas pelo
Core, Admin Master e serviços compartilhados. Não registrar
valores reais neste arquivo, no Git, no vault de memória, em tickets ou no
terminal.

## Pré-condições

- Janela de manutenção aprovada e responsável operacional identificado.
- Backup do banco e registro do SHA atualmente publicado.
- Secret manager aprovado ou mecanismo de segredo auditável no Coolify.
- Inventário dos serviços que consomem cada escopo.
- Acesso aos painéis dos provedores sem copiar valores para o chat.
- Plano de rollback preparado com os identificadores dos deployments anteriores.

## Escopos

Rotacionar cada escopo separadamente, validando antes de avançar:

1. **Banco e sessão:** URLs/credenciais do Supabase/Postgres, roles de aplicação,
   migration e scheduler, JWT signing secret e tokens internos.
2. **Pagamentos:** Stripe secret/publishable quando aplicável, segredos dos
   webhooks SaaS e Connect.
3. **Identidade:** Google OAuth (`GOOGLE_CLIENT_SECRET`) e URLs de callback.
4. **WhatsApp:** Evolution API, Meta/WhatsApp Cloud e tokens de webhook.
5. **IA e mídia:** DeepSeek e Ollama Cloud (Sofia), armazenamento MinIO/S3 e
   Qdrant.
6. **Mensageria e observabilidade:** Resend/SMTP, Redis, Sentry, Grafana,
   VAPID (Web Push) e demais integrações habilitadas.

## Ordem de execução

Para cada escopo:

1. Criar a nova credencial no provedor, mantendo a antiga ativa durante a
   transição quando o provedor permitir.
2. Salvar a nova credencial somente no secret manager/Coolify, com escopo e
   ambiente corretos.
3. Fazer redeploy somente dos serviços consumidores daquele escopo.
4. Executar o smoke específico sem imprimir valores:
   - banco/sessão: `/api/health`, `/api/ready`, login controlado e RLS;
   - pagamentos: catálogo, assinatura em modo de teste e validação de assinatura;
   - OAuth: fluxo de autorização e callback em conta de teste;
   - WhatsApp: conexão/status e webhook assinado em ambiente de teste;
   - IA: resposta de texto da Sofia e fallback DeepSeek/Ollama configurados;
   - mensageria/observabilidade: envio de teste e recebimento de métrica/log.
5. Registrar apenas timestamp, escopo, serviço, SHA, resultado e request IDs.
6. Revogar a credencial antiga no provedor depois do aceite do smoke.

## Rollback

- Se o smoke falhar antes da revogação: restaurar a referência anterior no
  secret manager e redeployar somente os consumidores afetados.
- Se a credencial antiga já tiver sido revogada: criar uma nova credencial de
  recuperação no provedor; não reutilizar nem publicar o valor revogado.
- Não executar migrations destrutivas como parte da rotação.
- Para falha do banco/Supabase, manter o projeto Ohio intacto e restaurar a URL
  anterior; o cutover regional possui rollback próprio.
- Após rollback, confirmar `/api/version`, `/api/ready`, logs e uma operação
  mínima do escopo antes de liberar tráfego.

## Evidência mínima de aceite

- Nenhum segredo aparece em logs, screenshots, commits ou tickets.
- O serviço reporta o SHA esperado em `/api/version`.
- O smoke do escopo passou e foi registrado sem payload sensível.
- A credencial antiga foi revogada ou há justificativa operacional documentada.
- O registro de rollback aponta para um deployment existente e recuperável.

## Estado atual da auditoria

Este runbook é planejamento. A auditoria de 2026-11-23 não executou rotação,
redeploy, alteração de Coolify ou revogação de credenciais.

