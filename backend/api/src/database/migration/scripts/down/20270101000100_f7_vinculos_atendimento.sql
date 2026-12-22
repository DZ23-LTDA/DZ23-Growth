-- Reversão de 20270101000100_f7_vinculos_atendimento.sql (F7-A1): tira as 2 tabelas, as 6 colunas de inbox_contacts, os índices e
-- a função que a up criou — nada mais. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação
-- explícita; e se houver dado que a up não refaz sozinha (vínculo de conversa, contato ligado ou recusado, contato juntado ou
-- identidade recebida em aviso). As identidades só derivadas do endereço do contato saem: a up as refaz.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7a1_down$
DECLARE
  v_links bigint;
  v_contacts bigint;
  v_identities bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000100_f7_vinculos_atendimento.sql  depois  COMMIT;';
  END IF;

  -- O RLS forçado esconderia os contatos do migrador e a contagem mentiria: o FORCE sai e volta aqui dentro.
  ALTER TABLE public.inbox_contacts NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_contacts FROM public.inbox_contacts WHERE party_link_status <> 'sem_vinculo' OR merged_into_id IS NOT NULL;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.inbox_contacts FORCE ROW LEVEL SECURITY;
  SELECT pg_catalog.count(*) INTO v_links FROM public.inbox_conversation_links;
  SELECT pg_catalog.count(*) INTO v_identities FROM public.inbox_contact_identities WHERE source <> 'derivada' OR replaced_at IS NOT NULL;
  IF v_contacts + v_links + v_identities > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_VINCULOS_ATENDIMENTO_DOWN_COM_DADOS:contatos=% vinculos=% identidades=%', v_contacts, v_links, v_identities
      USING HINT = 'Há vínculos, junções ou identidades gravados pelo uso; a reversão os perderia.';
  END IF;

  DROP TABLE public.inbox_conversation_links;
  DROP TABLE public.inbox_contact_identities;
  DROP FUNCTION dz23_private.inbox_conversation_link_forward_only();
  DROP INDEX public.idx_party_contacts_phone_tail;
  DROP INDEX public.idx_inbox_conversations_contact;
  ALTER TABLE public.inbox_contacts
    DROP COLUMN party_id, DROP COLUMN party_link_status, DROP COLUMN party_linked_by, DROP COLUMN party_linked_at,
    DROP COLUMN merged_into_id, DROP COLUMN merged_at;
END
$f7a1_down$;

SET LOCAL search_path TO DEFAULT;
