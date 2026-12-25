-- Desfaz a 20261222000200_f6_expurgo_midia_os.sql (FIX-PEND-88). NÃO é aplicado pelo motor; rode à mão, numa transação, como
-- dz23_migrator:
--   BEGIN; \i down/20261222000200_f6_expurgo_midia_os.sql  COMMIT;
-- Depois apague a linha 20261222000200_f6_expurgo_midia_os.sql de schema_migrations e volte o código (a rotina expurgo-midia-os
-- e a leitura de purged_at na exportação do titular).
--
-- RECUSA (nada muda) quando alguma referência já foi apagada ao fim da guarda (DZ23_F6_EXPURGO_MIDIA_OS_DOWN_HAS_PURGED): o
-- arquivo já não existe e object_key não pode voltar a ser obrigatório. RECUSA também fora de transação explícita
-- (DZ23_F6_EXPURGO_MIDIA_OS_DOWN_NOT_IN_TRANSACTION). Sem isso: tira as quatro funções, volta o corpo da 20261213000350 do gatilho
-- do anexo, o CHECK do caminho, o NOT NULL de object_key e tira purged_at/purged_by. A guarda e TODAS as mudanças estão no MESMO
-- bloco DO: se a guarda recusa, nada mais roda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6expurgoos_down$
DECLARE
  v_purged bigint := 0;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261222000200_f6_expurgo_midia_os.sql  depois  COMMIT;';
  END IF;
  -- A política dz23_migrator da tabela (20261213000350) mostra todas as empresas ao migrador.
  SELECT pg_catalog.count(*) INTO v_purged FROM public.service_order_attachments AS a WHERE a.purged_at IS NOT NULL;
  IF v_purged > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_DOWN_HAS_PURGED:%', v_purged
      USING HINT = 'Há referências apagadas ao fim da guarda: o arquivo não existe mais; a reversão não volta o caminho obrigatório.';
  END IF;

  DROP FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text);
  DROP FUNCTION dz23_private.f6_service_order_media_due(text, text, date, integer);
  DROP FUNCTION dz23_private.f6_service_order_media_assert(text, text, date);
  DROP FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date);

  -- O corpo da 20261213000350 (sem a exceção do expurgo).
  EXECUTE $guard_sql$
CREATE OR REPLACE FUNCTION dz23_private.f5_service_order_attachment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $attachment$
DECLARE
  v_editable constant text[] := ARRAY['aberta', 'agendada', 'em_execucao'];
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DOCUMENT_UNDER_LEGAL_RETENTION' USING ERRCODE = '42501', HINT = 'DZ23_DOCUMENT_UNDER_LEGAL_RETENTION',
      DETAIL = 'Anexo da ordem de serviço (classe de guarda ordem_servico) não é apagado.';
  END IF;
  SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.service_order_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL
       OR (NEW.kind = 'foto' AND (v_status IS NULL OR NOT (v_status = ANY (v_editable))))
       OR (NEW.kind = 'assinatura' AND v_status IS DISTINCT FROM 'aguardando_aceite') THEN
      RAISE EXCEPTION 'SERVICE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE',
        DETAIL = 'Foto só até a execução; o traço do aceite só em aguardando aceite.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.service_order_id IS DISTINCT FROM OLD.service_order_id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
     OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.object_key IS DISTINCT FROM OLD.object_key
     OR NEW.retention_class IS DISTINCT FROM OLD.retention_class OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL THEN
    RAISE EXCEPTION 'SERVICE_ORDER_ATTACHMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_ATTACHMENT_IMMUTABLE',
      DETAIL = 'O anexo só muda para marcar a remoção, uma vez.';
  END IF;
  IF OLD.kind <> 'foto' OR v_status IS NULL OR NOT (v_status = ANY (v_editable))
     OR EXISTS (SELECT 1 FROM public.service_order_acceptances AS a
                 WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.service_order_id = NEW.service_order_id) THEN
    RAISE EXCEPTION 'DOCUMENT_UNDER_LEGAL_RETENTION' USING ERRCODE = '23514', HINT = 'DZ23_DOCUMENT_UNDER_LEGAL_RETENTION',
      DETAIL = 'A foto está sob guarda (ordem de serviço fora da edição ou com aceite).';
  END IF;
  RETURN NEW;
END;
$attachment$
$guard_sql$;
  ALTER FUNCTION dz23_private.f5_service_order_attachment_guard() OWNER TO dz23_migrator;
  REVOKE ALL ON FUNCTION dz23_private.f5_service_order_attachment_guard() FROM PUBLIC;

  ALTER TABLE public.service_order_attachments DROP CONSTRAINT service_order_attachments_purged_check;
  ALTER TABLE public.service_order_attachments DROP CONSTRAINT service_order_attachments_object_check;
  ALTER TABLE public.service_order_attachments ALTER COLUMN object_key SET NOT NULL;
  ALTER TABLE public.service_order_attachments
    ADD CONSTRAINT service_order_attachments_object_check CHECK ((pg_catalog.char_length(object_key) BETWEEN 1 AND 512) AND (pg_catalog.left(object_key, 15) = 'service-orders/'::text));
  ALTER TABLE public.service_order_attachments DROP COLUMN purged_by;
  ALTER TABLE public.service_order_attachments DROP COLUMN purged_at;

  IF pg_catalog.strpos((SELECT f.prosrc FROM pg_catalog.pg_proc AS f WHERE f.oid = 'dz23_private.f5_service_order_attachment_guard()'::pg_catalog.regprocedure),
                       'dz23.f6_os_media_purge') > 0
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS f JOIN pg_catalog.pg_namespace AS n ON n.oid = f.pronamespace
                 WHERE n.nspname = 'dz23_private' AND f.proname LIKE 'f6\_service\_order\_media\_%') THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_DOWN_CHECK';
  END IF;
END
$f6expurgoos_down$;

SET LOCAL search_path TO DEFAULT;
