-- FIX-O13C (hipótese H-01 da revisão independente 2, CONFIRMADA no Postgres): a LGPD do PDV (20261213001800) casa a venda online
-- da pessoa só por pos_sales.client_id = id::text, e as rotas do PDV gravavam o cliente como texto livre do corpo (até 160
-- caracteres: UUID em maiúsculas, com espaços, nome ou documento). A venda com o id em maiúsculas ou com espaços não era achada e a
-- observação livre dela (onde o caixa pode ter digitado nome, CPF, e-mail ou telefone) não era redigida na anonimização do titular.
--
-- Daqui em diante as rotas novas só aceitam o id de uma pessoa da empresa (422) e gravam o UUID minúsculo (código do PDV). Esta
-- migração trata o LEGADO: as duas funções da LGPD do PDV passam a casar a venda online por lower(btrim(client_id)), como a venda
-- offline já casava o clientId do corpo guardado. Nome ou documento no client_id (sem id) não ligam a venda a ninguém: continuam
-- fora do alcance por pessoa (documentado no README da FIX-O13C).
--
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado; nenhuma tabela nova (pos_sales
-- continua com RLS ENABLE + FORCE, conferido no fim). Só CREATE OR REPLACE das duas funções da 001800 com o MESMO contrato:
-- SECURITY DEFINER, dono dz23_migrator, search_path=pg_catalog, EXECUTE só para dz23_app (nunca PUBLIC).
--
-- lock_timeout curto: CREATE OR REPLACE FUNCTION pega trava rápida; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261213002000_f5_lgpd_pdv_cliente_texto.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5_lgpd_cliente_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_CLIENTE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_privacy_pos_assert(text, text, uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_CLIENTE_DEPENDENCY_MISSING'
      USING HINT = 'A migração 20261213001800 (LGPD do PDV, FIX-O11D) precisa estar aplicada.';
  END IF;
END
$f5_lgpd_cliente_role$;

-- 1. Leitura das observações do consumidor: a venda online casa por lower(btrim(client_id)) -----------------------------------------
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
$texts$;
ALTER FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) TO dz23_app;

-- 2. Gravação das observações redigidas: a venda online da pessoa casa por lower(btrim(client_id)) ----------------------------------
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
$anonymize$;
ALTER FUNCTION dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb) TO dz23_app;

COMMENT ON FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) IS
  'FIX-O11D (REQ-F5-121) + FIX-O13C (H-01): LGPD do titular no PDV, leitura. Vendas do PDV da pessoa (client_id comparado por lower(btrim), alcança o legado gravado com o UUID em maiúsculas ou com espaços) e vendas offline dela (contagens) e as observações livres não vazias, só da pessoa já anonimizada por este protocolo, com o pedido em aberto, na empresa da transação.';
COMMENT ON FUNCTION dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb) IS
  'FIX-O11D (REQ-F5-121) + FIX-O13C (H-01): LGPD do titular no PDV. Grava a observação livre redigida da venda do PDV (client_id comparado por lower(btrim)) e do corpo guardado da venda offline da pessoa; a venda, os itens, os pagamentos, o resto do corpo e a impressão digital não mudam (guarda legal). Devolve contagens.';

-- Falha fechada --------------------------------------------------------------------------------------------------------------------
DO $f5_lgpd_cliente_check$
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc
       WHERE oid = ANY (ARRAY['dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)'::pg_catalog.regprocedure,
                              'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)'::pg_catalog.regprocedure])
         AND prosecdef AND pg_catalog.pg_get_userbyid(proowner) = 'dz23_migrator'
         AND proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (proconfig)
         AND pg_catalog.strpos(prosrc, 'pg_catalog.lower(pg_catalog.btrim(s.client_id))') > 0) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_CLIENTE_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('public', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_CLIENTE_CHECK:privilegio';
  END IF;
  -- As tabelas lidas seguem com RLS ligado e forçado (as funções vêem tudo só por serem do dono, e conferem a empresa nelas).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class
              WHERE oid = ANY (ARRAY['public.pos_sales'::pg_catalog.regclass, 'public.pos_offline_sales'::pg_catalog.regclass])
                AND NOT (relrowsecurity AND relforcerowsecurity)) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_CLIENTE_CHECK:rls';
  END IF;
END
$f5_lgpd_cliente_check$;

SET LOCAL search_path TO DEFAULT;
