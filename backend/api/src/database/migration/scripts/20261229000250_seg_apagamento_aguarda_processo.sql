-- SEG-13 (R-SEG-19): o apagamento a pedido do titular espera enquanto houver processo aberto ligado à pessoa.
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- public.privacy_erase_suspensions: uma linha por pedido que precisou esperar: desde quando, por quais processos (hold_ids, de
-- privacy_legal_holds) e motivos, quando foi retomado e, se for o caso, a decisão de quem administra a empresa de seguir assim mesmo
-- (motivo, quem e quando). A decisão vale só para os processos citados nela (decided_holds); qualquer outro faz o pedido esperar.
-- O gatilho garante no banco que a decisão cita processo aberto da mesma empresa, só cresce e leva a hora do servidor.
--
-- public.privacy_legal_hold_links: o que cada processo aberto alcança: a pessoa e os telefones dela, os de quando ele foi registrado e
-- os que ela vier a ter enquanto ele correr. Editar o cadastro continua livre; a conversa do número antigo continua guardada. Quem grava
-- são os gatilhos (cadastro, contatos e processo); encerrado o processo ou anonimizada a pessoa, os telefones somem daqui.
-- Registrar processo espera quem está conferindo processos para apagar (trava por empresa) e quem confere depois já o vê.
--
-- dz23_private.phone_keys: os números de um texto (ramal, dois no campo, com ou sem país, DDD, 0 e nono dígito), a mesma leitura do servidor
-- (backend/shared/src/phone-numbers.ts), com a mesma tabela de casos. O que não dá para ler fica com "?" na frente: aparece como dúvida.
--
-- RLS: ENABLE + FORCE, só a empresa da sessão. dz23_app sem DELETE e sem trocar o pedido nem a pessoa; dos vínculos, só leitura.
-- Dados: preenche os vínculos dos processos já abertos com o cadastro de hoje; nenhuma linha existente muda. Reversão manual: scripts/down/20261229000250_seg_apagamento_aguarda_processo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segproc_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segproc_role$;

CREATE TABLE public.privacy_erase_suspensions (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    request_id uuid NOT NULL,
    party_id uuid NOT NULL,
    reasons text[] NOT NULL,
    hold_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    suspended_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    resumed_at timestamp with time zone,
    decision_reason text,
    decided_by text,
    decided_at timestamp with time zone,
    decided_holds uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT privacy_erase_suspensions_pkey PRIMARY KEY (tenant_id, company_id, request_id),
    CONSTRAINT privacy_erase_suspensions_request_fkey FOREIGN KEY (tenant_id, company_id, request_id)
      REFERENCES public.privacy_subject_requests(tenant_id, company_id, id),
    CONSTRAINT privacy_erase_suspensions_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT privacy_erase_suspensions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT privacy_erase_suspensions_reasons_check CHECK (pg_catalog.cardinality(reasons) BETWEEN 1 AND 5
      AND reasons <@ ARRAY['processo_judicial', 'processo_administrativo', 'fiscalizacao', 'parcelamento_fiscal', 'outro']),
    CONSTRAINT privacy_erase_suspensions_decision_check CHECK ((decision_reason IS NULL AND decided_by IS NULL AND decided_at IS NULL AND pg_catalog.cardinality(decided_holds) = 0)
      OR (decision_reason IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND pg_catalog.cardinality(decided_holds) > 0
          AND pg_catalog.char_length(pg_catalog.btrim(decision_reason)) >= 10 AND pg_catalog.char_length(decision_reason) <= 1000 AND pg_catalog.char_length(decided_by) BETWEEN 1 AND 200)),
    CONSTRAINT privacy_erase_suspensions_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);
COMMENT ON TABLE public.privacy_erase_suspensions IS 'SEG-13 (R-SEG-19): pedido de apagamento à espera do fim de um processo ligado à pessoa, ou retomado por decisão registrada.';
CREATE INDEX privacy_erase_suspensions_waiting_idx ON public.privacy_erase_suspensions USING btree (tenant_id, company_id, party_id) WHERE (resumed_at IS NULL);

