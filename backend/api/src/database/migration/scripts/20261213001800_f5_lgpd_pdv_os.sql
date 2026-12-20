-- FIX-O11D (REQ-F5-121, LGPD na F5): o consumidor da venda do PDV — a venda online e a feita SEM internet e sincronizada depois —
-- alcançado pela anonimização do titular, sem apagar a venda nem o corpo guardado da sincronização (guarda legal: LGPD art. 16, I).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente; nenhuma tabela nova.
--
-- O que tem dado do consumidor no PDV: pos_sales.client_id (o id da pessoa, que a anonimização do cadastro já cobre) e a observação
-- livre (pos_sales.observations e a chave `observations` do corpo guardado pos_offline_sales.payload), onde o caixa pode ter digitado
-- nome, CPF, e-mail ou telefone. Itens, pagamentos, valores, datas e a impressão digital (fingerprint) da sincronização não mudam.
--
-- 1. Política pos_sales_privacy_migrator (TO dz23_migrator, USING/WITH CHECK true) em public.pos_sales: a tabela tem RLS FORÇADO com
--    a política pos_sales_scope (por unidade) para todo papel; a função abaixo (dono dz23_migrator) precisa ver a venda de qualquer
--    unidade da empresa — o escopo é conferido nela (empresa da transação). Igual às políticas *_migrator das tabelas da F5.
-- 2. dz23_private.f5_pos_offline_sales_guard(): o texto da 20261213001000 com UMA exceção no início — só dentro da função da LGPD
--    (papel dz23_migrator + chave local `dz23.f5_lgpd_pos` = 'on') o corpo guardado muda, e só a chave `observations` dele (texto
--    ou nulo); qualquer outra coluna ou chave continua recusada (POS_OFFLINE_SALE_IMMUTABLE). O app segue sem UPDATE no corpo.
-- 3. dz23_private.f5_privacy_pos_consumer_texts(tenant, empresa, pessoa, protocolo) — SECURITY DEFINER, só leitura: as vendas do PDV
--    da pessoa (client_id) e as vendas offline dela (clientId do corpo, ou a venda gravada dela) e as observações não vazias, para a
--    anonimização (TypeScript) trocar nome, documento, e-mail, telefone e endereço com a mesma regra da venda guardada (F2-FIX13).
-- 4. dz23_private.f5_anonymize_party_pos(tenant, empresa, pessoa, protocolo, textos jsonb) — SECURITY DEFINER: grava as observações
--    redigidas; cada item só vale para venda/linha DA pessoa na empresa da transação; texto até 2000, sem número de cartão.
-- 3 e 4 conferem (como a f4_anonymize_party_fiscal): a empresa é a da transação, o protocolo LGPD-AAAA-NNNNNN, a pessoa JÁ anonimizada
-- por esse protocolo e o pedido de anonimização/eliminação em aberto. Devolvem só contagens e o texto da própria pessoa.
--
-- O traço da assinatura e as fotos da OS NÃO são apagados aqui (PEND-88: decisão da dona com o advogado).
--
-- lock_timeout curto: CREATE POLICY e CREATE OR REPLACE FUNCTION pegam trava rápida; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261213001800_f5_lgpd_pdv_os.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5_lgpd_pos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.pos_offline_sales') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_pos_offline_sales_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_contains_card_number(text)') IS NULL
     OR pg_catalog.to_regclass('public.privacy_subject_requests') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_DEPENDENCY_MISSING'
      USING HINT = 'As migrações até a 20261213001000 (venda offline, F5-D6) precisam estar aplicadas.';
  END IF;
END
$f5_lgpd_pos_role$;

-- 1. O migrador vê a venda do PDV de qualquer unidade (só pelas funções da LGPD abaixo; o escopo é conferido nelas) ---------------
CREATE POLICY pos_sales_privacy_migrator ON public.pos_sales TO dz23_migrator USING (true) WITH CHECK (true);

-- 2. Corpo guardado da venda offline: imutável, com a exceção da LGPD só para a observação ---------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.f5_pos_offline_sales_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_IMMUTABLE',
      DETAIL = 'O que chegou do aparelho (corpo, datas, estado da chegada, conflitos) não muda; só a resolução da pendência é gravada.';
  END IF;
  IF OLD.resolved_at IS NOT NULL
     OR NOT ((NEW.state = OLD.state AND NEW.resolution IS NOT DISTINCT FROM OLD.resolution AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at)
          OR (OLD.state = 'pendencia_estoque' AND NEW.resolved_at IS NOT NULL
              AND ((NEW.state = 'aceita' AND NEW.resolution = 'baixada') OR (NEW.state = 'pendencia_estoque' AND NEW.resolution = 'estornada')))) THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_SALE_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Só a pendência de estoque é resolvida, uma vez (de %s para %s).', OLD.state, NEW.state);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_pos_offline_sales_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_offline_sales_guard() FROM PUBLIC;

