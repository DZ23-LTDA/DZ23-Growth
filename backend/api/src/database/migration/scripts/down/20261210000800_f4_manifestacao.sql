-- Desfaz a 20261210000800_f4_manifestacao.sql (F4-F2). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000800_f4_manifestacao.sql  COMMIT;
-- Depois apague a linha 20261210000800_f4_manifestacao.sql de schema_migrations e volte o código (manifestação em
-- backend/api/src/fiscal/received, as rotas novas de plugins/fiscal-received.ts e do fragmento f4-notas-recebidas e a
-- linha `prazos-manifestacao` do worker).
--
-- RECUSA (DZ23_F4_MANIFESTACAO_DOWN_HAS_ROWS) enquanto houver manifestação, alerta, configuração de ciência automática
-- ou XML de evento de nota recebida gravado: a manifestação é registro fiscal com protocolo e o XML do evento é prova sob
-- guarda legal; a up não refaz as linhas. Os objetos no armazenamento nunca são apagados por aqui.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4f2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4f2_down_role$;

-- O migrador tem a política *_migrator (USING true): as contagens veem todas as empresas.
DO $f4f2_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_received_manifestations)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_received_manifestation_alerts)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_received_settings)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_document_files AS f WHERE f.received_id IS NOT NULL AND f.kind = 'xml_evento')
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há manifestação, alerta, configuração ou XML de evento de nota recebida gravado; o down apagaria o registro. Nada foi desfeito.';
  END IF;
END
$f4f2_down_data$;

DROP INDEX public.fiscal_document_files_received_event_key;
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_manifestation_fkey;
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_target_check;
-- A regra original da G1 (20261210000600), texto igual.
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_target_check CHECK (((document_id IS NOT NULL) <> (received_id IS NOT NULL))
      AND ((kind = 'xml_recebido'::text) = (received_id IS NOT NULL))
      AND ((kind = 'xml_evento'::text) = (event_id IS NOT NULL))
      AND ((kind = 'pdf'::text) = (pdf_kind IS NOT NULL))
      AND ((document_id IS NULL) OR ((origin_kind IS NOT NULL) AND (origin_id IS NOT NULL))));
DROP TABLE public.fiscal_received_settings;
DROP TABLE public.fiscal_received_manifestation_alerts;
DROP TABLE public.fiscal_received_manifestations;

SET LOCAL search_path TO DEFAULT;
