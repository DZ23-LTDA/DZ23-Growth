-- F2-FIX10: a anonimização do titular (F2-H3) alcança a cópia ANTIGA da pessoa em workspace_records.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria 1 função; não altera
-- tabela, não mexe em privilégio de tabela nem em gatilho e não apaga dado.
--
-- Por quê: a E3 (20261202001800) copiou contatos, oportunidades, orçamentos e contratos do legado para
-- o domínio novo com o MESMO id e só marcou o registro antigo (data.__migratedTo); a I3
-- (20261202002600) trancou esses recursos (gatilho trg_workspace_records_moved_resources: só o
-- migrador grava). A anonimização da H3 limpava o domínio novo, mas o nome, o documento, o e-mail e o
-- telefone da pessoa continuavam no JSON antigo, na busca dele (search_text) e no retrato dos eventos
-- de atividade (workspace_activity_events.snapshot, gravado pelo gatilho record_workspace_activity com
-- name/title/contactName).
--
--   dz23_private.privacy_purge_party_legacy_records(tenant, empresa, pessoa) RETURNS jsonb
--     SECURITY DEFINER (dono dz23_migrator, search_path fixo) no padrão da
--     privacy_purge_party_traces da H3: só age quando a empresa passada é a da transação (as mesmas
--     variáveis do RLS) E a pessoa daquela empresa já está anonimizada. Toda leitura e escrita filtra
--     pela empresa explícita. Como roda com o papel do dono, passa pelo gatilho dos recursos movidos
--     do mesmo jeito que a marca __migratedTo da E3 — o gatilho NÃO é aberto para o app: gravação
--     direta do app nesses recursos continua recusada (WORKSPACE_RESOURCE_MOVED).
--
--   Quais linhas antigas são da pessoa (só desta empresa, vivas ou removidas):
--     contacts    → o mesmo id da pessoa (cópia da E3);
--     deals       → data.clientId = pessoa, ou o id de uma oportunidade da pessoa (crm_opportunities);
--     pos-quotes  → data.clientId = pessoa, ou o id de um documento de venda da pessoa;
--     contracts   → data.clientId = pessoa, ou o id de um contrato da pessoa (sales_contracts).
--   (products, pos-commission-rules e pos-commissions não guardam dado do cliente.)
--
--   O que fica em cada uma (lista do que FICA; todo o resto sai — nome, documento, e-mail, telefones,
--   empresa, endereço, observações, tags, eventos, checklist, campos livres, seções do contrato):
--     contacts    → __migratedTo, __demo, type, kind, personType, active; name = nome anonimizado;
--     deals       → __migratedTo, __demo, columnId, columnTitle, stage, status, value, clientId,
--                   probability, priority, owner, productIds; title = "Oportunidade de titular anonimizado";
--     pos-quotes  → __migratedTo, __demo, number, createdAt, validUntil, clientId, vendor, items,
--                   discount, total, status, convertedSaleId (sem clientName nem observações);
--     contracts   → __migratedTo, __demo, clientId, status, startDate, endDate, value, signedAt,
--                   dealId, invoiceId; title = "Contrato de titular anonimizado".
--   A busca acompanha (o gatilho trg_workspace_records_search_text recalcula search_text). A gravação
--   gera um evento de atividade novo, já sem dado pessoal (o retrato lê o JSON limpo).
--
--   Retrato da atividade dessas linhas: name → nome anonimizado; title → o título genérico (oportunidade
--   ou contrato) ou o nome anonimizado; contactName sai. Número, situação e a lista de campos mudados
--   (só nomes de campo) ficam.
--
--   Idempotente: só grava linha cujo valor muda (rodar de novo devolve 0 e 0).
--   Devolve {"legacyRecords": n, "activityEvents": m} (contagens, sem dado pessoal).
--
-- O documento de venda e o contrato do domínio NOVO não mudam aqui (guarda legal da H3, art. 16, I).
--
-- lock_timeout curto: CREATE FUNCTION pega trava rápida; com fila de bloqueio, falha rápido em vez de
-- parar a API. Reversão manual: scripts/down/20261202002700_f2_lgpd_registros_legados.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_legados_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.workspace_activity_events', 'public.parties', 'public.crm_opportunities',
    'public.sales_documents', 'public.sales_contracts', 'public.privacy_subject_requests'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202002600 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.privacy_purge_party_traces(text, text, uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_DEPENDENCY_MISSING:%', 'dz23_private.privacy_purge_party_traces'
      USING HINT = 'A 20261202001700_f2_lgpd_titular.sql (F2-H3) precisa estar aplicada.';
  END IF;
END
$f2_lgpd_legados_role$;

CREATE FUNCTION dz23_private.privacy_purge_party_legacy_records(p_tenant_id text, p_company_id text, p_party_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $legacy$
DECLARE
  v_actor CONSTANT text := 'system:privacidade-titular';
  v_opportunity_title CONSTANT text := 'Oportunidade de titular anonimizado';
  v_contract_title CONSTANT text := 'Contrato de titular anonimizado';
  v_keep_contacts CONSTANT text[] := ARRAY['__migratedTo', '__demo', 'type', 'kind', 'personType', 'active'];
  v_keep_deals CONSTANT text[] := ARRAY['__migratedTo', '__demo', 'columnId', 'columnTitle', 'stage', 'status', 'value', 'clientId',
    'probability', 'priority', 'owner', 'productIds'];
  v_keep_quotes CONSTANT text[] := ARRAY['__migratedTo', '__demo', 'number', 'createdAt', 'validUntil', 'clientId', 'vendor', 'items',
    'discount', 'total', 'status', 'convertedSaleId'];
  v_keep_contracts CONSTANT text[] := ARRAY['__migratedTo', '__demo', 'clientId', 'status', 'startDate', 'endDate', 'value', 'signedAt',
    'dealId', 'invoiceId'];
  v_name text;
  v_ids uuid[];
  cleared_records integer := 0;
  cleared_events integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  SELECT p.name INTO v_name FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada desta empresa tem a cópia antiga limpa.';
  END IF;

  -- As linhas antigas da pessoa nesta empresa (vivas ou removidas).
  SELECT COALESCE(pg_catalog.array_agg(w.id), ARRAY[]::uuid[]) INTO v_ids
    FROM public.workspace_records w
   WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id
     AND w.resource IN ('contacts', 'deals', 'pos-quotes', 'contracts')
     AND ((w.resource = 'contacts' AND w.id = p_party_id)
          OR (w.resource <> 'contacts' AND (
                pg_catalog.lower(pg_catalog.btrim(w.data ->> 'clientId')) = p_party_id::text
                OR (w.resource = 'deals' AND EXISTS (
                      SELECT 1 FROM public.crm_opportunities o
                       WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id AND o.id = w.id AND o.party_id = p_party_id))
                OR (w.resource = 'pos-quotes' AND EXISTS (
                      SELECT 1 FROM public.sales_documents d
                       WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.id = w.id AND d.party_id = p_party_id))
                OR (w.resource = 'contracts' AND EXISTS (
                      SELECT 1 FROM public.sales_contracts c
                       WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.id = w.id AND c.party_id = p_party_id)))));

  -- O JSON antigo fica só com o que não é dado pessoal (lista do que FICA) + nome/título genérico.
  UPDATE public.workspace_records w
     SET data = t.redacted, updated_at = pg_catalog.now(), updated_by = v_actor
    FROM (
      SELECT s.id,
             COALESCE((
               SELECT pg_catalog.jsonb_object_agg(kv.key, kv.value)
                 FROM pg_catalog.jsonb_each(CASE WHEN pg_catalog.jsonb_typeof(s.data) = 'object' THEN s.data ELSE '{}'::jsonb END) AS kv(key, value)
                WHERE kv.key = ANY (CASE s.resource
                                      WHEN 'contacts' THEN v_keep_contacts
                                      WHEN 'deals' THEN v_keep_deals
                                      WHEN 'pos-quotes' THEN v_keep_quotes
                                      ELSE v_keep_contracts END)), '{}'::jsonb)
             || CASE s.resource
                  WHEN 'contacts' THEN pg_catalog.jsonb_build_object('name', v_name)
                  WHEN 'deals' THEN pg_catalog.jsonb_build_object('title', v_opportunity_title)
                  WHEN 'contracts' THEN pg_catalog.jsonb_build_object('title', v_contract_title)
                  ELSE '{}'::jsonb END AS redacted
        FROM public.workspace_records s
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.id = ANY (v_ids)
    ) t
   WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.id = t.id
     AND w.data IS DISTINCT FROM t.redacted;
  GET DIAGNOSTICS cleared_records = ROW_COUNT;

  -- Retrato da atividade dessas linhas (inclusive o evento que a gravação acima acabou de gerar).
  UPDATE public.workspace_activity_events e
     SET snapshot = t.redacted
    FROM (
      SELECT x.id,
             (x.snapshot - 'name' - 'title' - 'contactName')
             || CASE WHEN x.snapshot ? 'name' THEN pg_catalog.jsonb_build_object('name', v_name) ELSE '{}'::jsonb END
             || CASE WHEN x.snapshot ? 'title' THEN pg_catalog.jsonb_build_object('title', CASE x.resource
                                                                                       WHEN 'deals' THEN v_opportunity_title
                                                                                       WHEN 'contracts' THEN v_contract_title
                                                                                       ELSE v_name END)
                     ELSE '{}'::jsonb END AS redacted
        FROM public.workspace_activity_events x
       WHERE x.tenant_id = p_tenant_id AND x.company_id = p_company_id AND x.record_id = ANY (v_ids)
         AND x.resource IN ('contacts', 'deals', 'pos-quotes', 'contracts')
         AND pg_catalog.jsonb_typeof(x.snapshot) = 'object'
    ) t
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.id = t.id
     AND e.snapshot IS DISTINCT FROM t.redacted;
  GET DIAGNOSTICS cleared_events = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object('legacyRecords', cleared_records, 'activityEvents', cleared_events);
END;
$legacy$;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_party_legacy_records(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_party_legacy_records(text, text, uuid) TO dz23_app;

-- Conferência final: SECURITY DEFINER com search_path fixo, sem EXECUTE público, só o app executa
-- (agendador e workers não). Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_lgpd_legados_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)'::pg_catalog.regprocedure
       AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog']
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_FUNCTION_INVALID';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)'::pg_catalog.regprocedure
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_FUNCTION_PUBLIC';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_APP_ACCESS_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_FUNCTION_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$f2_lgpd_legados_check$;

SET LOCAL search_path TO DEFAULT;
