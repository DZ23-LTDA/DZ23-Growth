-- F3-FIX9 (lotes 8–11 da auditoria): fuso da empresa no evento contábil e no expurgo, retrato dos encargos por baixa e
-- ordem monotônica do saldo do provedor. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- 1. public.accounting_events: accounting_events_timezone_check deixa de exigir o texto fixo 'America/Sao_Paulo' e passa
--    a aceitar qualquer fuso de negócio (dz23_private.is_business_time_zone, da 001799). O app grava o fuso da EMPRESA
--    (public.companies.timezone). Eventos já gravados ficam como estão (todos 'America/Sao_Paulo', verdade até a 001799).
-- 2. public.fin_settlements: own_fine_cents, own_interest_cents e charges_rounding_rule — o RETRATO de cada baixa: multa
--    e juros do PRÓPRIO principal que ela quitou, pelas condições do título e pela regra de arredondamento do dia. O
--    crédito de encargos já pagos (ADR-0001 §7.2) passa a sair daqui, não das condições atuais do título. Os três juntos
--    ou nenhum; só na baixa. Baixas antigas ficam NULL (legado: o app refaz a conta com a regra half-away-v1).
-- 3. public.fin_statement_imports.insert_seq: sequência de inserção (identidade). "Saldo mais recente do provedor" passa
--    a ser o último GRAVADO (created_at é o início da transação e empata; o id não tem ordem). Linhas existentes recebem
--    a ordem antiga (created_at, id); as novas, a identidade a partir dali.
-- 4. dz23_private.privacy_business_date(inquilino, empresa, instante): a data de negócio do instante no fuso da empresa
--    (padrão America/Sao_Paulo se a linha não for visível). SECURITY INVOKER.
-- 5. Guarda e expurgo pelo fuso da empresa (auditoria Codex do lote 11): privacy_document_fact_date,
--    f3_anonymize_party_finance, f3_anonymize_party_dda e privacy_purge_expired são recriadas (CREATE OR REPLACE: mesma
--    assinatura, dono e ACL) com o MESMO corpo da 001800, trocando só "(x AT TIME ZONE 'America/Sao_Paulo')::date" por
--    privacy_business_date(...). Uma empresa do Acre às 23h30 do dia 9 não expurga nem conta como vencido o que vence
--    no dia 9 local (São Paulo já estaria no dia 10).
-- 6. privacy_retention_until (auditoria Qwen do lote 11): a regra 'maior_ligado' sem nenhum registro ligado devolve NULL
--    (não vence; falha fechada) em vez da própria data do fato.
-- Não muda dado (fora o preenchimento de insert_seq das linhas existentes). Nenhum GRANT a tabela; a função nova tem
-- EXECUTE só para dz23_app (o dono roda as SECURITY DEFINER que a chamam).
-- Reversão manual: scripts/down/20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql (recusa se já houver evento com fuso
-- diferente de São Paulo ou baixa com retrato; devolve os corpos exatos da 001800).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix9_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX9_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.is_business_time_zone(text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.privacy_purge_expired(text, text, text, integer)') IS NULL
     OR pg_catalog.to_regclass('public.accounting_events') IS NULL
     OR pg_catalog.to_regclass('public.fin_settlements') IS NULL
     OR pg_catalog.to_regclass('public.fin_statement_imports') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX9_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001799_f3_fuso_empresa.sql e a 20261203001800_f3_guarda_por_classe.sql precisam estar aplicadas.';
  END IF;
END
$f3fix9_role$;

-- 1. Fuso do evento contábil ----------------------------------------------------------------------------------------
ALTER TABLE public.accounting_events DROP CONSTRAINT accounting_events_timezone_check;
ALTER TABLE public.accounting_events ADD CONSTRAINT accounting_events_timezone_check CHECK (dz23_private.is_business_time_zone(timezone));

-- 2. Retrato dos encargos por baixa ---------------------------------------------------------------------------------
ALTER TABLE public.fin_settlements ADD COLUMN own_fine_cents bigint;
ALTER TABLE public.fin_settlements ADD COLUMN own_interest_cents bigint;
ALTER TABLE public.fin_settlements ADD COLUMN charges_rounding_rule text;
ALTER TABLE public.fin_settlements ADD CONSTRAINT fin_settlements_charges_snapshot_check CHECK (
  (own_fine_cents IS NULL AND own_interest_cents IS NULL AND charges_rounding_rule IS NULL)
  OR (kind = 'baixa'
      AND own_fine_cents IS NOT NULL AND own_interest_cents IS NOT NULL AND charges_rounding_rule IS NOT NULL
      AND own_fine_cents BETWEEN 0 AND 9007199254740991 AND own_interest_cents BETWEEN 0 AND 9007199254740991
      AND charges_rounding_rule = ANY (ARRAY['nbr5891-half-even-v1'::text, 'half-away-v1'::text]))
);
COMMENT ON COLUMN public.fin_settlements.own_fine_cents IS
  'F3-FIX9: multa do PRÓPRIO principal quitado por esta baixa (condições e regra do dia). NULL = baixa legada.';
COMMENT ON COLUMN public.fin_settlements.own_interest_cents IS
  'F3-FIX9: juros do PRÓPRIO principal quitado por esta baixa (condições e regra do dia). NULL = baixa legada.';
COMMENT ON COLUMN public.fin_settlements.charges_rounding_rule IS
  'F3-FIX9: regra de arredondamento dos encargos próprios (nbr5891-half-even-v1; half-away-v1 só para legado).';

-- 3. Ordem de gravação das importações de extrato ------------------------------------------------------------------
ALTER TABLE public.fin_statement_imports ADD COLUMN insert_seq bigint;
UPDATE public.fin_statement_imports AS s
   SET insert_seq = o.n
  FROM (SELECT i.id, pg_catalog.row_number() OVER (ORDER BY i.created_at, i.id) AS n FROM public.fin_statement_imports AS i) AS o
 WHERE s.id = o.id;
ALTER TABLE public.fin_statement_imports ALTER COLUMN insert_seq SET NOT NULL;
DO $f3fix9_seq$
DECLARE
  v_next bigint;
BEGIN
  SELECT COALESCE(pg_catalog.max(s.insert_seq), 0) + 1 INTO v_next FROM public.fin_statement_imports AS s;
  EXECUTE pg_catalog.format('ALTER TABLE public.fin_statement_imports ALTER COLUMN insert_seq ADD GENERATED ALWAYS AS IDENTITY (START WITH %s)', v_next);
END
$f3fix9_seq$;
CREATE INDEX fin_statement_imports_provider_balance_idx ON public.fin_statement_imports USING btree (tenant_id, company_id, bank_account_id, insert_seq DESC)
  WHERE ((source = 'open_finance'::text) AND (statement_balance_cents IS NOT NULL));
COMMENT ON COLUMN public.fin_statement_imports.insert_seq IS
  'F3-FIX9: ordem de gravação (identidade). O saldo mais recente do provedor é o de maior insert_seq.';

-- 4. Data de negócio no fuso da empresa ------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.privacy_business_date(p_tenant_id text, p_company_id text, p_at timestamp with time zone) RETURNS date
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $business_date$
  SELECT (p_at AT TIME ZONE COALESCE(
    (SELECT c.timezone FROM public.companies AS c WHERE c.tenant_id = p_tenant_id AND c.id::text = p_company_id),
    'America/Sao_Paulo'))::date
$business_date$;
ALTER FUNCTION dz23_private.privacy_business_date(text, text, timestamp with time zone) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_business_date(text, text, timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_business_date(text, text, timestamp with time zone) TO dz23_app;

-- 5 e 6. Prazo, guarda e expurgo (corpos da 001800; só o fuso e o 'maior_ligado' mudam) ------------------------------
CREATE OR REPLACE FUNCTION dz23_private.privacy_retention_until(p_class text, p_fact date, p_linked date[] DEFAULT NULL, p_held boolean DEFAULT false) RETURNS date
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $until$
DECLARE
  v_policy public.privacy_retention_policies%ROWTYPE;
  v_linked date;
  v_until date;
BEGIN
  SELECT p.* INTO v_policy FROM public.privacy_retention_policies AS p WHERE p.policy_class = p_class ORDER BY p.version DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_CLASS_UNKNOWN' USING ERRCODE = '22023', DETAIL = pg_catalog.format('Classe %L não está na matriz de guarda.', p_class);
  END IF;
  IF p_fact IS NULL OR p_fact < DATE '1900-01-01' OR p_fact > DATE '9000-12-31' THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_DATE_INVALID' USING ERRCODE = '22023', DETAIL = 'Fato de referência sem data ou fora de 1900–9000.';
  END IF;
  IF v_policy.extended_hold
     AND (COALESCE(p_held, false)
          OR ((v_policy.follows_linked OR v_policy.rule = 'maior_ligado') AND p_linked IS NOT NULL AND pg_catalog.array_position(p_linked, NULL) IS NOT NULL)) THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.max(x.d) INTO v_linked FROM pg_catalog.unnest(COALESCE(p_linked, ARRAY[]::date[])) AS x(d);
  v_until := CASE v_policy.rule
    WHEN 'fim_do_ano' THEN pg_catalog.make_date(EXTRACT(year FROM p_fact)::integer + v_policy.amount, 12, 31)
    WHEN 'dias' THEN p_fact + v_policy.amount
    WHEN 'meses' THEN (p_fact + pg_catalog.make_interval(months => v_policy.amount))::date
    -- F3-FIX9 (item 13): sem nenhum registro ligado, NÃO vence (prazo nulo; falha fechada) até existir o prazo de
    -- inatividade da classe 7 (PEND-07). Antes: GREATEST(p_fact, NULL) = a data do fato (vencia no dia seguinte).
    WHEN 'maior_ligado' THEN CASE WHEN v_linked IS NULL THEN NULL ELSE GREATEST(p_fact, v_linked) END
  END;
  IF v_policy.follows_linked THEN
    v_until := GREATEST(v_until, v_linked);
  END IF;
  RETURN v_until;
END;
$until$;

CREATE OR REPLACE FUNCTION dz23_private.privacy_document_fact_date(p_tenant_id text, p_company_id text, p_document_id uuid) RETURNS date
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $fact$
  SELECT GREATEST(d.competence_date,
           (SELECT pg_catalog.max(i.due_date) FROM public.fin_installments AS i
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
           (SELECT pg_catalog.max(s.paid_on) FROM public.fin_settlements AS s
              JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
           (SELECT pg_catalog.max(dz23_private.privacy_business_date(p_tenant_id, p_company_id, i.cancelled_at)) FROM public.fin_installments AS i
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id),
           (SELECT pg_catalog.max(dz23_private.privacy_business_date(p_tenant_id, p_company_id, r.created_at)) FROM public.fin_renegotiation_items AS ri
              JOIN public.fin_installments AS i ON i.tenant_id = ri.tenant_id AND i.company_id = ri.company_id AND i.id = ri.installment_id
              JOIN public.fin_renegotiations AS r ON r.tenant_id = ri.tenant_id AND r.company_id = ri.company_id AND r.id = ri.renegotiation_id
             WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id))
    FROM public.fin_documents AS d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.id = p_document_id
$fact$;

CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  v_label text;
  v_request uuid;
  v_records integer := 0;
  v_names text[];
  v_bank_names text[];
  v_documents text[];
  v_normalized text[];
  v_has_finance boolean;
  v_words text;
  v_pattern text;
  v_open_receivables integer := 0;
  v_open_payables integer := 0;
  v_active_charges integer := 0;
  v_active_mandates integer := 0;
  v_pending_unapplied integer := 0;
  c_documents integer := 0;
  c_document_texts integer := 0;
  c_ledger integer := 0;
  c_charges integer := 0;
  c_transactions integer := 0;
  c_mandates integer := 0;
  c_rules integer := 0;
  c_import_rows integer := 0;
  c_dunning_preferences integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do financeiro só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;

  -- Pessoa desta empresa já anonimizada por ESTE protocolo (o nome é o rótulo dele).
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o financeiro anonimizado.';
  END IF;
  -- O pedido de anonimização/eliminação deste protocolo, em aberto (a transação do serviço fecha depois).
  SELECT r.id INTO v_request
    FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O financeiro só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;

  -- Defesa em profundidade: com pendência no financeiro, nada muda (o serviço já devolve 409 antes).
  SELECT pg_catalog.count(*) FILTER (WHERE d.direction = 'receber'), pg_catalog.count(*) FILTER (WHERE d.direction = 'pagar')
    INTO v_open_receivables, v_open_payables
    FROM public.fin_installments i
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND d.party_id = p_party_id
     AND i.status = ANY (ARRAY['aberta', 'parcial']);
  SELECT pg_catalog.count(*) INTO v_active_charges
    FROM public.fin_charges c
    JOIN public.fin_installments i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND d.party_id = p_party_id
     AND c.status = ANY (ARRAY['criando', 'ativa']);
  SELECT pg_catalog.count(*) INTO v_active_mandates
    FROM public.fin_pix_mandates m
   WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id
     AND m.status = ANY (ARRAY['criando', 'aguardando_autorizacao', 'ativa']);
  SELECT pg_catalog.count(*) INTO v_pending_unapplied
    FROM public.fin_unapplied_payments u
    JOIN public.fin_installments i ON i.tenant_id = u.tenant_id AND i.company_id = u.company_id AND i.id = u.installment_id
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE u.tenant_id = p_tenant_id AND u.company_id = p_company_id AND d.party_id = p_party_id
     AND u.status = 'pendente';
  IF v_open_receivables + v_open_payables + v_active_charges + v_active_mandates + v_pending_unapplied > 0 THEN
    RAISE EXCEPTION 'PARTY_HAS_OPEN_FINANCE' USING ERRCODE = '55000',
      DETAIL = pg_catalog.format('a receber %s, a pagar %s, cobranças %s, Pix Automático %s, pagamentos sem título %s',
        v_open_receivables, v_open_payables, v_active_charges, v_active_mandates, v_pending_unapplied);
  END IF;

  -- Pessoa com financeiro (título, Pix Automático ou lançamento do razão ligado a ela): o que exige a guarda.
  -- (Consulta de dados da empresa da transação, sob a RLS dela, dentro da função: não é trava de migração.)
  v_has_finance := EXISTS (SELECT 1 FROM public.fin_documents d WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id)
    OR EXISTS (SELECT 1 FROM public.fin_pix_mandates m WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id)
    OR EXISTS (SELECT 1 FROM public.fin_ledger_entries e WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.party_id = p_party_id);

  -- F3-FIX8: nome e documento antigos de TODOS os registros de guarda deste pedido (antes: LIMIT 1, o 1º registro).
  -- Nomes: os dos registros do cadastro/títulos/Pix (o do cadastro); só sem nenhum, os das linhas do extrato.
  -- Documentos: todos, sem máscara (o CHECK do registro já guarda só letras e dígitos).
  SELECT pg_catalog.count(*)::integer,
         pg_catalog.array_agg(DISTINCT rr.retained_name ORDER BY rr.retained_name)
           FILTER (WHERE rr.source <> 'fin_bank_transaction' AND NULLIF(dz23_private.search_normalize(rr.retained_name), '') IS NOT NULL),
         pg_catalog.array_agg(DISTINCT rr.retained_name ORDER BY rr.retained_name)
           FILTER (WHERE rr.source = 'fin_bank_transaction' AND NULLIF(dz23_private.search_normalize(rr.retained_name), '') IS NOT NULL),
         pg_catalog.array_agg(DISTINCT pg_catalog.regexp_replace(pg_catalog.upper(rr.retained_document_value), '[^0-9A-Z]', '', 'g')
             ORDER BY pg_catalog.regexp_replace(pg_catalog.upper(rr.retained_document_value), '[^0-9A-Z]', '', 'g'))
           FILTER (WHERE NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(rr.retained_document_value, '')), '[^0-9A-Z]', '', 'g'), '') IS NOT NULL)
    INTO v_records, v_names, v_bank_names, v_documents
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id;
  v_names := COALESCE(v_names, v_bank_names);
  -- Falha fechada SÓ para quem tem financeiro: sem registro (a função não trocaria texto nenhum e devolveria contagens
  -- de "sucesso") ou com registros sem nome nem documento. Sem financeiro nenhum não há texto a trocar: segue.
  IF v_has_finance AND v_records = 0 THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_MISSING' USING ERRCODE = '42501',
      DETAIL = 'A pessoa tem financeiro e o registro de guarda deste pedido não foi gravado; nada foi anonimizado no financeiro.';
  ELSIF v_has_finance AND v_names IS NULL AND v_documents IS NULL THEN
    RAISE EXCEPTION 'PRIVACY_RETENTION_RECORD_EMPTY' USING ERRCODE = '42501',
      DETAIL = 'Os registros de guarda deste pedido não têm nome nem documento; nada foi anonimizado no financeiro.';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT dz23_private.search_normalize(n.name)) INTO v_normalized
    FROM pg_catalog.unnest(COALESCE(v_names, ARRAY[]::text[])) AS n(name);
  -- Palavras dos nomes com 3+ letras, sem os conectores (os mesmos do texto livre da F2), a mais longa primeiro.
  SELECT pg_catalog.string_agg(w.escaped, '|' ORDER BY pg_catalog.char_length(w.word) DESC, w.word)
    INTO v_words
    FROM (SELECT DISTINCT x.word, pg_catalog.regexp_replace(x.word, '([^a-z0-9])', '\\\1', 'g') AS escaped
            FROM pg_catalog.unnest(COALESCE(v_normalized, ARRAY[]::text[])) AS n(normalized),
                 pg_catalog.regexp_split_to_table(n.normalized, ' ') AS x(word)
           WHERE pg_catalog.char_length(x.word) >= 3 AND x.word <> ALL (ARRAY['das', 'dos', 'van', 'von', 'del'])) AS w;
  v_pattern := CASE WHEN v_words IS NULL THEN NULL ELSE '(^|[^a-z0-9])(' || v_words || ')($|[^a-z0-9])' END;

  -- A exceção das guardas: chave local da transação, ligada só em volta das gravações.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);

  -- Títulos: ficam (guarda da classe 1, F3-GUARDA); descrição e observação que citam a pessoa viram o rótulo.
  SELECT pg_catalog.count(*) INTO c_document_texts
    FROM public.fin_documents d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id
     AND ((d.description IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies_any(d.description, v_pattern, v_documents))
       OR (d.notes IS DISTINCT FROM v_label AND dz23_private.f3_privacy_text_identifies_any(d.notes, v_pattern, v_documents)));
  UPDATE public.fin_documents d
     SET description = CASE WHEN dz23_private.f3_privacy_text_identifies_any(d.description, v_pattern, v_documents) THEN v_label ELSE d.description END,
         notes = CASE WHEN dz23_private.f3_privacy_text_identifies_any(d.notes, v_pattern, v_documents) THEN v_label ELSE d.notes END,
         retention_until = GREATEST(d.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = d.tenant_id AND rr.company_id = d.company_id AND rr.request_id = v_request
               AND rr.source = 'fin_document' AND rr.source_id = d.id::text),
           dz23_private.privacy_retention_until('titulo', dz23_private.privacy_document_fact_date(d.tenant_id, d.company_id, d.id)))),
         updated_by = c_actor
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.party_id = p_party_id;
  GET DIAGNOSTICS c_documents = ROW_COUNT;

  -- Razão: valores e datas intactos (o DRE e os saldos fecham igual); só a descrição que cita a pessoa.
  UPDATE public.fin_ledger_entries e
     SET description = v_label
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id
     AND (e.party_id = p_party_id OR EXISTS (
       SELECT 1 FROM public.fin_documents d
        WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id AND d.party_id = p_party_id))
     AND e.description IS DISTINCT FROM v_label
     AND dz23_private.f3_privacy_text_identifies_any(e.description, v_pattern, v_documents);
  GET DIAGNOSTICS c_ledger = ROW_COUNT;

  -- Cobranças das parcelas da pessoa: o pagador vira a marca; a guarda é a do título.
  UPDATE public.fin_charges c
     SET payer = pg_catalog.jsonb_build_object('anonymized', true, 'protocol', p_protocol, 'name', v_label,
                   'document', NULL, 'email', NULL, 'phone', NULL, 'address', NULL),
         description = CASE WHEN dz23_private.f3_privacy_text_identifies_any(c.description, v_pattern, v_documents) THEN v_label ELSE c.description END,
         retention_until = GREATEST(c.retention_until, d.retention_until),
         updated_by = c_actor
    FROM public.fin_installments i
    JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id
     AND i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
     AND d.party_id = p_party_id;
  GET DIAGNOSTICS c_charges = ROW_COUNT;

  -- Extrato: as linhas da pessoa são as do registro de guarda deste pedido (o serviço achou pelo documento,
  -- pela conciliação ou pelo nome). O nome da contraparte vira o rótulo; o documento sai; valor e data ficam.
  UPDATE public.fin_bank_transactions t
     SET counterparty_name = CASE WHEN t.counterparty_name IS NULL THEN NULL ELSE v_label END,
         counterparty_document = NULL,
         description = CASE
           WHEN dz23_private.f3_privacy_text_identifies_any(t.description, v_pattern, v_documents)
             OR dz23_private.f3_privacy_text_identifies(t.description, NULL, rr.retained_document_value)
             OR (NULLIF(dz23_private.search_normalize(t.counterparty_name), '') IS NOT NULL
                 AND pg_catalog.strpos(dz23_private.search_normalize(t.description), dz23_private.search_normalize(t.counterparty_name)) > 0)
           THEN v_label ELSE t.description END,
         retention_until = GREATEST(t.retention_until, rr.retention_until),
         updated_by = c_actor
    FROM public.privacy_retention_records rr
   WHERE rr.tenant_id = p_tenant_id AND rr.company_id = p_company_id AND rr.request_id = v_request AND rr.party_id = p_party_id
     AND rr.source = 'fin_bank_transaction'
     AND t.tenant_id = p_tenant_id AND t.company_id = p_company_id AND t.id::text = rr.source_id;
  GET DIAGNOSTICS c_transactions = ROW_COUNT;

  -- Pix Automático: fica (guarda pelo registro deste pedido ou, sem ele, pela classe do contrato — F3-GUARDA).
  UPDATE public.fin_pix_mandates m
     SET retention_until = GREATEST(m.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = m.tenant_id AND rr.company_id = m.company_id AND rr.request_id = v_request
               AND rr.source = 'fin_pix_mandate' AND rr.source_id = m.id::text),
           dz23_private.privacy_retention_until('contrato', GREATEST(m.start_date, m.end_date, dz23_private.privacy_business_date(p_tenant_id, p_company_id, m.authorized_at),
             dz23_private.privacy_business_date(p_tenant_id, p_company_id, m.cancelled_at))))),
         updated_by = c_actor
   WHERE m.tenant_id = p_tenant_id AND m.company_id = p_company_id AND m.party_id = p_party_id;
  GET DIAGNOSTICS c_mandates = ROW_COUNT;

  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);

  -- Regras aprendidas da conciliação da pessoa (ou com um dos nomes dela): desligadas e sem o nome.
  UPDATE public.fin_reconciliation_rules r
     SET match_text = 'titular anonimizado', active = false, updated_by = c_actor
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND (r.party_id = p_party_id OR (v_normalized IS NOT NULL AND r.match_text = ANY (v_normalized)))
     AND (r.match_text <> 'titular anonimizado' OR r.active);
  GET DIAGNOSTICS c_rules = ROW_COUNT;

  -- Linhas da planilha do financeiro (C7) da pessoa: esvaziadas, como a F2 faz com as outras planilhas.
  UPDATE public.data_import_rows r
     SET raw = '[]'::jsonb, normalized = NULL, errors = '[]'::jsonb, updated_at = pg_catalog.now()
    FROM public.data_import_batches b
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND b.tenant_id = p_tenant_id AND b.company_id = p_company_id AND b.id = r.batch_id
     AND b.target = 'finance-titles'
     AND (r.raw <> '[]'::jsonb OR r.normalized IS NOT NULL OR r.errors <> '[]'::jsonb)
     AND ((r.normalized ->> 'partyId') = p_party_id::text
       OR EXISTS (SELECT 1 FROM public.fin_documents d
                   WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.id = r.record_id AND d.party_id = p_party_id));
  GET DIAGNOSTICS c_import_rows = ROW_COUNT;

  -- Régua (E7, mesma onda): as preferências da pessoa (canais, motivo e o hash do token do link "não quero
  -- mais receber") são apagadas. As mensagens ficam (só canal, situação, horários e o hash do corpo: a E7 não
  -- guarda destinatário nem texto) e a régua não envia para pessoa anonimizada. Só quando a tabela existe.
  IF pg_catalog.to_regclass('public.fin_party_dunning_prefs') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.fin_party_dunning_prefs WHERE tenant_id = $1 AND company_id = $2 AND party_id = $3'
      USING p_tenant_id, p_company_id, p_party_id;
    GET DIAGNOSTICS c_dunning_preferences = ROW_COUNT;
  END IF;

  RETURN pg_catalog.jsonb_build_object('documents', c_documents, 'documentTexts', c_document_texts, 'ledgerEntries', c_ledger,
    'charges', c_charges, 'bankTransactions', c_transactions, 'pixMandates', c_mandates, 'reconciliationRules', c_rules,
    'importRows', c_import_rows, 'dunningPreferences', c_dunning_preferences);
