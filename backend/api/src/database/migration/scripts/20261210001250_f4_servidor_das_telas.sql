-- F4-SRV-TELAS: o servidor entrega o que as telas novas da F4 pediram. Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Não apaga nem muda dado existente.
--
-- 1. public.fiscal_documents: índice da nota v2 por cliente (`fiscal_documents_v2_recipient_idx`) — a busca da lista pelo
--    NOME do cliente é uma semijunção pelas pessoas que casam (índice trigrama `parties_search_text_idx`) até as notas
--    delas; sem este índice, cada busca varreria as notas da empresa.
-- 2. public.fiscal_documents: UMA nota viva por GRUPO de itens da venda, do ciclo do contrato e do PDV
--    (`fiscal_documents_one_live_per_origin_group`): produto = NF-e/NFC-e; serviço = NFS-e/NFS-e Nacional. Venda mista
--    emite a NF-e dos produtos E a NFS-e dos serviços (uma viva de cada grupo), mas nunca duas vivas para os mesmos itens
--    (NFS-e municipal × Nacional; NFC-e × NF-e). O índice de antes ("uma viva por origem + modelo + finalidade") continua.
--    Se já houver duas vivas do mesmo grupo, a migração para (com a contagem) em vez de esconder o problema.
-- 3. public.fiscal_received_documents: IBS e CBS destacados LIDOS do XML guardado (grupo IBSCBSTot da NF-e, NT 2025.002):
--    `reform_ibs_cents`, `reform_cbs_cents` (centavos, bigint) e `reform_read_at` (quando foi lido; NULL = não lido). Lido
--    uma vez só: o gatilho `trg_fiscal_received_reform_guard` recusa mudar depois de lido. O app só ganha UPDATE nessas
--    três colunas. Índice da soma por fornecedor (só autorizadas com XML).
--
-- Reversão manual: scripts/down/20261210001250_f4_servidor_das_telas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4st_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_documents') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_documents'::pg_catalog.regclass
                     AND attname = 'origin_kind' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_DEPENDENCY_MISSING:%', 'public.fiscal_documents (v2)'
      USING HINT = 'A migração 20261210000550 (documentos fiscais v2) precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_DEPENDENCY_MISSING:%', 'public.fiscal_received_documents'
      USING HINT = 'A migração 20261210000750 (documentos recebidos) precisa estar aplicada.';
  END IF;
END
$f4st_role$;

-- 1. Nota v2 por cliente ----------------------------------------------------------------------------------------------
CREATE INDEX fiscal_documents_v2_recipient_idx ON public.fiscal_documents USING btree (tenant_id, company_id, recipient_party_id)
  WHERE ((model_version = 2) AND (recipient_party_id IS NOT NULL));

-- 2. Uma nota viva por grupo de itens da origem -------------------------------------------------------------------------
DO $f4st_groups$
DECLARE
  v_duplicates bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_duplicates FROM (
    SELECT 1 FROM public.fiscal_documents AS d
     WHERE d.model_version = 2 AND d.origin_kind = ANY (ARRAY['venda', 'contrato_ciclo', 'pdv'])
       AND d.type = ANY (ARRAY['nfe', 'nfce', 'nfse', 'nfse_nacional'])
       AND d.canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia'])
     GROUP BY d.tenant_id, d.company_id, d.origin_kind, d.origin_id, d.purpose,
              CASE WHEN d.type = ANY (ARRAY['nfe', 'nfce']) THEN 'produto' ELSE 'servico' END
    HAVING pg_catalog.count(*) > 1) AS doubled;
  IF v_duplicates > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_DUPLICATE_LIVE_GROUP:%', v_duplicates
      USING HINT = 'Há operação com duas notas vivas para os mesmos itens (outro modelo do mesmo grupo). Cancele uma delas antes de migrar.';
  END IF;
END
$f4st_groups$;

