-- F0-D8d (auditorias Codex, Qwen e DeepSeek da D8c, MÉDIO): reenvio manual de mensagem com
-- envio incerto no máximo UMA vez por mensagem original. Migração para a frente sobre a
-- 20261128160000; roda na transação do motor.
--
-- Antes, o reenvio só conferia que a original estava `uncertain` (e ela continua assim depois
-- do reenvio): cada clique com chave nova criava outra mensagem e outro envio. Agora a mensagem
-- nova guarda a original em resend_of_message_id, presa à mesma empresa por chave estrangeira,
-- e o índice único parcial deixa existir só um reenvio por original (concorrência incluída).
-- A aplicação responde 409 INBOX_MESSAGE_ALREADY_RESENT.
--
-- lock_timeout curto (F0-D8d item 4): ALTER TABLE pega ACCESS EXCLUSIVE em inbox_messages;
-- se houver fila de bloqueio, a migração falha rápido em vez de travar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $inbox_resend_link_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_INBOX_RESEND_LINK_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$inbox_resend_link_role$;

ALTER TABLE public.inbox_messages ADD COLUMN resend_of_message_id uuid;

ALTER TABLE public.inbox_messages ADD CONSTRAINT inbox_messages_resend_of_shape
  CHECK (resend_of_message_id IS NULL OR (direction = 'outbound' AND resend_of_message_id <> id));

ALTER TABLE public.inbox_messages ADD CONSTRAINT inbox_messages_resend_of_fkey
  FOREIGN KEY (tenant_id, company_id, resend_of_message_id) REFERENCES public.inbox_messages (tenant_id, company_id, id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX uq_inbox_messages_resend_of
  ON public.inbox_messages USING btree (tenant_id, company_id, resend_of_message_id)
  WHERE (resend_of_message_id IS NOT NULL);

SET LOCAL search_path TO DEFAULT;
