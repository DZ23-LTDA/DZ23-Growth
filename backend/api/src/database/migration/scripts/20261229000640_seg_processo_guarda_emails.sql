-- SEG-13: o processo aberto guarda também os e-mails que a pessoa tem ou teve, como já guarda os telefones, e a leitura do telefone trata o zero
-- solto antes do código de outro país como parte dele. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- dz23_private.email_keys lê os e-mails de um texto do mesmo jeito que backend/shared/src/email-addresses.ts: todos os do campo, em minúsculas e
-- sem o apelido depois do "+". As duas leituras passam pela mesma tabela de casos (backend/tests/helpers/casos-de-email.ts).
--
-- Os processos já abertos ganham os e-mails de hoje. O que é guardado sai junto com o fim do processo ou com a pessoa anonimizada, como o telefone.
--
-- Reversão manual: scripts/down/20261229000640_seg_processo_guarda_emails.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_emails_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAILS_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_emails_role$;

CREATE FUNCTION dz23_private.email_keys(p_text text) RETURNS text[]
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $email_keys$
  SELECT COALESCE(array_agg(DISTINCT found.email COLLATE "C" ORDER BY found.email COLLATE "C"), '{}')
    FROM (SELECT regexp_replace(rtrim(m.item[1], '.'), '^([^+]+)[+][^@]*@', '\1@') AS email
            FROM regexp_matches(lower(normalize(p_text, NFKC)), '([^][[:space:]@,;<>()"''|/\\:]+@[^][[:space:]@,;<>()"''|/\\:]+)', 'g') AS m(item)) AS found
   WHERE length(found.email) <= 320