CREATE UNIQUE INDEX fiscal_documents_one_live_per_origin_group ON public.fiscal_documents USING btree (tenant_id, company_id, origin_kind, origin_id, purpose,
    (CASE WHEN type = ANY (ARRAY['nfe', 'nfce']) THEN 'produto' ELSE 'servico' END))
  WHERE ((model_version = 2) AND (origin_kind = ANY (ARRAY['venda', 'contrato_ciclo', 'pdv'])) AND (type = ANY (ARRAY['nfe', 'nfce', 'nfse', 'nfse_nacional']))
    AND (canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia'])));

COMMENT ON INDEX public.fiscal_documents_one_live_per_origin_group IS
  'F4-SRV-TELAS: uma nota viva por grupo de itens (produto: NF-e/NFC-e; serviço: NFS-e/NFS-e Nacional) da venda, do ciclo do contrato e do PDV.';

-- 3. IBS/CBS lido do XML da nota recebida -------------------------------------------------------------------------------
ALTER TABLE public.fiscal_received_documents
  ADD COLUMN reform_ibs_cents bigint,
  ADD COLUMN reform_cbs_cents bigint,
  ADD COLUMN reform_read_at timestamp with time zone;
ALTER TABLE public.fiscal_received_documents
  ADD CONSTRAINT fiscal_received_documents_reform_check CHECK (
    ((reform_ibs_cents IS NULL) = (reform_cbs_cents IS NULL))
    AND ((reform_ibs_cents IS NULL) OR (reform_ibs_cents BETWEEN 0 AND 9007199254740991 AND reform_cbs_cents BETWEEN 0 AND 9007199254740991))
    AND ((reform_ibs_cents IS NULL) OR (reform_read_at IS NOT NULL))
    AND ((reform_read_at IS NULL) OR xml_downloaded));

COMMENT ON COLUMN public.fiscal_received_documents.reform_ibs_cents IS 'F4-SRV-TELAS: IBS destacado (gIBS/vIBS do IBSCBSTot) lido do XML guardado, em centavos; NULL = sem destaque ou não lido.';
COMMENT ON COLUMN public.fiscal_received_documents.reform_cbs_cents IS 'F4-SRV-TELAS: CBS destacada (gCBS/vCBS do IBSCBSTot) lida do XML guardado, em centavos; NULL = sem destaque ou não lido.';
COMMENT ON COLUMN public.fiscal_received_documents.reform_read_at IS 'F4-SRV-TELAS: quando o XML guardado foi lido para o IBS/CBS; NULL = ainda não lido.';

CREATE FUNCTION dz23_private.f4_fiscal_received_reform_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF OLD.reform_read_at IS NOT NULL
     AND (NEW.reform_read_at, NEW.reform_ibs_cents, NEW.reform_cbs_cents) IS DISTINCT FROM (OLD.reform_read_at, OLD.reform_ibs_cents, OLD.reform_cbs_cents) THEN
    RAISE EXCEPTION 'FISCAL_RECEIVED_REFORM_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_RECEIVED_REFORM_IMMUTABLE',
      DETAIL = 'O IBS/CBS lido do XML guardado não muda depois de lido.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_fiscal_received_reform_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_received_reform_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_received_reform_guard BEFORE UPDATE ON public.fiscal_received_documents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_received_reform_guard();

GRANT UPDATE (reform_ibs_cents, reform_cbs_cents, reform_read_at) ON TABLE public.fiscal_received_documents TO dz23_app;

CREATE INDEX fiscal_received_documents_supplier_idx ON public.fiscal_received_documents USING btree (tenant_id, company_id, issuer_cnpj, issued_at)
  WHERE (xml_downloaded AND (provider_status = 'autorizada'));

-- Falha fechada: índices, colunas, regra, gatilho, função e privilégios como esperado --------------------------------
DO $f4st_check$
DECLARE
  v_role text;
  v_column text;
BEGIN
  IF pg_catalog.to_regclass('public.fiscal_documents_v2_recipient_idx') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:indice_cliente';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = pg_catalog.to_regclass('public.fiscal_documents_one_live_per_origin_group') AND i.indisunique) THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:indice_grupo';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_received_documents_supplier_idx') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:indice_fornecedor';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['reform_ibs_cents', 'reform_cbs_cents', 'reform_read_at'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_received_documents', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:privilegio_app:%', v_column;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_column_privilege(v_role, 'public.fiscal_received_documents', v_column, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:privilegio:%:%', v_role, v_column;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.fiscal_received_documents'::pg_catalog.regclass AND conname = 'fiscal_received_documents_reform_check') THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:regra';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_received_documents'::pg_catalog.regclass
                    AND t.tgname = 'trg_fiscal_received_reform_guard') THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:gatilho';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
              WHERE oid = 'dz23_private.f4_fiscal_received_reform_guard()'::pg_catalog.regprocedure
                AND (prosecdef OR pg_catalog.pg_get_userbyid(proowner) <> 'dz23_migrator'
                     OR NOT ('search_path=pg_catalog' = ANY (COALESCE(proconfig, ARRAY[]::text[]))))) THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f4_fiscal_received_reform_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_CHECK:funcao_publica';
  END IF;
END
$f4st_check$;

SET LOCAL search_path TO DEFAULT;
