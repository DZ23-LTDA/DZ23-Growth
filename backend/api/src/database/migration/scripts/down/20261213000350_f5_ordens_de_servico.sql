-- Reversão manual de 20261213000350_f5_ordens_de_servico.sql (F5-E1). Roda como dz23_migrator, numa transação.
-- Recusa se existir qualquer ordem de serviço gravada (a OS, o aceite, as fotos e a linha do tempo são documentos sob a
-- guarda ordem_servico: nunca se apagam por reversão). Sem OS, apaga as 10 tabelas (políticas, gatilhos e índices vão
-- junto) e as 7 funções de gatilho. A função dz23_private.document_sequences_guard (F2-A3) fica.
-- FIX-F5-O1: RECUSA, sem mudar nada, fora de transação explícita (DZ23_F5_ORDENS_SERVICO_DOWN_NOT_IN_TRANSACTION): um erro
-- no meio deixaria parte das tabelas apagada. No psql, cada comando na sua linha:
--   BEGIN;  \i down/20261213000350_f5_ordens_de_servico.sql  COMMIT;

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5e1_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000350_f5_ordens_de_servico.sql  depois  COMMIT;';
  END IF;
  SELECT (SELECT pg_catalog.count(*) FROM public.service_orders) + (SELECT pg_catalog.count(*) FROM public.service_order_checklist_templates)
         + (SELECT pg_catalog.count(*) FROM public.service_order_settings)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há ordens de serviço, modelos de checklist ou regra de aceite gravados; a reversão não apaga documento sob guarda nem configuração.';
  END IF;

-- Junção F5 onda 1: a FK do depósito da peça (para public.inventory_locations, da B1) sai antes das tabelas.
ALTER TABLE public.service_order_items DROP CONSTRAINT service_order_items_location_fkey;

DROP TABLE public.service_order_requests;
DROP TABLE public.service_order_events;
DROP TABLE public.service_order_acceptances;
DROP TABLE public.service_order_attachments;
DROP TABLE public.service_order_checklist_answers;
DROP TABLE public.service_order_checklist_templates;
DROP TABLE public.service_order_items;
DROP TABLE public.service_orders;
DROP TABLE public.service_order_settings;
DROP TABLE public.service_order_sequences;

DROP FUNCTION dz23_private.f5_service_order_total_check();
DROP FUNCTION dz23_private.f5_service_order_acceptance_guard();
DROP FUNCTION dz23_private.f5_service_order_attachment_guard();
DROP FUNCTION dz23_private.f5_service_order_answer_guard();
DROP FUNCTION dz23_private.f5_service_order_item_guard();
DROP FUNCTION dz23_private.f5_service_order_guard();
DROP FUNCTION dz23_private.f5_service_order_reject_mutation();
END
$f5e1_down$;

SET LOCAL search_path TO DEFAULT;
