-- F4-L1: corte do caminho fiscal ANTIGO (payload cru montado no navegador e mandado à Focus por /api/fiscal/documents).
-- REQ-F4-031, REQ-F4-050, REQ-F4-070, REQ-F4-120 (adendo DEC-69 §5). Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Não apaga nem muda nenhuma nota: as linhas antigas (model_version 1) ficam como estão.
--
-- 1. Gatilho trg_fiscal_documents_l1_cut (BEFORE INSERT em public.fiscal_documents), função
--    dz23_private.f4_fiscal_document_l1_cut() — a partir do corte, nota NOVA só pelo caminho v2:
--    - model_version diferente de 2 (o caminho antigo, que gravava sem origem nem cálculo) → FISCAL_LEGACY_WRITE_CLOSED
--      (42501), para todo papel, inclusive o migrador;
--    - sem origin_kind, origin_id ou calculation_id → FISCAL_DOCUMENT_ORIGIN_REQUIRED (23514). Vale para TODOS os modelos:
--      os que não têm imposto destacado (MDF-e e DC-e) gravam o cálculo do motor SEM imposto (fiscal/manifest/mdfe-composer.ts
--      e fiscal/dce/dce-composer.ts: snapshot com versão do motor e regra de arredondamento, sem linha de imposto) — é o
--      registro de que a nota saiu do motor e não de digitação;
--    - regra EXPLÍCITA por modelo (uma linha WHEN por modelo com motor; o teste estático compara com o catálogo
--      backend/shared/src/fiscal-document-models.ts): a origem tem de ser uma das que o caminho v2 usa para o modelo
--      (venda, contrato, PDV e manual nas notas de produto/serviço; devolução e complementar só na NF-e; prestação de
--      transporte no CT-e, CT-e OS e CT-e Simplificado; manifesto no MDF-e; declaração de conteúdo na DC-e; ciclo do
--      contrato na NFCom e na NFGas) → FISCAL_DOCUMENT_ORIGIN_MISMATCH (23514).
--    O nome do gatilho ordena ANTES de trg_fiscal_documents_v2_guard (os BEFORE rodam em ordem alfabética): ele vê a linha
--    como veio, antes do carimbo do caminho antigo ('manual'/'legado:<id>'). O gatilho de guarda vigente
--    (dz23_private.f4_fiscal_document_guard, texto da 20261210001320) NÃO é tocado: atualizar nota antiga (reconsulta pela
--    leitura antiga) continua passando por ele como antes; só a INSERÇÃO pelo caminho antigo fecha.
-- 2. Relatório das notas antigas (public.legacy_migration_reports, migration '20261210001430', uma linha por empresa que
--    tem nota antiga): total, quantas por estado canônico e por modelo, e a lista das que ainda dependem de reconsulta
--    (estado pendente ou incerto), só id, modelo, estado e status cru — sem dado pessoal. As notas antigas continuam
--    marcadas legacy como desde a 20261210000550: model_version = 1, origin_kind 'manual', origin_id 'legado:<id>'.
-- Conferência final (falha fechada): gatilho ligado e BEFORE INSERT, função do migrador sem SECURITY DEFINER, search_path
-- fixo e fora do PUBLIC, gatilho de guarda ainda ligado, e o dono de TODA função SECURITY DEFINER dos esquemas da aplicação.
-- lock_timeout curto (CREATE TRIGGER pega trava em fiscal_documents por instantes).
-- Reversão manual: scripts/down/20261210001430_f4_corte_fiscal_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4l1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.legacy_migration_reports'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_document_guard()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_documents'::pg_catalog.regclass
                     AND attname = 'provider_request' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_document_guard() e fiscal_documents.provider_request'
      USING HINT = 'As migrações até a 20261210001320 precisam estar aplicadas.';
  END IF;
END
$f4l1_role$;

-- 1. Gatilho do corte ----------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_fiscal_document_l1_cut() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $cut$
DECLARE
  v_origins text[];
BEGIN
  IF NEW.model_version IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FISCAL_LEGACY_WRITE_CLOSED' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_LEGACY_WRITE_CLOSED',
      DETAIL = 'O caminho fiscal antigo (payload cru mandado à Focus) foi cortado na F4-L1: nota nova só pela rota /api/fiscal/v2/documents. As notas antigas continuam lidas como estão.';
  END IF;
  IF NEW.origin_kind IS NULL OR NEW.origin_id IS NULL OR NEW.calculation_id IS NULL THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_ORIGIN_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DOCUMENT_ORIGIN_REQUIRED',
      DETAIL = 'Nota nova nasce de uma operação de origem (origin_kind, origin_id) e do cálculo do motor (calculation_id), inclusive MDF-e e DC-e, que gravam o cálculo sem imposto.';
  END IF;
  -- Uma linha por modelo com motor (o teste estático compara com FISCAL_MODEL_INFO).
  v_origins := CASE NEW.type
    WHEN 'nfe' THEN ARRAY['venda', 'contrato_ciclo', 'pdv', 'manual', 'devolucao', 'complementar']
    WHEN 'nfce' THEN ARRAY['venda', 'contrato_ciclo', 'pdv', 'manual']
    WHEN 'nfse' THEN ARRAY['venda', 'contrato_ciclo', 'pdv', 'manual']
    WHEN 'nfse_nacional' THEN ARRAY['venda', 'contrato_ciclo', 'pdv', 'manual']
    WHEN 'cte' THEN ARRAY['prestacao_transporte']
    WHEN 'cteos' THEN ARRAY['prestacao_transporte']
    WHEN 'cte_simplificado' THEN ARRAY['prestacao_transporte']
    WHEN 'mdfe' THEN ARRAY['manifesto']
    WHEN 'dce' THEN ARRAY['declaracao_conteudo']
    WHEN 'nfcom' THEN ARRAY['contrato_ciclo']
    WHEN 'nfgas' THEN ARRAY['contrato_ciclo']
  END;
  IF v_origins IS NULL OR NOT (NEW.origin_kind = ANY (v_origins)) THEN
    RAISE EXCEPTION 'FISCAL_DOCUMENT_ORIGIN_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DOCUMENT_ORIGIN_MISMATCH',
      DETAIL = pg_catalog.format('Nota %s não nasce de origem %s (aceitas: %s).', NEW.type, NEW.origin_kind,
        COALESCE(pg_catalog.array_to_string(v_origins, ', '), 'nenhuma'));
  END IF;
  RETURN NEW;
