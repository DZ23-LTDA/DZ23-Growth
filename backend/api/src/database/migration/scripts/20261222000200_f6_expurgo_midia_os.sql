-- FIX-PEND-88 (decisão da dona de 22/12/2026, PEND-85 e PEND-88; CDC art. 27; LGPD art. 7º, VI e art. 16): o traço da assinatura e
-- as fotos da ordem de serviço ficam guardados por 5 anos depois do FECHAMENTO da OS — mesmo depois de anonimizados o nome e o
-- documento de quem aceitou — e são apagados DE VERDADE no fim desse prazo, pela rotina `expurgo-midia-os` do worker de operações:
-- o objeto no armazenamento (a rotina) e a referência a ele no banco (esta migração). Até o prazo vencer nada muda (a anonimização do
-- titular continua trocando só nome e documento). Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Fechamento da OS = o instante da ÚLTIMA passagem para concluída, faturada ou cancelada (linha do tempo service_order_events,
-- to_status), com a OS ainda num desses estados. Prazo = a data desse instante NO FUSO DA EMPRESA (public.companies.timezone) + 5 anos
-- (29/02 → 28/02); vence no próprio dia. Trava: processo registrado em privacy_legal_holds para o cliente da OS (em aberto) → não
-- vence. OS sem passagem registrada (dado legado) → não vence (falha fechada).
--
--   1. public.service_order_attachments ganha purged_at e purged_by (quem/quando a referência foi apagada) e object_key passa a
--      aceitar NULO, só junto com purged_at (CHECK service_order_attachments_object_check refeito). A linha fica (id, tipo, tamanho e
--      SHA-256 do que existiu: prova de que o arquivo foi destruído e de qual era); o caminho do objeto some.
--   2. dz23_private.f5_service_order_attachment_guard(): o texto da 20261213000350 com UMA exceção no início — só dentro da função de
--      expurgo (papel dz23_migrator + chave local `dz23.f6_os_media_purge` = 'on') a linha muda, e só object_key → NULO com purged_at e
--      purged_by preenchidos, uma vez; o resto do gatilho também recusa mexer em purged_at/purged_by e inserir linha já expurgada.
--   3. dz23_private.f6_service_order_media_candidates(inquilino, empresa, hoje) — SECURITY INVOKER, interna (sem EXECUTE para o app):
--      a regra do prazo, num lugar só.
--   4. dz23_private.f6_service_order_media_due(inquilino, empresa, hoje, lote) — SECURITY DEFINER, só leitura: os anexos vencidos
--      (id, OS, tipo, caminho do objeto, fechamento, prazo), em ordem de prazo e id.
--   5. dz23_private.f6_service_order_media_purge(inquilino, empresa, anexo, hoje, ator) — SECURITY DEFINER: confere de novo o prazo
--      e apaga a referência (object_key → NULO). Devolve false se o anexo não estiver vencido (nada muda).
-- 4 e 5 conferem: a empresa é a da transação (dz23.tenant_id/dz23.company_id) e "hoje" não passa do hoje REAL da empresa (a rotina
-- pode atrasar, nunca adiantar). EXECUTE só para dz23_app. O app continua sem UPDATE em object_key, purged_at e purged_by.
--
-- lock_timeout curto: ALTER TABLE pega trava exclusiva rápida na tabela de anexos; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261222000200_f6_expurgo_midia_os.sql (recusa se alguma referência já foi apagada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6expurgoos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.service_order_attachments') IS NULL
     OR pg_catalog.to_regclass('public.service_order_events') IS NULL
     OR pg_catalog.to_regclass('public.privacy_legal_holds') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_service_order_attachment_guard()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.companies'::pg_catalog.regclass AND attname = 'timezone' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261203001799 (fuso da empresa), a 20261203001800 (travas) e a 20261213000350 (ordens de serviço).';
  END IF;
END
$f6expurgoos_role$;

-- 1. Referência apagada: purged_at/purged_by; object_key nulo só junto com purged_at --------------------------------------------
ALTER TABLE public.service_order_attachments
  ADD COLUMN purged_at timestamp with time zone,
  ADD COLUMN purged_by text;
ALTER TABLE public.service_order_attachments ALTER COLUMN object_key DROP NOT NULL;
ALTER TABLE public.service_order_attachments DROP CONSTRAINT service_order_attachments_object_check;
ALTER TABLE public.service_order_attachments
  ADD CONSTRAINT service_order_attachments_object_check CHECK (
    ((object_key IS NOT NULL) AND (purged_at IS NULL) AND (pg_catalog.char_length(object_key) BETWEEN 1 AND 512)
      AND (pg_catalog.left(object_key, 15) = 'service-orders/'::text))
    OR ((object_key IS NULL) AND (purged_at IS NOT NULL))),
  ADD CONSTRAINT service_order_attachments_purged_check CHECK (((purged_at IS NULL) = (purged_by IS NULL))
    AND ((purged_by IS NULL) OR (pg_catalog.char_length(purged_by) BETWEEN 1 AND 200)));

COMMENT ON COLUMN public.service_order_attachments.purged_at IS
  'FIX-PEND-88: quando o arquivo (traço ou foto) foi apagado do armazenamento ao fim da guarda (5 anos depois do fechamento da OS, no fuso da empresa) e a referência (object_key) zerada. A linha fica como prova do que existiu (id, tipo, tamanho, SHA-256).';
COMMENT ON COLUMN public.service_order_attachments.purged_by IS
  'FIX-PEND-88: quem apagou ao fim da guarda (a rotina, sistema:expurgo-midia-os).';

-- 2. Gatilho do anexo: o texto da 000350 + a exceção do expurgo --------------------------------------------------------------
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
  -- FIX-PEND-88: só a função de expurgo ao fim da guarda (dono dz23_migrator, chave local ligada) apaga a referência ao arquivo:
  -- object_key → nulo com purged_at/purged_by, uma vez; nenhuma outra coluna muda.
  IF TG_OP = 'UPDATE' AND CURRENT_USER = 'dz23_migrator'
     AND COALESCE(pg_catalog.current_setting('dz23.f6_os_media_purge', true), '') = 'on'
     AND OLD.purged_at IS NULL AND OLD.object_key IS NOT NULL
     AND NEW.purged_at IS NOT NULL AND NEW.purged_by IS NOT NULL AND NEW.object_key IS NULL
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['object_key', 'purged_at', 'purged_by']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['object_key', 'purged_at', 'purged_by']) THEN
    RETURN NEW;
  END IF;
  SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.service_order_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL OR NEW.purged_at IS NOT NULL OR NEW.purged_by IS NOT NULL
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.purged_at IS DISTINCT FROM OLD.purged_at OR NEW.purged_by IS DISTINCT FROM OLD.purged_by
     OR OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL THEN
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
$attachment$;
ALTER FUNCTION dz23_private.f5_service_order_attachment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_attachment_guard() FROM PUBLIC;