-- SECURITY INVOKER: vale para o app e para o dono; quem grava só enxerga os processos da própria empresa.
CREATE FUNCTION dz23_private.privacy_erase_suspension_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_new uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.decided_at IS NOT NULL OR NEW.decision_reason IS NOT NULL OR NEW.decided_by IS NOT NULL OR pg_catalog.cardinality(NEW.decided_holds) > 0 THEN
      RAISE EXCEPTION 'PRIVACY_ERASE_DECISION_INVALID' USING ERRCODE = '42501', DETAIL = 'A espera nasce sem decisão.';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.decision_reason, NEW.decided_by, NEW.decided_at, NEW.decided_holds)
     IS NOT DISTINCT FROM ROW(OLD.decision_reason, OLD.decided_by, OLD.decided_at, OLD.decided_holds) THEN
    RETURN NEW;
  END IF;
  v_new := ARRAY(SELECT DISTINCT item FROM pg_catalog.unnest(NEW.decided_holds) AS item WHERE item <> ALL (OLD.decided_holds));
  IF NOT (NEW.decided_holds @> OLD.decided_holds) OR pg_catalog.cardinality(v_new) = 0
     OR (SELECT pg_catalog.count(*) FROM public.privacy_legal_holds AS h
          WHERE h.tenant_id = NEW.tenant_id AND h.company_id = NEW.company_id AND h.released_at IS NULL AND h.id = ANY (v_new)) <> pg_catalog.cardinality(v_new) THEN
    RAISE EXCEPTION 'PRIVACY_ERASE_DECISION_INVALID' USING ERRCODE = '42501',
      DETAIL = 'A decisão cita processos abertos da mesma empresa; a anterior não se altera.';
  END IF;
  NEW.decided_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.privacy_erase_suspension_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_erase_suspension_guard() FROM PUBLIC;
CREATE TRIGGER trg_privacy_erase_suspensions_guard BEFORE INSERT OR UPDATE ON public.privacy_erase_suspensions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_erase_suspension_guard();

ALTER TABLE public.privacy_erase_suspensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_erase_suspensions FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erase_suspensions_app_select ON public.privacy_erase_suspensions FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_suspensions_app_insert ON public.privacy_erase_suspensions FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_suspensions_app_update ON public.privacy_erase_suspensions FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_suspensions_migrator ON public.privacy_erase_suspensions TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.privacy_erase_suspensions FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_erase_suspensions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.privacy_erase_suspensions TO dz23_app;
GRANT UPDATE (reasons, hold_ids, suspended_at, resumed_at, decision_reason, decided_by, decided_at, decided_holds, updated_at) ON TABLE public.privacy_erase_suspensions TO dz23_app;

CREATE TABLE public.privacy_legal_hold_links (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    hold_id uuid NOT NULL,
    kind text NOT NULL,
    value text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT privacy_legal_hold_links_pkey PRIMARY KEY (tenant_id, company_id, hold_id, kind, value),
    CONSTRAINT privacy_legal_hold_links_hold_fkey FOREIGN KEY (hold_id) REFERENCES public.privacy_legal_holds(id) ON DELETE CASCADE,
    CONSTRAINT privacy_legal_hold_links_value_check CHECK ((kind = 'party' AND value ~ '^[0-9a-f-]{36}$') OR (kind = 'phone' AND value ~ '^([?][0-9]{1,40}|[0-9]{8,40})$'))
);
COMMENT ON TABLE public.privacy_legal_hold_links IS 'SEG-13 (R-SEG-19): a pessoa e os telefones que cada processo aberto alcança (telefone como dz23_private.phone_keys o lê).';
CREATE INDEX privacy_legal_hold_links_value_idx ON public.privacy_legal_hold_links USING btree (tenant_id, company_id, kind, value);

ALTER TABLE public.privacy_legal_hold_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_legal_hold_links FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_legal_hold_links_app_select ON public.privacy_legal_hold_links FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_legal_hold_links_migrator ON public.privacy_legal_hold_links TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.privacy_legal_hold_links FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_legal_hold_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.privacy_legal_hold_links TO dz23_app;

