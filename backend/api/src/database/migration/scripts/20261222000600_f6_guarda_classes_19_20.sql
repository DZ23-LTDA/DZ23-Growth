-- FIX-GUARDA-19 (ruling R-F6-20; TRIAGEM-W3, achados #2 e #23; PEND-85, PEND-88 e PEND-94). Migração para a frente; roda na
-- transação do motor, como dz23_migrator.
--
--   1. Matriz de guarda (public.privacy_retention_policies, só-inserção: versão nova = linha nova; nada existente muda):
--        - classe 19 `ordem_servico` VERSÃO 2: fotos e traço da assinatura, 60 meses (5 anos) depois do fechamento da OS. A versão 1
--          (`indeterminado`) fica como histórico;
--        - classe 20 `exportacao_relatorio` versão 1: arquivo de exportação de relatório, 7 dias depois de gerado.
--      Os MESMOS valores de backend/api/src/privacy/retention/retention-policy.ts (f3-guarda.integration.test.ts e
--      f6-guarda-classes-19-20*.test.ts provam).
--   2. dz23_private.f6_service_order_media_candidates (a regra do expurgo da mídia da OS, 20261222000200): o prazo deixa de ser um
--      "5 anos" escrito na função e passa a ser o da política VIGENTE da classe 19 na tabela. Mesmo resultado de hoje (60 meses = 5
--      anos, 29/02 → 28/02). Se a classe voltar a `indeterminado` ou passar a uma regra que não é de meses, nada vence (falha
--      fechada). O resto (fechamento, fuso da empresa, trava de processo) é o texto da 20261222000200.
--   3. dz23_private.f6_service_order_media_purge: purged_by passa a ser SEMPRE a constante da rotina (sistema:expurgo-midia-os).
--      Antes, o texto livre de quem chamava ia para a coluna. A assinatura continua a mesma (p_actor) para o app já implantado, que
--      sempre mandou essa constante: qualquer outro valor é recusado (SERVICE_ORDER_MEDIA_PURGE_ACTOR) e nada muda.
--
-- Último dia: a data do prazo é a mesma nos dois lados. A rotina da mídia apaga NO próprio dia (due_on <= hoje, FIX-PEND-88); o
-- expurgo genérico da F3 só no dia seguinte. A classe 20 conta em horas a partir de finished_at (expires_at, gravado pela API).
--
-- lock_timeout curto: a tabela tem poucas linhas. Reversão manual: scripts/down/20261222000600_f6_guarda_classes_19_20.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6guarda_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f6_service_order_media_candidates(text, text, date)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f6_service_order_media_purge(text, text, uuid, date, text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico' AND p.version = 1) THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261213000360 (classe 19 v1) e a 20261222000200 (expurgo da mídia da OS).';
  END IF;
  -- (Tabela de política global, sem RLS: checagem de esquema, não de dado da empresa.)
  PERFORM 1 FROM public.privacy_retention_policies AS p
    WHERE (p.class_number = 19 AND p.version >= 2) OR p.class_number = 20 OR p.policy_class = 'exportacao_relatorio';
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_ALREADY_SEEDED'
      USING HINT = 'A classe 19 já tem versão 2 ou a classe 20 já existe; nova versão é linha nova numa migração própria.';
  END IF;
END
$f6guarda_role$;

-- 1. Semente (os MESMOS valores de retention-policy.ts) --------------------------------------------------------------------------
INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
VALUES
  ('ordem_servico', 19, 2, 'Ordem de serviço (fotos e traço da assinatura do cliente)', 'fechamento_da_os', 'meses', 60, false, true, 'LGPD arts. 7º, VI, e 16; CDC art. 27 — fotos e traço da assinatura da OS: 5 anos depois do fechamento, na data da empresa, mesmo com o aceite anonimizado (decisão da dona, PEND-85 e PEND-88; a validar com advogado); depois o arquivo é apagado. A OS, o aceite e a linha do tempo não expiram', 'eliminar_arquivo', 'proposta_tecnica', true, 'migracao:20261222000600'),
  ('exportacao_relatorio', 20, 1, 'Exportação de relatório (arquivo transitório)', 'geracao_do_arquivo', 'dias', 7, false, false, 'LGPD arts. 6º, III, e 16 — arquivo de exportação de relatório: 7 dias depois de gerado (proposta técnica, PEND-94, a validar), sem obrigação própria de guarda; depois o arquivo é apagado e ficam só o pedido e a trilha, sem o conteúdo', 'eliminar_arquivo', 'proposta_tecnica', true, 'migracao:20261222000600');

-- 2. Prazo do expurgo da mídia da OS: o da política vigente da classe 19 ----------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f6_service_order_media_candidates(p_tenant_id text, p_company_id text, p_today date)
    RETURNS TABLE (attachment_id uuid, service_order_id uuid, kind text, object_key text, closed_at timestamp with time zone, due_on date)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $candidates$
  WITH policy AS (
    SELECT p.rule, p.amount FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico' ORDER BY p.version DESC LIMIT 1
  ), zone AS (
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
         ((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(months => policy.amount))::date AS due_on
    FROM public.service_order_attachments AS a
    JOIN closed ON closed.id = a.service_order_id
    CROSS JOIN zone
    CROSS JOIN policy
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id
     AND a.purged_at IS NULL
     AND policy.rule = 'meses'
     AND ((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(months => policy.amount))::date <= p_today
     AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                      WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id
                        AND h.party_id = closed.customer_party_id AND h.released_at IS NULL);
$candidates$;
ALTER FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date) FROM PUBLIC;

-- 3. Autor do expurgo: constante da rotina, nunca o texto de quem chama ------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f6_service_order_media_purge(p_tenant_id text, p_company_id text, p_attachment_id uuid, p_today date, p_actor text)
    RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  -- O autor é o da rotina (MEDIA_RETENTION_SYSTEM_ACTOR, media-retention.job.ts); p_actor só é conferido, nunca gravado.
  v_actor constant text := 'sistema:expurgo-midia-os';
  v_count integer;
BEGIN
  PERFORM dz23_private.f6_service_order_media_assert(p_tenant_id, p_company_id, p_today);
  IF p_actor IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_ACTOR' USING ERRCODE = '42501',
      DETAIL = 'O expurgo da mídia da OS é só da rotina expurgo-midia-os; quem chama não escolhe o autor.';
  END IF;
  IF p_attachment_id IS NULL THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_INVALID' USING ERRCODE = '22023', DETAIL = 'Anexo obrigatório.';
  END IF;
  PERFORM 1 FROM public.service_order_attachments AS a
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.id = p_attachment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_NOT_FOUND' USING ERRCODE = '42704', DETAIL = 'Anexo não encontrado nesta empresa.';
  END IF;
  PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', 'on', true);
  UPDATE public.service_order_attachments AS a
     SET object_key = NULL, purged_at = pg_catalog.now(), purged_by = v_actor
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
DO $f6guarda_check$
DECLARE
  v_fn record;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM public.privacy_retention_policies AS p
       WHERE p.a_validar AND p.validated_at IS NULL
         AND ((p.policy_class = 'ordem_servico' AND p.class_number = 19 AND p.version = 2 AND p.rule = 'meses' AND p.amount = 60 AND p.extended_hold)
           OR (p.policy_class = 'exportacao_relatorio' AND p.class_number = 20 AND p.version = 1 AND p.rule = 'dias' AND p.amount = 7 AND NOT p.extended_hold))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_CHECK:semente';
  END IF;
  PERFORM 1 FROM public.privacy_retention_policies AS p
    WHERE p.policy_class = 'ordem_servico' AND p.version = 1 AND p.rule = 'indeterminado' AND p.amount IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_CHECK:v1';
  END IF;
  IF dz23_private.privacy_retention_until('ordem_servico', DATE '2020-03-10') IS DISTINCT FROM DATE '2025-03-10'
     OR dz23_private.privacy_retention_until('ordem_servico', DATE '2020-02-29') IS DISTINCT FROM DATE '2025-02-28'
     OR dz23_private.privacy_retention_until('ordem_servico', DATE '2020-03-10', NULL, true) IS NOT NULL
     OR dz23_private.privacy_retention_until('exportacao_relatorio', DATE '2026-12-28') IS DISTINCT FROM DATE '2027-01-04'
     OR dz23_private.privacy_retention_until('titulo', DATE '2020-06-15') IS DISTINCT FROM DATE '2025-12-31' THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_CHECK:prazo';
  END IF;
  FOR v_fn IN
    SELECT f.oid, f.proname, f.prosecdef, f.proowner, f.proconfig
      FROM pg_catalog.pg_proc AS f JOIN pg_catalog.pg_namespace AS n ON n.oid = f.pronamespace
     WHERE n.nspname = 'dz23_private' AND f.proname = ANY (ARRAY['f6_service_order_media_candidates', 'f6_service_order_media_purge'])
  LOOP
    IF v_fn.proowner <> (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator')
       OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
       OR v_fn.prosecdef IS DISTINCT FROM (v_fn.proname = 'f6_service_order_media_purge')
       OR pg_catalog.has_function_privilege('public', v_fn.oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('dz23_app', v_fn.oid, 'EXECUTE') IS DISTINCT FROM (v_fn.proname = 'f6_service_order_media_purge') THEN
      RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_CHECK:funcao:%', v_fn.proname;
    END IF;
  END LOOP;
  IF pg_catalog.strpos((SELECT f.prosrc FROM pg_catalog.pg_proc AS f
        WHERE f.oid = 'dz23_private.f6_service_order_media_candidates(text, text, date)'::pg_catalog.regprocedure), 'public.privacy_retention_policies') = 0
     OR pg_catalog.strpos((SELECT f.prosrc FROM pg_catalog.pg_proc AS f
        WHERE f.oid = 'dz23_private.f6_service_order_media_purge(text, text, uuid, date, text)'::pg_catalog.regprocedure), 'purged_by = v_actor') = 0 THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_CHECK:corpo';
  END IF;
END
$f6guarda_check$;

SET LOCAL search_path TO DEFAULT;