END;
$anonymize$;

CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_dda(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_document text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $anonymize$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd';
  v_version integer;
  v_basis text;
  v_label text;
  v_request uuid;
  v_document text;
  v_count integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL OR p_protocol IS NULL
     OR p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A anonimização do DDA só vale para a empresa da transação e um protocolo LGPD-AAAA-NNNNNN.';
  END IF;
  v_label := 'Titular anonimizado ' || p_protocol;
  -- F3-GUARDA: boleto do DDA é da classe 1 (título; lançado ou não — a matriz propõe prazo curto para o ignorado, a validar,
  -- e a guarda a mais é o lado seguro). Versão vigente e base legal da classe.
  SELECT p.version, p.legal_basis INTO v_version, v_basis
    FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'titulo' ORDER BY p.version DESC LIMIT 1;

  -- Pessoa desta empresa já anonimizada por ESTE protocolo (o nome é o rótulo dele).
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL AND p.name = v_label;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada por este protocolo, nesta empresa, tem o DDA anonimizado.';
  END IF;
  -- O pedido de anonimização/eliminação deste protocolo, em aberto (a transação do serviço fecha depois).
  SELECT r.id INTO v_request
    FROM public.privacy_subject_requests r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.protocol = p_protocol
     AND (r.party_id IS NULL OR r.party_id = p_party_id)
     AND r.type = ANY (ARRAY['anonimizacao', 'eliminacao'])
     AND r.status = ANY (ARRAY['aberto', 'em_andamento'])
     AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN' USING ERRCODE = '42501',
      DETAIL = 'O DDA só é anonimizado dentro do pedido de anonimização ou eliminação em aberto.';
  END IF;

  -- Documento antigo da pessoa (o serviço passa o do cadastro, lido antes de limpar): só letras e dígitos, 8+.
  v_document := NULLIF(pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(p_document, '')), '[^0-9A-Z]', '', 'g'), '');
  IF v_document IS NOT NULL AND pg_catalog.char_length(v_document) < 8 THEN
    v_document := NULL;
  END IF;

  -- Guarda: nome e documento que saem da tela, por boleto (prazo da classe 1 pelo vencimento ou pela decisão, F3-GUARDA).
  INSERT INTO public.privacy_retention_records (tenant_id, company_id, request_id, party_id, source, source_id, retained_name,
      retained_document_kind, retained_document_value, retention_until, legal_basis, created_by, updated_by, policy_class, policy_version)
  SELECT b.tenant_id, b.company_id, v_request, p_party_id, 'fin_dda_boleto', b.id::text, b.beneficiary_name,
         CASE WHEN b.beneficiary_document ~ '^[0-9]{11}$' THEN 'cpf' WHEN b.beneficiary_document ~ '^[0-9A-Z]{12}[0-9]{2}$' THEN 'cnpj' END,
         CASE WHEN b.beneficiary_document ~ '^[0-9]{11}$' OR b.beneficiary_document ~ '^[0-9A-Z]{12}[0-9]{2}$' THEN b.beneficiary_document END,
         dz23_private.privacy_retention_until('titulo', GREATEST(b.due_date, dz23_private.privacy_business_date(p_tenant_id, p_company_id, b.decided_at))),
         v_basis, c_actor, c_actor, 'titulo', v_version
    FROM public.fin_dda_boletos b
   WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id
     AND (b.party_id = p_party_id OR (v_document IS NOT NULL AND b.beneficiary_document = v_document))
     AND b.beneficiary_name IS DISTINCT FROM v_label
  ON CONFLICT (tenant_id, company_id, source, source_id) DO NOTHING;

  -- A exceção das guardas: chave local da transação, ligada só em volta da gravação.
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);
  UPDATE public.fin_dda_boletos b
     SET beneficiary_name = v_label,
         beneficiary_document = '',
         retention_until = GREATEST(b.retention_until, COALESCE(
           (SELECT rr.retention_until FROM public.privacy_retention_records rr
             WHERE rr.tenant_id = b.tenant_id AND rr.company_id = b.company_id AND rr.source = 'fin_dda_boleto' AND rr.source_id = b.id::text),
           dz23_private.privacy_retention_until('titulo', GREATEST(b.due_date, dz23_private.privacy_business_date(p_tenant_id, p_company_id, b.decided_at))))),
         updated_by = c_actor
   WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id
     AND (b.party_id = p_party_id OR (v_document IS NOT NULL AND b.beneficiary_document = v_document))
     AND b.beneficiary_name IS DISTINCT FROM v_label;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);
  RETURN v_count;