-- Um número, em grupos de dígitos separados por um espaço: completo (55 + DDD + número, com o nono dígito do celular, ou de outro país, só com o
-- "+" na frente) ou, com p_local, sem o DDD. Sem o "+", só é completo o que é claramente daqui: DDD que existe, tamanho certo e separado como aqui.
CREATE FUNCTION dz23_private.phone_key(p_groups text, p_plus boolean, p_local boolean) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $phone_key$
DECLARE
  v_digits text := replace(p_groups, ' ', '');
  v_found text[];
BEGIN
  IF p_local THEN
    IF p_plus OR p_groups !~ '^(9 ?[0-9]{4} ?[0-9]{4}|[2-9][0-9]{3} ?[0-9]{4})$' THEN RETURN NULL; END IF;
    RETURN CASE WHEN v_digits ~ '^[6-9][0-9]{7}$' THEN '9' || v_digits ELSE v_digits END;
  END IF;
  IF p_plus AND v_digits NOT LIKE '55%' THEN RETURN CASE WHEN v_digits ~ '^[1-9][0-9]{9,14}$' THEN v_digits END; END IF;
  v_found := regexp_match(CASE WHEN p_plus THEN v_digits ELSE p_groups END, '^((?:00 ?)?55 ?)?(?:0 ?(?:[1-9][0-9] ?)?)?'
    '(1[1-9]|2[12478]|3[1-578]|4[1-9]|5[1345]|6[1-9]|7[134579]|8[1-9]|9[1-9]) ?(9 ?[0-9]{4} ?[0-9]{4}|[2-9][0-9]{3} ?[0-9]{4})$');
  IF v_found IS NULL OR (p_plus AND v_found[1] IS NULL) THEN RETURN NULL; END IF;
  v_digits := replace(v_found[3], ' ', '');
  RETURN '55' || v_found[2] || CASE WHEN v_digits ~ '^[6-9][0-9]{7}$' THEN '9' ELSE '' END || v_digits;
END;
$phone_key$;

CREATE FUNCTION dz23_private.phone_keys(p_text text) RETURNS text[]
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $phone_keys$
DECLARE
  v_text text;
  v_part text;
  v_plus boolean;
  v_groups text[];
  v_count integer;
  v_end integer;
  v_key text;
  v_from text[];
  v_keys text[] := '{}';
  v_unread text[] := '{}';
  v_loose text := '';