-- 3. A regra do prazo (interna; quem chama é o dono, pelas funções abaixo) -----------------------------------------------------
CREATE FUNCTION dz23_private.f6_service_order_media_candidates(p_tenant_id text, p_company_id text, p_today date)
    RETURNS TABLE (attachment_id uuid, service_order_id uuid, kind text, object_key text, closed_at timestamp with time zone, due_on date)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $candidates$
  WITH zone AS (
    SELECT c.timezone AS tz FROM public.companies AS c WHERE c.tenant_id = p_tenant_id AND c.id::text = p_company_id
  ), closed AS (
    SELECT o.id, o.customer_party_id, pg_catalog.max(e.occurred_at) AS closed_at
      FROM public.service_orders AS o
      JOIN public.service_order_events AS e
        ON e.tenant_id = o.tenant_id AND e.company_id = o.company_id AND e.service_order_id = o.id
       AND e.to_status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])
     WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
       AND o.status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])
     GROUP BY o.id, o.customer_party_id
  )
  SELECT a.id, a.service_order_id, a.kind, a.object_key, closed.closed_at,
         ((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(years => 5))::date AS due_on
    FROM public.service_order_attachments AS a
    JOIN closed ON closed.id = a.service_order_id
    CROSS JOIN zone
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id
     AND a.purged_at IS NULL
     AND ((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(years => 5))::date <= p_today
     AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                      WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id
                        AND h.party_id = closed.customer_party_id AND h.released_at IS NULL);
$candidates$;
ALTER FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date) FROM PUBLIC;

-- Conferências comuns: empresa da transação e "hoje" que não passa do hoje real da empresa ------------------------------------
CREATE FUNCTION dz23_private.f6_service_order_media_assert(p_tenant_id text, p_company_id text, p_today date) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $assert$
DECLARE
  v_tz text;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_today IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'O expurgo da mídia da OS só vale para a empresa da transação.';
  END IF;
  SELECT c.timezone INTO v_tz FROM public.companies AS c WHERE c.tenant_id = p_tenant_id AND c.id::text = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501', DETAIL = 'Empresa não encontrada.';
  END IF;
  IF p_today > (pg_catalog.now() AT TIME ZONE v_tz)::date THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_FUTURE_DATE' USING ERRCODE = '22023',
      DETAIL = 'O dia do expurgo não passa do hoje da empresa (a rotina pode atrasar, nunca adiantar).';
  END IF;
END;
$assert$;
ALTER FUNCTION dz23_private.f6_service_order_media_assert(text, text, date) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_assert(text, text, date) FROM PUBLIC;

