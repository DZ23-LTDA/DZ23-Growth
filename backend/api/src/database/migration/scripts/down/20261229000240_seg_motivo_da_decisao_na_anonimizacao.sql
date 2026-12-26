-- Desfaz a 20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem
-- subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql  COMMIT;
-- Depois apague a linha 20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql de schema_migrations e volte o código de privacy/subject-requests/.
-- As três funções voltam exatamente ao que valia antes. Nenhuma linha muda; o motivo já anonimizado continua anonimizado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segdown$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_MOTIVO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_MOTIVO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql  depois  COMMIT;';
  END IF;
  DROP POLICY pos_offline_sales_app_undecided ON public.pos_offline_sales;
  EXECUTE $segnota_guarda$
CREATE OR REPLACE FUNCTION dz23_private.f5_pos_offline_sales_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $segalc_guard$
DECLARE
  resolution_changed boolean := NEW.state IS DISTINCT FROM OLD.state OR NEW.resolution IS DISTINCT FROM OLD.resolution
    OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by;
  approval_changed boolean := NEW.approval_state IS DISTINCT FROM OLD.approval_state OR NEW.approval_decided_at IS DISTINCT FROM OLD.approval_decided_at
    OR NEW.approval_decided_by IS DISTINCT FROM OLD.approval_decided_by OR NEW.approval_note IS DISTINCT FROM OLD.approval_note;
BEGIN
  -- FIX-O11D: só a anonimização do titular (função SECURITY DEFINER do migrador, chave local ligada) troca a observação livre do
  -- corpo guardado; nenhuma outra coluna nem outra chave do corpo muda.
  IF CURRENT_USER = 'dz23_migrator'
     AND COALESCE(pg_catalog.current_setting('dz23.f5_lgpd_pos', true), '') = 'on'
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['payload', 'updated_at', 'updated_by']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['payload', 'updated_at', 'updated_by'])
     AND (NEW.payload - 'observations') IS NOT DISTINCT FROM (OLD.payload - 'observations')
     AND pg_catalog.jsonb_typeof(NEW.payload -> 'observations') = ANY (ARRAY['string', 'null']) THEN
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR NEW.client_sale_id IS DISTINCT FROM OLD.client_sale_id OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
     OR NEW.register_id IS DISTINCT FROM OLD.register_id OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR NEW.sold_at IS DISTINCT FROM OLD.sold_at OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.reason_message IS DISTINCT FROM OLD.reason_message
     OR NEW.conflicts IS DISTINCT FROM OLD.conflicts OR NEW.late_sync IS DISTINCT FROM OLD.late_sync OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.approval_diff_cents IS DISTINCT FROM OLD.approval_diff_cents THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_IMMUTABLE',
      DETAIL = 'O que chegou do aparelho (corpo, datas, estado da chegada, conflitos) não muda; só a resolução da pendência é gravada.';
  END IF;
  -- A aprovação da alçada é decidida uma vez, por quem não enviou a venda nem abriu o turno dela, e não depende da pendência de estoque.
  IF approval_changed THEN
    IF OLD.approval_state IS DISTINCT FROM 'pendente' OR NEW.approval_state IS NULL OR NEW.approval_state NOT IN ('aprovada', 'contestada') THEN
      RAISE EXCEPTION 'POS_OFFLINE_APPROVAL_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_APPROVAL_TRANSITION_INVALID',
        DETAIL = 'A aprovação pendente é decidida uma vez (aprovada ou contestada).';
    END IF;
    IF NEW.approval_decided_by = OLD.created_by
       OR EXISTS (SELECT 1 FROM public.pos_cash_registers AS r
                   WHERE r.id = OLD.register_id AND r.tenant_id = OLD.tenant_id AND r.company_id = OLD.company_id AND r.created_by = NEW.approval_decided_by) THEN
      RAISE EXCEPTION 'POS_OFFLINE_APPROVAL_OTHER_PERSON' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_APPROVAL_OTHER_PERSON',
        DETAIL = 'Quem vendeu ou enviou a venda não decide a aprovação dela.';
    END IF;
  END IF;
  IF (resolution_changed OR NOT approval_changed) AND (OLD.resolved_at IS NOT NULL
     OR NOT ((NEW.state = OLD.state AND NEW.resolution IS NOT DISTINCT FROM OLD.resolution AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at)
          OR (OLD.state = 'pendencia_estoque' AND NEW.resolved_at IS NOT NULL
              AND ((NEW.state = 'aceita' AND NEW.resolution = 'baixada') OR (NEW.state = 'pendencia_estoque' AND NEW.resolution = 'estornada'))))) THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_SALE_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Só a pendência de estoque é resolvida, uma vez (de %s para %s).', OLD.state, NEW.state);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$segalc_guard$
$segnota_guarda$;
  EXECUTE $segnota_textos$
