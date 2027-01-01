-- Reversão manual da 20261229000640 (não roda no motor). O processo aberto volta a guardar só a pessoa e os telefones, e a leitura do telefone volta à
-- da 20261229000250. Recusa se um processo aberto guarda e-mail que já não está no cadastro: sem ele, a conversa daquele e-mail deixaria de estar
-- protegida.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_emails_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAILS_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_emails_down_role$;

LOCK TABLE public.privacy_legal_holds, public.privacy_legal_hold_links, public.parties, public.party_contacts IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.privacy_legal_hold_links NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.parties NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.party_contacts NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $seg_emails_down$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l WHERE l.kind = 'email' AND NOT EXISTS (
       SELECT 1 FROM public.privacy_legal_hold_links AS o JOIN public.parties AS p ON p.tenant_id = o.tenant_id AND p.company_id = o.company_id AND p.id::text = o.value
         LEFT JOIN public.party_contacts AS t ON t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id
        WHERE o.hold_id = l.hold_id AND o.kind = 'party' AND l.value = ANY (dz23_private.email_keys(p.email) || dz23_private.email_keys(t.email)))) THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAILS_DOWN_DATA' USING HINT = 'Há processo aberto com e-mail que saiu do cadastro. Encerre o processo ou corrija para a frente.';
  END IF;
  DELETE FROM public.privacy_legal_hold_links WHERE kind = 'email';
END
$seg_emails_down$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.privacy_legal_hold_links FORCE ROW LEVEL SECURITY;
ALTER TABLE public.parties FORCE ROW LEVEL SECURITY;
ALTER TABLE public.party_contacts FORCE ROW LEVEL SECURITY;

ALTER TABLE public.privacy_legal_hold_links DROP CONSTRAINT privacy_legal_hold_links_value_check;
ALTER TABLE public.privacy_legal_hold_links ADD CONSTRAINT privacy_legal_hold_links_value_check
  CHECK ((kind = 'party' AND value ~ '^[0-9a-f-]{36}$') OR (kind = 'phone' AND value ~ '^([?][0-9]{1,40}|[0-9]{8,40})$'));
COMMENT ON TABLE public.privacy_legal_hold_links IS 'SEG-13 (R-SEG-19): a pessoa e os telefones que cada processo aberto alcança (telefone como dz23_private.phone_keys o lê).';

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
  )
  INSERT INTO public.privacy_legal_hold_links (tenant_id, company_id, hold_id, kind, value)
  SELECT r.tenant_id, r.company_id, r.hold_id, 'party', r.party_id::text FROM reached AS r
  UNION
  SELECT f.tenant_id, f.company_id, f.hold_id, 'phone', f.value FROM phones AS f
  ON CONFLICT DO NOTHING
$remember$;

CREATE OR REPLACE FUNCTION dz23_private.privacy_legal_hold_links_of_party() RETURNS trigger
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

DROP TRIGGER trg_parties_legal_hold_links ON public.parties;
CREATE TRIGGER trg_parties_legal_hold_links AFTER UPDATE OF phone, mobile, anonymized_at ON public.parties
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_party();
DROP TRIGGER trg_party_contacts_legal_hold_links ON public.party_contacts;
CREATE TRIGGER trg_party_contacts_legal_hold_links AFTER INSERT OR DELETE OR UPDATE OF phone ON public.party_contacts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_legal_hold_links_of_party();
DROP FUNCTION dz23_private.email_keys(text);

SET LOCAL search_path TO DEFAULT;