-- 4. Os anexos vencidos (só leitura) --------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f6_service_order_media_due(p_tenant_id text, p_company_id text, p_today date, p_limit integer)
    RETURNS TABLE (attachment_id uuid, service_order_id uuid, kind text, object_key text, closed_at timestamp with time zone, due_on date)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $due$
BEGIN
  PERFORM dz23_private.f6_service_order_media_assert(p_tenant_id, p_company_id, p_today);
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_LIMIT' USING ERRCODE = '22023', DETAIL = 'Lote de 1 a 1000.';
  END IF;
  RETURN QUERY
    SELECT c.attachment_id, c.service_order_id, c.kind, c.object_key, c.closed_at, c.due_on
      FROM dz23_private.f6_service_order_media_candidates(p_tenant_id, p_company_id, p_today) AS c
     ORDER BY c.due_on, c.attachment_id
     LIMIT p_limit;
END;
$due$;
ALTER FUNCTION dz23_private.f6_service_order_media_due(text, text, date, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_due(text, text, date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f6_service_order_media_due(text, text, date, integer) TO dz23_app;

-- 5. Apaga a referência de UM anexo vencido (o objeto já foi apagado do armazenamento pela rotina) ------------------------------
CREATE FUNCTION dz23_private.f6_service_order_media_purge(p_tenant_id text, p_company_id text, p_attachment_id uuid, p_today date, p_actor text)
    RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_count integer;
BEGIN
  PERFORM dz23_private.f6_service_order_media_assert(p_tenant_id, p_company_id, p_today);
  IF p_attachment_id IS NULL OR p_actor IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_INVALID' USING ERRCODE = '22023', DETAIL = 'Anexo e ator obrigatórios.';
  END IF;
  PERFORM 1 FROM public.service_order_attachments AS a
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.id = p_attachment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_NOT_FOUND' USING ERRCODE = '42704', DETAIL = 'Anexo não encontrado nesta empresa.';
  END IF;
  PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', 'on', true);
  UPDATE public.service_order_attachments AS a
     SET object_key = NULL, purged_at = pg_catalog.now(), purged_by = pg_catalog.btrim(p_actor)
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.id = p_attachment_id
     AND a.id IN (SELECT c.attachment_id FROM dz23_private.f6_service_order_media_candidates(p_tenant_id, p_company_id, p_today) AS c);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', '', true);
  RETURN v_count = 1;
END;
$purge$;
ALTER FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text) TO dz23_app;

-- Conferência final (falha fechada) -------------------------------------------------------------------------------------
DO $f6expurgoos_check$
DECLARE
  v_fn record;
BEGIN
  IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.service_order_attachments'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_CHECK:rls';
  END IF;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.service_order_attachments', 'object_key', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_attachments', 'purged_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_attachments', 'purged_by', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.service_order_attachments', 'DELETE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.service_order_attachments', 'purged_at', 'SELECT') THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_CHECK:privilegios';
  END IF;
  FOR v_fn IN
    SELECT f.oid, f.proname, f.prosecdef, f.proowner, f.proconfig, f.proacl
      FROM pg_catalog.pg_proc AS f JOIN pg_catalog.pg_namespace AS n ON n.oid = f.pronamespace
     WHERE n.nspname = 'dz23_private'
       AND f.proname = ANY (ARRAY['f5_service_order_attachment_guard', 'f6_service_order_media_candidates', 'f6_service_order_media_assert',
                                  'f6_service_order_media_due', 'f6_service_order_media_purge'])
  LOOP
    IF v_fn.proowner <> (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator')
       OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
       OR v_fn.prosecdef IS DISTINCT FROM (v_fn.proname = ANY (ARRAY['f6_service_order_media_assert', 'f6_service_order_media_due', 'f6_service_order_media_purge']))
       OR pg_catalog.has_function_privilege('public', v_fn.oid, 'EXECUTE')
       OR (pg_catalog.has_function_privilege('dz23_app', v_fn.oid, 'EXECUTE')
           IS DISTINCT FROM (v_fn.proname = ANY (ARRAY['f6_service_order_media_due', 'f6_service_order_media_purge']))) THEN
      RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_CHECK:funcao:%', v_fn.proname;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS f JOIN pg_catalog.pg_namespace AS n ON n.oid = f.pronamespace
       WHERE n.nspname = 'dz23_private' AND f.proname LIKE 'f6\_service\_order\_media\_%') <> 4 THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_CHECK:funcoes';
  END IF;
  IF pg_catalog.strpos((SELECT f.prosrc FROM pg_catalog.pg_proc AS f WHERE f.oid = 'dz23_private.f5_service_order_attachment_guard()'::pg_catalog.regprocedure),
                       'dz23.f6_os_media_purge') = 0 THEN
    RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_CHECK:gatilho';
  END IF;
END
$f6expurgoos_check$;

SET LOCAL search_path TO DEFAULT;