$email_keys$;
ALTER FUNCTION dz23_private.email_keys(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.email_keys(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION dz23_private.phone_keys(p_text text) RETURNS text[]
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
    -- Um a três dígitos soltos logo antes, com ou sem zeros na frente, podem ser o código de outro país: o trecho inteiro fica ilegível.
    IF v_from[1] IS NOT NULL AND (v_plus OR v_loose !~ '^0*[1-9][0-9]{0,2}$') THEN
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

ALTER TABLE public.privacy_legal_hold_links DROP CONSTRAINT privacy_legal_hold_links_value_check;
ALTER TABLE public.privacy_legal_hold_links ADD CONSTRAINT privacy_legal_hold_links_value_check
  CHECK ((kind = 'party' AND value ~ '^[0-9a-f-]{36}$') OR (kind = 'phone' AND value ~ '^([?][0-9]{1,40}|[0-9]{8,40})$') OR (kind = 'email' AND value ~ '^[^@]+@[^@]+$' AND length(value) <= 320));
COMMENT ON TABLE public.privacy_legal_hold_links IS 'SEG-13 (R-SEG-19): a pessoa, os telefones e os e-mails que cada processo aberto alcança (como dz23_private.phone_keys e email_keys os leem).';

-- Guarda no processo a pessoa, os telefones e os e-mails que ela tem agora.
CREATE OR REPLACE FUNCTION dz23_private.privacy_legal_hold_remember(p_hold uuid) RETURNS void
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
  ), emails AS (
    SELECT r.tenant_id, r.company_id, r.hold_id, pg_catalog.unnest(dz23_private.email_keys(v.email)) AS value
      FROM reached AS r JOIN public.parties AS p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id AND p.id = r.party_id AND p.anonymized_at IS NULL
     CROSS JOIN LATERAL (SELECT p.email
        UNION ALL SELECT t.email FROM public.party_contacts AS t WHERE t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id) AS v(email)
  )
  INSERT INTO public.privacy_legal_hold_links (tenant_id, company_id, hold_id, kind, value)
  SELECT r.tenant_id, r.company_id, r.hold_id, 'party', r.party_id::text FROM reached AS r
  UNION
  SELECT f.tenant_id, f.company_id, f.hold_id, 'phone', f.value FROM phones AS f
  UNION
  SELECT f.tenant_id, f.company_id, f.hold_id, 'email', f.value FROM emails AS f
  ON CONFLICT DO NOTHING
$remember$;

-- Telefone ou e-mail que a pessoa teve ou passou a ter com processo aberto fica guardado nele.
CREATE OR REPLACE FUNCTION dz23_private.privacy_legal_hold_links_of_party() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $of_party$
DECLARE
  v_tenant text;
  v_company text;
  v_party uuid;
  v_phones text[];
  v_emails text[];
  v_holds uuid[];
  v_anonymized timestamp with time zone;
BEGIN
  IF TG_TABLE_NAME = 'parties' THEN
    v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_party := NEW.id;
    IF NEW.anonymized_at IS NULL AND ROW(NEW.phone, NEW.mobile, NEW.email) IS NOT DISTINCT FROM ROW(OLD.phone, OLD.mobile, OLD.email) THEN
      RETURN NULL;
    END IF;
    v_phones := ARRAY[OLD.phone, OLD.mobile, NEW.phone, NEW.mobile]; v_emails := ARRAY[OLD.email, NEW.email];
  ELSE
    IF TG_OP = 'DELETE' THEN
      v_tenant := OLD.tenant_id; v_company := OLD.company_id; v_party := OLD.party_id; v_phones := ARRAY[OLD.phone]; v_emails := ARRAY[OLD.email];
    ELSIF TG_OP = 'INSERT' THEN
      v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_party := NEW.party_id; v_phones := ARRAY[NEW.phone]; v_emails := ARRAY[NEW.email];
    ELSE
      v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_party := NEW.party_id; v_phones := ARRAY[OLD.phone, NEW.phone]; v_emails := ARRAY[OLD.email, NEW.email];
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
    DELETE FROM public.privacy_legal_hold_links WHERE tenant_id = v_tenant AND company_id = v_company AND hold_id = ANY (v_holds) AND kind IN ('phone', 'email');
    RETURN NULL;
  END IF;
  INSERT INTO public.privacy_legal_hold_links (tenant_id, company_id, hold_id, kind, value)
  SELECT DISTINCT v_tenant, v_company, hold.id, found.kind, found.value
    FROM pg_catalog.unnest(v_holds) AS hold(id)
   CROSS JOIN (SELECT 'phone' AS kind, pg_catalog.unnest(dz23_private.phone_keys(item.phone)) AS value FROM pg_catalog.unnest(v_phones) AS item(phone)
               UNION ALL SELECT 'email', pg_catalog.unnest(dz23_private.email_keys(item.email)) FROM pg_catalog.unnest(v_emails) AS item(email)) AS found
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$of_party$;

DROP TRIGGER trg_parties_legal_hold_links ON public.parties;
CREATE TRIGGER trg_parties_legal_hold_links AFTER UPDATE OF phone, mobile, email, anonymized_at ON public.parties
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_party();
DROP TRIGGER trg_party_contacts_legal_hold_links ON public.party_contacts;
CREATE TRIGGER trg_party_contacts_legal_hold_links AFTER INSERT OR DELETE OR UPDATE OF phone, email ON public.party_contacts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_party();

-- Processos já abertos, de todas as empresas. A dona das tabelas lê sem o recorte da empresa só neste trecho; se ainda sobrar política no caminho,
-- row_security = off faz a consulta falhar em vez de devolver menos linhas.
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

DO $seg_emails_fill$
DECLARE
  v_missing bigint;
BEGIN
  PERFORM dz23_private.privacy_legal_hold_remember(h.id) FROM public.privacy_legal_holds AS h WHERE h.released_at IS NULL;
  SELECT pg_catalog.count(*) INTO v_missing
    FROM public.privacy_legal_hold_links AS o JOIN public.parties AS p ON p.tenant_id = o.tenant_id AND p.company_id = o.company_id AND p.id::text = o.value AND p.anonymized_at IS NULL
   CROSS JOIN LATERAL (SELECT p.email UNION ALL SELECT t.email FROM public.party_contacts AS t WHERE t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id) AS v(email)
   CROSS JOIN LATERAL pg_catalog.unnest(dz23_private.email_keys(v.email)) AS found(value)
   WHERE o.kind = 'party' AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l WHERE l.hold_id = o.hold_id AND l.kind = 'email' AND l.value = found.value);
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAILS_BACKFILL_MISSING:%', v_missing;
  END IF;
END
$seg_emails_fill$;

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

-- Conferência final: as travas de volta e nenhum papel de execução com acesso às funções.
DO $seg_emails_check$
DECLARE
  runtime_role text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity
        AND relname IN ('privacy_legal_holds', 'privacy_legal_hold_links', 'parties', 'party_contacts', 'sales_documents', 'sales_contracts', 'fin_documents', 'fin_installments', 'fin_pix_mandates', 'fin_dda_boletos', 'privacy_retention_records')) <> 11 THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAILS_FORCE_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger WHERE tgfoid = 'dz23_private.privacy_legal_hold_links_of_party()'::regprocedure AND tgenabled = 'O') <> 2 THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAILS_TRIGGER_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.email_keys(text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.phone_keys(text)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_remember(uuid)', 'EXECUTE')
       OR pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_legal_hold_links_of_party()', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_EMAILS_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_emails_check$;

SET LOCAL search_path TO DEFAULT;