END;
$anonymize$;

CREATE OR REPLACE FUNCTION dz23_private.privacy_purge_expired(p_tenant_id text, p_company_id text, p_mode text, p_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  c_actor CONSTANT text := 'sistema:lgpd-expurgo';
  c_file_label CONSTANT text := 'arquivo original eliminado ao fim da guarda (LGPD)';
  v_today date := dz23_private.privacy_business_date(p_tenant_id, p_company_id, pg_catalog.now());
  v_run uuid := pg_catalog.gen_random_uuid();
  v_version integer;
  v_item record;
  v_holds text[];
  v_until date;
  r_expired integer := 0;
  r_held integer := 0;
  r_postponed integer := 0;
  r_done integer := 0;
  f_expired integer := 0;
  f_held integer := 0;
  f_postponed integer := 0;
  f_done integer := 0;
  v_notices integer := 0;
  v_ledger integer := 0;
  v_counts jsonb;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'O expurgo só vale para a empresa da transação.';
  END IF;
  IF p_mode IS NULL OR p_mode <> ALL (ARRAY['simular', 'real']) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_MODE_INVALID' USING ERRCODE = '22023', DETAIL = 'Modo: simular (só conta) ou real (elimina).';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_LIMIT_INVALID' USING ERRCODE = '22023', DETAIL = 'Lote entre 1 e 500.';
  END IF;
  SELECT pg_catalog.max(p.version) INTO v_version FROM public.privacy_retention_policies AS p;

  -- 1. Registros de guarda vencidos: sem trava e com o prazo de hoje ainda vencido → eliminados (modo real).
  FOR v_item IN
    SELECT r.id, r.source, r.policy_class, r.policy_version
      FROM public.privacy_retention_records AS r
     WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.retention_until < v_today
     ORDER BY r.retention_until, r.id
  LOOP
    v_holds := dz23_private.privacy_retention_record_holds(p_tenant_id, p_company_id, v_item.id);
    IF pg_catalog.cardinality(v_holds) > 0 THEN
      r_held := r_held + 1;
      CONTINUE;
    END IF;
    v_until := dz23_private.privacy_retention_record_until(p_tenant_id, p_company_id, v_item.id);
    IF v_until >= v_today THEN
      r_postponed := r_postponed + 1;
      CONTINUE;
    END IF;
    r_expired := r_expired + 1;
    IF p_mode = 'real' AND r_done < p_limit THEN
      DELETE FROM public.privacy_retention_records AS r
       WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.id = v_item.id;
      INSERT INTO public.privacy_purge_events (tenant_id, company_id, run_id, policy_class, policy_version, source, source_id, action, retention_until)
      VALUES (p_tenant_id, p_company_id, v_run, COALESCE(v_item.policy_class, dz23_private.privacy_retention_source_class(v_item.source)),
              v_item.policy_version, 'privacy_retention_record', v_item.id::text, 'eliminado', v_until);
      r_done := r_done + 1;
    END IF;
  END LOOP;

  -- 2. Arquivo original do extrato (classe 3): o conteúdo nunca foi gravado; o nome vira o rótulo, o SHA-256 fica.
  --    Linha conciliada com título segue o título (trava dele trava o arquivo); processo ligado ao arquivo também trava.
  FOR v_item IN
    SELECT s.id, s.period_to
      FROM public.fin_statement_imports AS s
     WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id
       AND s.source = ANY (ARRAY['ofx', 'csv']) AND s.file_name IS DISTINCT FROM c_file_label
       AND dz23_private.privacy_retention_until('extrato', s.period_to) < v_today
     ORDER BY s.period_to, s.id
  LOOP
    v_until := dz23_private.privacy_retention_until('extrato', v_item.period_to,
      ARRAY(SELECT dz23_private.privacy_document_retention(p_tenant_id, p_company_id, x.document_id)
              FROM (SELECT DISTINCT d.document_id
                      FROM public.fin_bank_transactions AS t,
                           pg_catalog.unnest(dz23_private.privacy_bank_transaction_documents(p_tenant_id, p_company_id, t.id)) AS d(document_id)
                     WHERE t.tenant_id = p_tenant_id AND t.company_id = p_company_id AND t.import_id = v_item.id) AS x),
      EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
               WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id AND h.released_at IS NULL
                 AND h.source = 'fin_statement_import' AND h.source_id = v_item.id::text));
    IF v_until IS NULL THEN
      f_held := f_held + 1;
      CONTINUE;
    END IF;
    IF v_until >= v_today THEN
      f_postponed := f_postponed + 1;
      CONTINUE;
    END IF;
    f_expired := f_expired + 1;
    IF p_mode = 'real' AND f_done < p_limit THEN
      UPDATE public.fin_statement_imports AS s SET file_name = c_file_label
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.id = v_item.id;
      INSERT INTO public.privacy_purge_events (tenant_id, company_id, run_id, policy_class, policy_version, source, source_id, action, retention_until)
      VALUES (p_tenant_id, p_company_id, v_run, 'extrato', v_version, 'fin_statement_import', v_item.id::text, 'arquivo_eliminado', v_until);
      f_done := f_done + 1;
    END IF;
  END LOOP;

  -- 3. Aviso do provedor (classe 4): o corpo bruto nunca é gravado (só payload_sha256): só conta os que passaram do prazo.
  SELECT pg_catalog.count(*)::integer INTO v_notices
    FROM public.provider_webhook_events AS e
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.status <> 'recebido'
     AND dz23_private.privacy_retention_until('aviso_provedor', dz23_private.privacy_business_date(p_tenant_id, p_company_id, e.received_at)) < v_today;

  -- 4. Razão (classe 2): NUNCA apagado (só-inserção); conta o que passou do mínimo, para a decisão da dona + contador.
  SELECT pg_catalog.count(*)::integer INTO v_ledger
    FROM public.fin_ledger_entries AS e
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id
     AND dz23_private.privacy_retention_until('razao', e.entry_date) < v_today;

  v_counts := pg_catalog.jsonb_build_object(
    'runId', v_run, 'mode', p_mode, 'businessDate', v_today, 'policyVersion', v_version,
    'retentionRecords', pg_catalog.jsonb_build_object('expired', r_expired, 'held', r_held, 'postponed', r_postponed, 'eliminated', r_done),
    'statementFiles', pg_catalog.jsonb_build_object('expired', f_expired, 'held', f_held, 'postponed', f_postponed, 'eliminated', f_done),
    'providerNotices', pg_catalog.jsonb_build_object('pastPolicy', v_notices, 'bodyStored', false, 'eliminated', 0),
    'ledgerPendingDecision', v_ledger,
    'remaining', CASE WHEN p_mode = 'real' THEN (r_expired - r_done) + (f_expired - f_done) ELSE 0 END);
  INSERT INTO public.privacy_purge_runs (id, tenant_id, company_id, mode, business_date, policy_version, counts, created_by)
  VALUES (v_run, p_tenant_id, p_company_id, p_mode, v_today, v_version, v_counts, c_actor);
  RETURN v_counts;
