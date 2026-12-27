-- Reversão de 20270101001800_f7_anexo_xml_da_nota.sql (F7-LOTE-IA). RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar
-- fora de transação explícita; e se houver XML anexado (o arquivo sumiria do título).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7xml_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001800_f7_anexo_xml_da_nota.sql  depois  COMMIT;';
  END IF;
  -- Ninguém anexa enquanto se conta. A política do migrador vê todas as empresas.
  LOCK TABLE public.fin_document_attachments IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fin_document_attachments WHERE mime = 'application/xml';
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_DOWN_COM_DADOS:anexos=%', v_rows
      USING HINT = 'Há XML de nota anexado a título. A versão anterior não aceita esse tipo.';
  END IF;

ALTER TABLE public.fin_document_attachments
  DROP CONSTRAINT fin_document_attachments_mime_check,
  ADD CONSTRAINT fin_document_attachments_mime_check CHECK (mime = ANY (ARRAY['application/pdf'::text, 'image/png'::text, 'image/jpeg'::text]));
END
$f7xml_down$;

SET LOCAL search_path TO DEFAULT;