CREATE OR REPLACE FUNCTION dz23_private.f5_privacy_pos_consumer_texts(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $texts$
DECLARE
  c_sales integer := 0;
  c_offline integer := 0;
  v_texts jsonb := '[]'::jsonb;
BEGIN
  PERFORM dz23_private.f5_privacy_pos_assert(p_tenant_id, p_company_id, p_party_id, p_protocol);

  SELECT pg_catalog.count(*) INTO c_sales FROM public.pos_sales s
   WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND pg_catalog.lower(pg_catalog.btrim(s.client_id)) = p_party_id::text;
  SELECT pg_catalog.count(*) INTO c_offline FROM public.pos_offline_sales o
   WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
     AND (pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) = p_party_id::text
          OR o.sale_id IN (SELECT s.id FROM public.pos_sales s
                            WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id
                              AND pg_catalog.lower(pg_catalog.btrim(s.client_id)) = p_party_id::text));

  SELECT COALESCE(pg_catalog.jsonb_agg(x.item ORDER BY x.source, x.id), '[]'::jsonb) INTO v_texts FROM (
    SELECT 'pos_sale' AS source, s.id,
           pg_catalog.jsonb_build_object('source', 'pos_sale', 'id', s.id::text, 'observations', s.observations) AS item
      FROM public.pos_sales s
     WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND pg_catalog.lower(pg_catalog.btrim(s.client_id)) = p_party_id::text
       AND COALESCE(pg_catalog.btrim(s.observations), '') <> ''
    UNION ALL
    SELECT 'pos_offline_sale' AS source, o.id,
           pg_catalog.jsonb_build_object('source', 'pos_offline_sale', 'id', o.id::text, 'observations', o.payload ->> 'observations') AS item
      FROM public.pos_offline_sales o
     WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
       AND pg_catalog.jsonb_typeof(o.payload -> 'observations') = 'string' AND pg_catalog.btrim(o.payload ->> 'observations') <> ''
       AND (pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) = p_party_id::text
            OR o.sale_id IN (SELECT s.id FROM public.pos_sales s
                              WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id
                                AND pg_catalog.lower(pg_catalog.btrim(s.client_id)) = p_party_id::text))
  ) AS x;

  RETURN pg_catalog.jsonb_build_object('posSales', c_sales, 'offlineSales', c_offline, 'texts', v_texts);
END;
$texts$
$segnota_textos$;
  EXECUTE $segnota_grava$
CREATE OR REPLACE FUNCTION dz23_private.f5_anonymize_party_pos(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_texts jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  v_item jsonb;
  v_text text;
  v_id uuid;
  v_count integer;
  c_sales integer := 0;
  c_offline integer := 0;
BEGIN
  PERFORM dz23_private.f5_privacy_pos_assert(p_tenant_id, p_company_id, p_party_id, p_protocol);
  IF p_texts IS NULL OR pg_catalog.jsonb_typeof(p_texts) <> 'array' THEN
    RAISE EXCEPTION 'PRIVACY_POS_TEXTS_INVALID' USING ERRCODE = '22023', DETAIL = 'Os textos redigidos vêm numa lista.';
  END IF;

  PERFORM pg_catalog.set_config('dz23.f5_lgpd_pos', 'on', true);
  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_texts) LOOP
    v_text := v_item ->> 'observations';
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' OR COALESCE(v_item ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(v_item -> 'observations') <> 'string'
       OR pg_catalog.char_length(v_text) > 2000 OR dz23_private.f5_contains_card_number(v_text) THEN
      RAISE EXCEPTION 'PRIVACY_POS_TEXTS_INVALID' USING ERRCODE = '22023',
        DETAIL = 'Cada item traz o id e a observação redigida (texto até 2000, sem número de cartão).';
    END IF;
    v_id := (v_item ->> 'id')::uuid;
    IF v_item ->> 'source' = 'pos_sale' THEN
      UPDATE public.pos_sales AS s SET observations = v_text, updated_at = pg_catalog.now()
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.id = v_id
         AND pg_catalog.lower(pg_catalog.btrim(s.client_id)) = p_party_id::text
         AND s.observations IS DISTINCT FROM v_text;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      c_sales := c_sales + v_count;
    ELSIF v_item ->> 'source' = 'pos_offline_sale' THEN
      UPDATE public.pos_offline_sales AS o SET payload = pg_catalog.jsonb_set(o.payload, '{observations}', pg_catalog.to_jsonb(v_text), true)
       WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id AND o.id = v_id
         AND (pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) = p_party_id::text
              OR o.sale_id IN (SELECT s.id FROM public.pos_sales s
                                WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id
                                  AND pg_catalog.lower(pg_catalog.btrim(s.client_id)) = p_party_id::text))
         AND (o.payload ->> 'observations') IS DISTINCT FROM v_text;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      c_offline := c_offline + v_count;
    ELSE
      PERFORM pg_catalog.set_config('dz23.f5_lgpd_pos', '', true);
      RAISE EXCEPTION 'PRIVACY_POS_TEXTS_INVALID' USING ERRCODE = '22023', DETAIL = 'Origem do texto desconhecida (pos_sale ou pos_offline_sale).';
    END IF;
  END LOOP;
  PERFORM pg_catalog.set_config('dz23.f5_lgpd_pos', '', true);

  RETURN pg_catalog.jsonb_build_object('posSalesRedacted', c_sales, 'offlineSalesRedacted', c_offline);
END;
$anonymize$
$segnota_grava$;
END
$segdown$;

SET LOCAL search_path TO DEFAULT;