END;
$purge$;


-- Falha fechada: tudo no lugar.
DO $f3fix9_check$
DECLARE
  v_def text;
  v_name text;
  v_src text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.accounting_events'::pg_catalog.regclass AND c.conname = 'accounting_events_timezone_check' AND c.convalidated;
  IF v_def IS NULL OR pg_catalog.strpos(v_def, 'is_business_time_zone(timezone)') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_FIX9_UP_CHECK:accounting_events_timezone_check:%', COALESCE(v_def, 'ausente');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.fin_settlements'::pg_catalog.regclass AND c.conname = 'fin_settlements_charges_snapshot_check' AND c.convalidated) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX9_UP_CHECK:fin_settlements_charges_snapshot_check';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fin_statement_imports'::pg_catalog.regclass AND a.attname = 'insert_seq' AND a.attidentity = 'a' AND a.attnotnull) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX9_UP_CHECK:fin_statement_imports.insert_seq';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['privacy_document_fact_date', 'f3_anonymize_party_finance', 'f3_anonymize_party_dda', 'privacy_purge_expired'] LOOP
    SELECT p.prosrc INTO v_src FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
     WHERE n.nspname = 'dz23_private' AND p.proname = v_name;
    IF v_src IS NULL OR pg_catalog.strpos(v_src, 'America/Sao_Paulo') > 0 OR pg_catalog.strpos(v_src, 'privacy_business_date') = 0 THEN
      RAISE EXCEPTION 'DZ23_F3_FIX9_UP_CHECK:%', v_name;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
              WHERE n.nspname = 'dz23_private' AND p.proname = 'privacy_business_date'
                AND (p.prosecdef OR p.proowner <> 'dz23_migrator'::pg_catalog.regrole
                     OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE'))) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX9_UP_CHECK:privacy_business_date';
  END IF;
END
$f3fix9_check$;

SET LOCAL search_path TO DEFAULT;