END;
$cut$;
ALTER FUNCTION dz23_private.f4_fiscal_document_l1_cut() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_l1_cut() FROM PUBLIC;
COMMENT ON FUNCTION dz23_private.f4_fiscal_document_l1_cut() IS
  'F4-L1: a partir do corte, fiscal_documents só recebe nota v2 com origem e cálculo do motor, com a origem do modelo. Nota antiga (model_version 1) não é mais inserida; as existentes ficam como estão.';

CREATE TRIGGER trg_fiscal_documents_l1_cut BEFORE INSERT ON public.fiscal_documents
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_document_l1_cut();

-- 2. Relatório das notas antigas -------------------------------------------------------------------------------------------
-- RLS forçado em fiscal_documents: o migrador lê pela política fiscal_documents_migrator (USING true).
INSERT INTO public.legacy_migration_reports (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings, created_by, updated_by)
SELECT d.tenant_id::text, d.company_id::text, '20261210001430',
       pg_catalog.jsonb_build_object('total', pg_catalog.count(*),
         'porEstado', COALESCE((SELECT pg_catalog.jsonb_object_agg(s.canonical_status, s.quantity)
                                  FROM (SELECT x.canonical_status, pg_catalog.count(*) AS quantity FROM public.fiscal_documents AS x
                                         WHERE x.tenant_id = d.tenant_id AND x.company_id = d.company_id AND x.model_version = 1
                                         GROUP BY x.canonical_status) AS s), '{}'::jsonb),
         'porModelo', COALESCE((SELECT pg_catalog.jsonb_object_agg(s.type, s.quantity)
                                  FROM (SELECT x.type, pg_catalog.count(*) AS quantity FROM public.fiscal_documents AS x
                                         WHERE x.tenant_id = d.tenant_id AND x.company_id = d.company_id AND x.model_version = 1
                                         GROUP BY x.type) AS s), '{}'::jsonb)),
       '[]'::jsonb, 0,
       COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('documentId', d.id::text, 'modelo', d.type, 'estado', d.canonical_status,
         'providerStatus', pg_catalog.left(d.provider_status, 100),
         'motivo', 'Nota antiga ainda sem desfecho: reconsulte pela leitura antiga (POST /api/fiscal/documents/:id/refresh) ou confira na autoridade.'))
         FILTER (WHERE d.canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente'])),
         '[]'::jsonb),
       'system:migracao-f4-l1', 'system:migracao-f4-l1'
  FROM public.fiscal_documents AS d
 WHERE d.model_version = 1
 GROUP BY d.tenant_id, d.company_id
ON CONFLICT (tenant_id, company_id, migration) DO NOTHING;

-- Conferência final (falha fechada) ----------------------------------------------------------------------------------------
DO $f4l1_check$
DECLARE
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.fiscal_documents'::pg_catalog.regclass AND t.tgname = 'trg_fiscal_documents_l1_cut'
                    AND NOT t.tgisinternal AND t.tgenabled = 'O'
                    AND t.tgfoid = 'dz23_private.f4_fiscal_document_l1_cut()'::pg_catalog.regprocedure
                    -- BEFORE (2) + ROW (1) + INSERT (4), sem UPDATE/DELETE/TRUNCATE.
                    AND t.tgtype = 7) THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_CHECK:gatilho';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.fiscal_documents'::pg_catalog.regclass AND t.tgname = 'trg_fiscal_documents_v2_guard'
                    AND NOT t.tgisinternal AND t.tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_CHECK:gatilho_de_guarda';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
              WHERE p.oid = 'dz23_private.f4_fiscal_document_l1_cut()'::pg_catalog.regprocedure
                AND (p.prosecdef OR pg_catalog.pg_get_userbyid(p.proowner) <> 'dz23_migrator' OR p.proconfig IS NULL
                     OR NOT ('search_path=pg_catalog' = ANY (p.proconfig)))) THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f4_fiscal_document_l1_cut()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_CHECK:funcao_publica';
  END IF;
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND pg_catalog.pg_get_userbyid(p.proowner) <> 'dz23_migrator'
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_CHECK:security_definer_owner:%', v_name;
  END IF;
END
$f4l1_check$;

SET LOCAL search_path TO DEFAULT;