-- Conferências comuns das duas funções (escopo, protocolo, pessoa anonimizada por ele e pedido em aberto) -------------------------
CREATE FUNCTION dz23_private.f5_privacy_pos_assert(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $assert$
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do PDV só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = 'Titular anonimizado ' || p_protocol;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o PDV anonimizado.';
  END IF;
  PERFORM 1 FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O PDV só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;
END;
$assert$;
ALTER FUNCTION dz23_private.f5_privacy_pos_assert(text, text, uuid, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_privacy_pos_assert(text, text, uuid, text) FROM PUBLIC;

-- 3. Leitura das observações do consumidor (só da pessoa, só da empresa da transação) --------------------------------------------
CREATE FUNCTION dz23_private.f5_privacy_pos_consumer_texts(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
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
   WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.client_id = p_party_id::text;
  SELECT pg_catalog.count(*) INTO c_offline FROM public.pos_offline_sales o
   WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
     AND (pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) = p_party_id::text
          OR o.sale_id IN (SELECT s.id FROM public.pos_sales s
                            WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.client_id = p_party_id::text));

  SELECT COALESCE(pg_catalog.jsonb_agg(x.item ORDER BY x.source, x.id), '[]'::jsonb) INTO v_texts FROM (
    SELECT 'pos_sale' AS source, s.id,
           pg_catalog.jsonb_build_object('source', 'pos_sale', 'id', s.id::text, 'observations', s.observations) AS item
      FROM public.pos_sales s
     WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.client_id = p_party_id::text
       AND COALESCE(pg_catalog.btrim(s.observations), '') <> ''
    UNION ALL
    SELECT 'pos_offline_sale' AS source, o.id,
           pg_catalog.jsonb_build_object('source', 'pos_offline_sale', 'id', o.id::text, 'observations', o.payload ->> 'observations') AS item
      FROM public.pos_offline_sales o
     WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
       AND pg_catalog.jsonb_typeof(o.payload -> 'observations') = 'string' AND pg_catalog.btrim(o.payload ->> 'observations') <> ''
       AND (pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) = p_party_id::text
            OR o.sale_id IN (SELECT s.id FROM public.pos_sales s
                              WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.client_id = p_party_id::text))
  ) AS x;

  RETURN pg_catalog.jsonb_build_object('posSales', c_sales, 'offlineSales', c_offline, 'texts', v_texts);
END;
$texts$;
ALTER FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text) TO dz23_app;

-- 4. Gravação das observações redigidas (só da pessoa; o resto da venda e do corpo guardado não muda) ------------------------------
CREATE FUNCTION dz23_private.f5_anonymize_party_pos(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_texts jsonb) RETURNS jsonb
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
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.id = v_id AND s.client_id = p_party_id::text
         AND s.observations IS DISTINCT FROM v_text;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      c_sales := c_sales + v_count;
    ELSIF v_item ->> 'source' = 'pos_offline_sale' THEN
      UPDATE public.pos_offline_sales AS o SET payload = pg_catalog.jsonb_set(o.payload, '{observations}', pg_catalog.to_jsonb(v_text), true)
       WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id AND o.id = v_id
         AND (pg_catalog.lower(pg_catalog.btrim(o.payload ->> 'clientId')) = p_party_id::text
              OR o.sale_id IN (SELECT s.id FROM public.pos_sales s
                                WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.client_id = p_party_id::text))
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
  'FIX-O11D (REQ-F5-121): LGPD do titular no PDV, leitura. Vendas do PDV da pessoa e vendas offline dela (contagens) e as observações livres não vazias, só da pessoa já anonimizada por este protocolo, com o pedido em aberto, na empresa da transação.';
COMMENT ON FUNCTION dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb) IS
  'FIX-O11D (REQ-F5-121): LGPD do titular no PDV. Grava a observação livre redigida (nome, documento, e-mail, telefone, endereço trocados) da venda do PDV e do corpo guardado da venda offline da pessoa; a venda, os itens, os pagamentos, o resto do corpo e a impressão digital não mudam (guarda legal). Devolve contagens.';

-- Falha fechada --------------------------------------------------------------------------------------------------------------------
DO $f5_lgpd_pos_check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
              WHERE oid = ANY (ARRAY['dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)'::pg_catalog.regprocedure,
                                     'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)'::pg_catalog.regprocedure,
                                     'dz23_private.f5_privacy_pos_assert(text, text, uuid, text)'::pg_catalog.regprocedure,
                                     'dz23_private.f5_pos_offline_sales_guard()'::pg_catalog.regprocedure])
                AND (pg_catalog.pg_get_userbyid(proowner) <> 'dz23_migrator' OR proconfig IS NULL
                     OR NOT ('search_path=pg_catalog' = ANY (proconfig)))) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_CHECK:funcao';
  END IF;
  -- JUNCAO-O12 (T-O11-15): as três funções da LGPD do PDV rodam como o dono (SECURITY DEFINER); sem isso a anonimização correria
  -- sob a RLS por unidade do app e deixaria de redigir, sem erro, as vendas de outras unidades. A guarda do gatilho segue INVOKER.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc
       WHERE prosecdef
         AND oid = ANY (ARRAY['dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)'::pg_catalog.regprocedure,
                              'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)'::pg_catalog.regprocedure,
                              'dz23_private.f5_privacy_pos_assert(text, text, uuid, text)'::pg_catalog.regprocedure])) <> 3
     OR (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = 'dz23_private.f5_pos_offline_sales_guard()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('public', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('public', 'dz23_private.f5_privacy_pos_assert(text, text, uuid, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_privacy_pos_assert(text, text, uuid, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_CHECK:privilegio';
  END IF;
  -- O app continua sem UPDATE no corpo guardado nem DELETE na venda offline.
  IF pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', 'payload', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.pos_offline_sales', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_CHECK:corpo_offline';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.pos_sales'::pg_catalog.regclass AND polname = 'pos_sales_privacy_migrator'
                    AND polroles = ARRAY[(SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator')]::oid[])
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.pos_sales'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_CHECK:politica';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                  WHERE tgrelid = 'public.pos_offline_sales'::pg_catalog.regclass AND tgname = 'trg_pos_offline_sales_guard'
                    AND tgfoid = 'dz23_private.f5_pos_offline_sales_guard()'::pg_catalog.regprocedure AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_CHECK:gatilho';
  END IF;
END
$f5_lgpd_pos_check$;

SET LOCAL search_path TO DEFAULT;