BEGIN
  IF p_text IS NULL THEN RETURN '{}'; END IF;
  v_text := regexp_replace(lower(normalize(p_text, NFKC)), '[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]', '', 'g');
  v_text := regexp_replace(regexp_replace(v_text, '\s', ' ', 'g'), '(^|[^a-z])(ramais|ramal|ram|rml|ext|r|x|#)[ .:]*[0-9]{1,6}(?![0-9])', '\1;', 'g');
  v_text := replace(regexp_replace(v_text, '[^0-9 +().\u2010-\u2015\u2212-]+', ';', 'g'), '+', ';+');
  FOREACH v_part IN ARRAY string_to_array(v_text, ';') LOOP
    v_plus := v_part LIKE '+%';
    v_groups := ARRAY(SELECT m.digits[1] FROM regexp_matches(v_part, '[0-9]+', 'g') AS m(digits));
    v_count := cardinality(v_groups);
    CONTINUE WHEN v_count = 0;
    -- Os números do trecho, do fim para o começo (chaves separadas por vírgula); nulo se sobra algum grupo.
    v_from := array_fill(NULL::text, ARRAY[v_count + 1]);
    v_from[v_count + 1] := '';
    FOR v_start IN REVERSE v_count..1 LOOP
      FOR v_try IN 0..1 LOOP
        v_end := least(v_count, v_start + 14);
        WHILE v_from[v_start] IS NULL AND v_end >= v_start LOOP
          IF v_from[v_end + 1] IS NOT NULL THEN
            v_key := dz23_private.phone_key(array_to_string(v_groups[v_start:v_end], ' '), v_plus AND v_start = 1, v_try = 1);
            -- O de outro país não tem tamanho certo: só vale se o trecho acaba nele.
            IF v_key IS NOT NULL AND (NOT (v_plus AND v_start = 1) OR v_key LIKE '55%' OR v_end = v_count) THEN
              v_from[v_start] := v_key || ',' || v_from[v_end + 1];
            END IF;
          END IF;
          v_end := v_end - 1;
        END LOOP;
      END LOOP;
    END LOOP;
    -- Um a três dígitos soltos logo antes podem ser o código de outro país: o trecho inteiro fica ilegível.
    IF v_from[1] IS NOT NULL AND (v_plus OR v_loose !~ '^[1-9][0-9]{0,2}$') THEN
      v_keys := v_keys || string_to_array(rtrim(v_from[1], ','), ',');
      v_unread := v_unread || v_loose;
      v_loose := '';
    ELSIF length(v_loose) <= 3 THEN
      v_loose := v_loose || array_to_string(v_groups, '');
    ELSE
      v_unread := v_unread || v_loose;
      v_loose := array_to_string(v_groups, '');
    END IF;
  END LOOP;
  v_unread := v_unread || v_loose;
  -- Um ou dois dígitos soltos ao lado de um número não são telefone.
  v_groups := ARRAY(SELECT digits FROM unnest(v_unread) AS digits WHERE length(digits) > 2);
  IF cardinality(v_keys) + cardinality(v_groups) = 0 AND array_to_string(v_unread, '') <> '' THEN
    v_groups := ARRAY[array_to_string(v_unread, '')];
  END IF;
  RETURN ARRAY(SELECT item FROM (SELECT unnest(v_keys) AS item UNION SELECT '?' || substr(digits, 1, 40) FROM unnest(v_groups) AS digits) AS unique_keys ORDER BY item COLLATE "C");
END;
$phone_keys$;

-- De quem é o processo: a pessoa citada nele ou a do documento citado.
CREATE FUNCTION dz23_private.privacy_legal_hold_parties(p_tenant text, p_company text, p_party uuid, p_source text, p_source_id text) RETURNS SETOF uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $parties$
  SELECT found.party_id FROM (
    SELECT p_party AS party_id
    UNION SELECT d.party_id FROM public.sales_documents AS d WHERE p_source = 'sales_document' AND d.tenant_id = p_tenant AND d.company_id = p_company AND d.id::text = p_source_id
    UNION SELECT d.party_id FROM public.sales_contracts AS d WHERE p_source = 'sales_contract' AND d.tenant_id = p_tenant AND d.company_id = p_company AND d.id::text = p_source_id
    UNION SELECT d.party_id FROM public.fin_documents AS d WHERE p_source = 'fin_document' AND d.tenant_id = p_tenant AND d.company_id = p_company AND d.id::text = p_source_id
    UNION SELECT d.party_id FROM public.fin_documents AS d JOIN public.fin_installments AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
           WHERE p_source = 'receivable' AND d.tenant_id = p_tenant AND d.company_id = p_company AND i.id::text = p_source_id
    UNION SELECT d.party_id FROM public.fin_pix_mandates AS d WHERE p_source = 'fin_pix_mandate' AND d.tenant_id = p_tenant AND d.company_id = p_company AND d.id::text = p_source_id
    UNION SELECT d.party_id FROM public.fin_dda_boletos AS d WHERE p_source = 'fin_dda_boleto' AND d.tenant_id = p_tenant AND d.company_id = p_company AND d.id::text = p_source_id
    UNION SELECT d.party_id FROM public.privacy_retention_records AS d WHERE d.tenant_id = p_tenant AND d.company_id = p_company AND d.source = p_source AND d.source_id = p_source_id
  ) AS found WHERE found.party_id IS NOT NULL
$parties$;

