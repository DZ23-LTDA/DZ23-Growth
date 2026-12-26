-- F7-LOTE-IA, parte 3 (REQ-F7-060): o XML da nota lida pela Sofia fica anexado ao título. Roda na transação do motor, como dz23_migrator.
--
-- A lista de tipos aceitos no anexo ganha application/xml; os três de antes continuam. Nenhuma linha muda, e RLS e privilégios são os mesmos.
-- Trava: a conferência relê a tabela de anexos, uma linha por arquivo.
-- Reversão manual: scripts/down/20270101001800_f7_anexo_xml_da_nota.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7xml_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = pg_catalog.to_regclass('public.fin_document_attachments') AND conname = 'fin_document_attachments_mime_check') THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_DEPENDENCY_MISSING:fin_document_attachments_mime_check';
  END IF;
END
$f7xml_role$;

ALTER TABLE public.fin_document_attachments
  DROP CONSTRAINT fin_document_attachments_mime_check,
  ADD CONSTRAINT fin_document_attachments_mime_check
    CHECK (mime = ANY (ARRAY['application/pdf'::text, 'image/png'::text, 'image/jpeg'::text, 'application/xml'::text]));

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7xml_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'public.fin_document_attachments'::pg_catalog.regclass
                  AND conname = 'fin_document_attachments_mime_check' AND convalidated AND pg_catalog.pg_get_constraintdef(oid) LIKE '%application/xml%') THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_CHECK';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.fin_document_attachments'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_ANEXO_XML_RLS_MISSING';
  END IF;
END
$f7xml_check$;

SET LOCAL search_path TO DEFAULT;