-- Guarda no processo a pessoa e os telefones que ela tem agora.
CREATE FUNCTION dz23_private.privacy_legal_hold_remember(p_hold uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $remember$
  WITH reached AS (
    SELECT h.tenant_id, h.company_id, h.id AS hold_id, found.party_id
      FROM public.privacy_legal_holds AS h
     CROSS JOIN LATERAL dz23_private.privacy_legal_hold_parties(h.tenant_id, h.company_id, h.party_id, h.source, h.source_id) AS found(party_id)
     WHERE h.id = p_hold AND h.released_at IS NULL
  ), phones AS (
    SELECT r.tenant_id, r.company_id, r.hold_id, pg_catalog.unnest(dz23_private.phone_keys(v.phone)) AS value
      FROM reached AS r JOIN public.parties AS p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id AND p.id = r.party_id AND p.anonymized_at IS NULL
     CROSS JOIN LATERAL (SELECT p.phone UNION ALL SELECT p.mobile
        UNION ALL SELECT t.phone FROM public.party_contacts AS t WHERE t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id) AS v(phone)
  )
  INSERT INTO public.privacy_legal_hold_links (tenant_id, company_id, hold_id, kind, value)
  SELECT r.tenant_id, r.company_id, r.hold_id, 'party', r.party_id::text FROM reached AS r
  UNION
  SELECT f.tenant_id, f.company_id, f.hold_id, 'phone', f.value FROM phones AS f
  ON CONFLICT DO NOTHING
$remember$;

CREATE FUNCTION dz23_private.privacy_legal_hold_links_of_hold() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $of_hold$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dz23:legal_holds:' || NEW.tenant_id || ':' || NEW.company_id, 0));
    PERFORM dz23_private.privacy_legal_hold_remember(NEW.id);
  ELSIF NEW.released_at IS NOT NULL THEN
    DELETE FROM public.privacy_legal_hold_links WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND hold_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$of_hold$;

-- Telefone que a pessoa teve ou passou a ter com processo aberto fica guardado nele.
CREATE FUNCTION dz23_private.privacy_legal_hold_links_of_party() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $of_party$
DECLARE
  v_tenant text;
  v_company text;
  v_party uuid;
  v_phones text[];
  v_holds uuid[];
  v_anonymized timestamp with time zone;
BEGIN
  IF TG_TABLE_NAME = 'parties' THEN
    v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_party := NEW.id;
    IF NEW.anonymized_at IS NULL AND ROW(NEW.phone, NEW.mobile) IS NOT DISTINCT FROM ROW(OLD.phone, OLD.mobile) THEN
      RETURN NULL;
    END IF;
    v_phones := ARRAY[OLD.phone, OLD.mobile, NEW.phone, NEW.mobile];
  ELSE
    IF TG_OP = 'DELETE' THEN
      v_tenant := OLD.tenant_id; v_company := OLD.company_id; v_party := OLD.party_id; v_phones := ARRAY[OLD.phone];
    ELSIF TG_OP = 'INSERT' THEN
      v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_party := NEW.party_id; v_phones := ARRAY[NEW.phone];
    ELSE
      v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_party := NEW.party_id; v_phones := ARRAY[OLD.phone, NEW.phone];
    END IF;
  END IF;
  v_holds := ARRAY(SELECT h.id FROM public.privacy_legal_holds AS h
    WHERE h.tenant_id = v_tenant AND h.company_id = v_company AND h.released_at IS NULL
      AND (EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l
                    WHERE l.tenant_id = v_tenant AND l.company_id = v_company AND l.hold_id = h.id AND l.kind = 'party' AND l.value = v_party::text)
           OR (h.source IS NOT NULL AND v_party IN (SELECT dz23_private.privacy_legal_hold_parties(h.tenant_id, h.company_id, h.party_id, h.source, h.source_id)))));
  IF pg_catalog.cardinality(v_holds) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT p.anonymized_at INTO v_anonymized FROM public.parties AS p WHERE p.tenant_id = v_tenant AND p.company_id = v_company AND p.id = v_party;
  IF v_anonymized IS NOT NULL THEN
    DELETE FROM public.privacy_legal_hold_links WHERE tenant_id = v_tenant AND company_id = v_company AND hold_id = ANY (v_holds) AND kind = 'phone';
    RETURN NULL;
  END IF;
  INSERT INTO public.privacy_legal_hold_links (tenant_id, company_id, hold_id, kind, value)
  SELECT DISTINCT v_tenant, v_company, hold.id, 'phone', found.value
    FROM pg_catalog.unnest(v_holds) AS hold(id)
   CROSS JOIN (SELECT pg_catalog.unnest(dz23_private.phone_keys(item.phone)) AS value FROM pg_catalog.unnest(v_phones) AS item(phone)) AS found
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$of_party$;

-- Telefone que a pessoa usou antes do registro e já não está no cadastro, informado por quem registra o processo.
CREATE FUNCTION dz23_private.privacy_legal_hold_add_phones(p_hold uuid, p_phones text[]) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $add_phones$
  INSERT INTO public.privacy_legal_hold_links (tenant_id, company_id, hold_id, kind, value)
  SELECT DISTINCT h.tenant_id, h.company_id, h.id, 'phone', found.value
    FROM public.privacy_legal_holds AS h
   CROSS JOIN (SELECT pg_catalog.unnest(dz23_private.phone_keys(item.phone)) AS value FROM pg_catalog.unnest(p_phones) AS item(phone)) AS found
   WHERE h.id = p_hold AND h.released_at IS NULL
     AND h.tenant_id = pg_catalog.current_setting('dz23.tenant_id', true) AND h.company_id = pg_catalog.current_setting('dz23.company_id', true)
  ON CONFLICT DO NOTHING
$add_phones$;

DO $segproc_owner$
DECLARE
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['phone_key(text, boolean, boolean)', 'phone_keys(text)', 'privacy_legal_hold_parties(text, text, uuid, text, text)', 'privacy_legal_hold_remember(uuid)', 'privacy_legal_hold_links_of_hold()', 'privacy_legal_hold_links_of_party()', 'privacy_legal_hold_add_phones(uuid, text[])'] LOOP
    EXECUTE 'ALTER FUNCTION dz23_private.' || v_function || ' OWNER TO dz23_migrator';
    EXECUTE 'REVOKE ALL ON FUNCTION dz23_private.' || v_function || ' FROM PUBLIC';
  END LOOP;
END
$segproc_owner$;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_legal_hold_add_phones(uuid, text[]) TO dz23_app;

CREATE TRIGGER trg_privacy_legal_holds_links AFTER INSERT OR UPDATE OF released_at ON public.privacy_legal_holds
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_hold();
CREATE TRIGGER trg_parties_legal_hold_links AFTER UPDATE OF phone, mobile, anonymized_at ON public.parties
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_party();
CREATE TRIGGER trg_party_contacts_legal_hold_links AFTER INSERT OR DELETE OR UPDATE OF phone ON public.party_contacts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_party();

-- Processos já abertos, de todas as empresas: o cadastro de hoje. A dona das tabelas lê sem o recorte da empresa só neste trecho; se ainda
-- sobrar política no caminho, row_security = off faz a consulta falhar em vez de devolver menos linhas.
LOCK TABLE public.privacy_legal_holds, public.privacy_legal_hold_links, public.parties, public.party_contacts, public.sales_documents, public.sales_contracts, public.fin_documents, public.fin_installments, public.fin_pix_mandates, public.fin_dda_boletos, public.privacy_retention_records IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.privacy_legal_holds NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_legal_hold_links NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.parties NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.party_contacts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sales_documents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contracts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_documents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_installments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_pix_mandates NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dda_boletos NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_retention_records NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $segproc_fill$
DECLARE
  v_missing bigint;
BEGIN
  PERFORM dz23_private.privacy_legal_hold_remember(h.id) FROM public.privacy_legal_holds AS h WHERE h.released_at IS NULL;
  -- Conferência: cada processo aberto, citado pela pessoa ou só pelo documento, tem a pessoa e os telefones dela.
  SELECT pg_catalog.count(*) INTO v_missing
    FROM public.privacy_legal_holds AS h
   CROSS JOIN LATERAL dz23_private.privacy_legal_hold_parties(h.tenant_id, h.company_id, h.party_id, h.source, h.source_id) AS found(party_id)
   WHERE h.released_at IS NULL AND (
     NOT EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l WHERE l.hold_id = h.id AND l.kind = 'party' AND l.value = found.party_id::text)
     OR EXISTS (
       SELECT 1 FROM public.parties AS p
        CROSS JOIN LATERAL (SELECT p.phone UNION ALL SELECT p.mobile
          UNION ALL SELECT t.phone FROM public.party_contacts AS t WHERE t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id) AS v(phone)
        CROSS JOIN LATERAL pg_catalog.unnest(dz23_private.phone_keys(v.phone)) AS found_phone(value)
        WHERE p.tenant_id = h.tenant_id AND p.company_id = h.company_id AND p.id = found.party_id AND p.anonymized_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l
                           WHERE l.hold_id = h.id AND l.kind = 'phone' AND l.value = found_phone.value)));
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_LINKS_BACKFILL_MISSING:%', v_missing;
  END IF;
END
$segproc_fill$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.privacy_legal_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_legal_hold_links FORCE ROW LEVEL SECURITY;
ALTER TABLE public.parties FORCE ROW LEVEL SECURITY;
ALTER TABLE public.party_contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sales_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contracts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_installments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_pix_mandates FORCE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dda_boletos FORCE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_retention_records FORCE ROW LEVEL SECURITY;

-- Conferência final. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segproc_check$
DECLARE
  runtime_role text;
  privilege text;
BEGIN
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.privacy_erase_suspensions'::regclass)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = 'public.privacy_erase_suspensions'::regclass) <> 4 THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_RLS_MISSING';
  END IF;
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', 'public.privacy_erase_suspensions', privilege) <> (privilege IN ('SELECT', 'INSERT')) THEN
      RAISE EXCEPTION 'DZ23_SEG_PROCESSO_APP_PRIVILEGE:%', privilege;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.privacy_erase_suspensions', privilege) THEN
        RAISE EXCEPTION 'DZ23_SEG_PROCESSO_RUNTIME_ACCESS:%:%', runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.privacy_legal_hold_links'::regclass)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = 'public.privacy_legal_hold_links'::regclass) <> 2 THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_LINKS_RLS_MISSING';
  END IF;
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', 'public.privacy_legal_hold_links', privilege) <> (privilege = 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_SEG_PROCESSO_LINKS_APP_PRIVILEGE:%', privilege;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.privacy_legal_hold_links', privilege) THEN
        RAISE EXCEPTION 'DZ23_SEG_PROCESSO_LINKS_RUNTIME_ACCESS:%:%', runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O'
        AND tgname IN ('trg_privacy_legal_holds_links', 'trg_parties_legal_hold_links', 'trg_party_contacts_legal_hold_links')) <> 3 THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_LINKS_TRIGGER_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity
        AND relname IN ('privacy_legal_holds', 'privacy_legal_hold_links', 'parties', 'party_contacts', 'sales_documents', 'sales_contracts', 'fin_documents', 'fin_installments', 'fin_pix_mandates', 'fin_dda_boletos', 'privacy_retention_records')) <> 11 THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_FORCE_MISSING';
  END IF;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.privacy_erase_suspensions', 'party_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_COLUMN_PRIVILEGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.privacy_erase_suspensions'::regclass AND tgname = 'trg_privacy_erase_suspensions_guard' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_GUARD_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_erase_suspension_guard()', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.phone_key(text, boolean, boolean)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.phone_keys(text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_parties(text, text, uuid, text, text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_remember(uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_links_of_hold()', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_links_of_party()', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_add_phones(uuid, text[])', 'EXECUTE') <> (runtime_role = 'dz23_app') THEN
      RAISE EXCEPTION 'DZ23_SEG_PROCESSO_GUARD_ACCESS:%', runtime_role;
    END IF;
  END LOOP;
END
$segproc_check$;

SET LOCAL search_path TO DEFAULT;
