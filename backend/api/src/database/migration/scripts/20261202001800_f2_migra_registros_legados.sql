-- F2-E3: cópia dos registros antigos (workspace_records) para o domínio novo, com o MESMO id, sem
-- apagar nada. Migração para a frente; roda na transação do motor, como dz23_migrator. Não cria
-- tabela nem mexe em privilégio de tabela. (O plano reservava 001600; como a 001700 da H3 já foi
-- aplicada, o coordenador mandou usar 001800.)
--
-- Função de entrada: dz23_private.f2_sync_legacy_records(p_tenant_id, p_company_id) RETURNS jsonb
-- (SECURITY DEFINER, search_path fixo, EXECUTE só para dz23_migrator). Copia UMA empresa e devolve
-- as contagens por recurso (source = inserted + updated + unchanged + keptNewer + skipped), os ids não
-- migrados com o motivo e os avisos. Esta migração a chama para toda empresa com registro antigo; a
-- I3 a chama de novo antes do corte, para trazer o que mudou no legado nesse meio tempo.
--
-- Mapeamento (campo antigo → campo novo: evidencias/F02/E3/mapeamento.md):
--   contacts             → parties (+ party_addresses 'principal'); papel customer, ou supplier/carrier
--                          se data.type/data.kind indicar; documento de document|cnpj|cpf normalizado
--                          (CPF; CNPJ numérico ou alfanumérico, com DV); inválido ou repetido não entra
--                          na coluna: vai para notes com aviso e para warnings.
--   products             → catalog_items (catalogType 'service' → servico; retailKind 'kit' → kit com
--                          preço fixo e os componentes que existem); preço em reais numeric(14,2);
--                          categoria por nome; SKU ausente/longo/já usado → 'E3-<id>'; stock IGNORADO (F5).
--   pos-commission-rules → salespeople (por nome, sem diferenciar caixa) + commission_rules (geral ou por
--                          item, percentual em pontos-base, base faturamento).
--   deals                → crm_opportunities no funil padrão (criado com os MESMOS ids do app, C7);
--                          colunas new|qualified|proposal|won|lost → etapas; ganha/perdida pelo tipo
--                          da etapa (perdida com motivo).
--   pos-quotes           → sales_documents 'orcamento' origem 'pdv' + linhas (desconto do cabeçalho
--                          rateado ao centavo); número antigo preservado quando livre, senão o próximo
--                          da sequência (aviso); a sequência 'orcamento' fica acima do maior número.
--   contracts            → sales_contracts SEMPRE 'rascunho' (nunca gera cobrança sozinho), número da
--                          sequência 'contrato', seções/versões/eventos em terms.
-- Nada de venda, pedido, parcela, conta a receber, comissão nem cobrança nasce aqui.
--
-- Idempotência: pessoas, itens, regras e oportunidades por INSERT ... ON CONFLICT (id) DO UPDATE só
-- quando a linha nova é desta empresa, tem legacy_source = 'workspace', NINGUÉM a editou depois
-- (updated_by ainda é o ator da migração) e algum valor mudou — rodar duas vezes não duplica nem
-- altera; edição feita no domínio novo é preservada (keptNewer). Orçamento e contrato entram uma vez
-- só (o documento travado não muda; o contrato consome número da sequência). O registro antigo nunca
-- é apagado: ganha data.__migratedTo = {table, id}. Trava consultiva por empresa (duas execuções
-- simultâneas fazem fila). Cada registro roda num bloco próprio: erro de banco num registro vira
-- 'erro_banco' na lista de não migrados (com SQLSTATE e restrição, sem dado pessoal) e o resto segue.
--
-- O gatilho de atividade (trg_workspace_activity) fica desligado só durante a cópia desta migração
-- (a marca __migratedTo não é edição de usuário); a I3, ao chamar de novo, faz o mesmo — e, como aqui,
-- dispara o gatilho adiado de estoque (SET CONSTRAINTS ... IMMEDIATE) antes de religar, senão o
-- ALTER TABLE é recusado com evento pendente (55006).
--
-- lock_timeout curto: CREATE FUNCTION e ALTER TABLE ... DISABLE TRIGGER pegam trava rápida; com fila
-- de bloqueio, falha rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001800_f2_migra_registros_legados.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_migra_legados_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.parties', 'public.party_addresses', 'public.catalog_categories',
    'public.catalog_items', 'public.catalog_item_variants', 'public.catalog_kit_components', 'public.salespeople', 'public.commission_rules',
    'public.crm_pipelines', 'public.crm_stages', 'public.crm_opportunities', 'public.sales_documents', 'public.sales_document_items',
    'public.sales_contracts', 'public.document_sequences'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202001700 precisam estar aplicadas.';
    END IF;
  END LOOP;
END
$f2_migra_legados_role$;

-- ------------------------------------------------------------------------------------------------
-- Conversões de valor do JSON antigo (nunca falham: valor estranho vira NULL).
-- ------------------------------------------------------------------------------------------------

-- Texto curto de string ou número JSON, sem espaços nas pontas, cortado no limite.
CREATE FUNCTION dz23_private.f2_e3_text(value jsonb, max_length integer) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.left(NULLIF(pg_catalog.btrim(CASE WHEN pg_catalog.jsonb_typeof(value) IN ('string', 'number') THEN value #>> '{}' END), ''), max_length)
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_text(jsonb, integer) FROM PUBLIC;

-- Número decimal de número JSON ou de texto "1234,56"/"1234.56" (até 15 dígitos inteiros).
CREATE FUNCTION dz23_private.f2_e3_decimal(value jsonb) RETURNS numeric
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE
    WHEN pg_catalog.jsonb_typeof(value) = 'number' AND (value #>> '{}') ~ '^-?[0-9]{1,15}(\.[0-9]+)?$'
      THEN (value #>> '{}')::numeric
    WHEN pg_catalog.jsonb_typeof(value) = 'string' AND pg_catalog.btrim(value #>> '{}') ~ '^-?[0-9]{1,15}([.,][0-9]+)?$'
      THEN pg_catalog.replace(pg_catalog.btrim(value #>> '{}'), ',', '.')::numeric
  END
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_decimal(jsonb) FROM PUBLIC;

-- Dinheiro em reais para numeric(14,2): negativo ou acima do limite vira NULL.
CREATE FUNCTION dz23_private.f2_e3_money(value jsonb) RETURNS numeric
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE WHEN d.amount IS NULL OR d.amount < 0 OR d.amount > 999999999999.99 THEN NULL ELSE pg_catalog.round(d.amount, 2) END
    FROM (SELECT dz23_private.f2_e3_decimal(value) AS amount) d
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_money(jsonb) FROM PUBLIC;

-- Data AAAA-MM-DD (aceita o começo de um carimbo ISO); inválida vira NULL.
CREATE FUNCTION dz23_private.f2_e3_date(value jsonb) RETURNS date
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  raw text := CASE WHEN pg_catalog.jsonb_typeof(value) = 'string' THEN pg_catalog.btrim(value #>> '{}') END;
BEGIN
  IF raw IS NULL OR raw !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.left(raw, 10)::date;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_date(jsonb) FROM PUBLIC;

-- uuid de um texto que já é uuid; outra coisa vira NULL.
CREATE FUNCTION dz23_private.f2_e3_uuid(value text) RETURNS uuid
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE WHEN value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN pg_catalog.lower(value)::uuid END
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_uuid(text) FROM PUBLIC;

-- uuid determinístico (md5) para o que a migração cria sem id de origem: endereço, categoria,
-- vendedor, componente de kit. A mesma semente dá o mesmo id em toda execução.
CREATE FUNCTION dz23_private.f2_e3_seed_uuid(seed text) RETURNS uuid
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.md5(seed)::uuid
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_seed_uuid(text) FROM PUBLIC;

-- Mesmo id de crmIdempotentId (backend/api/src/crm/crm.service.ts): sha256 de
-- "f2-c7:crm\0tenant\0company\0actor\0purpose\0key", com versão 8 e variante RFC.
CREATE FUNCTION dz23_private.f2_e3_crm_id(p_tenant_id text, p_company_id text, p_purpose text, p_key text) RETURNS uuid
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT (pg_catalog.substr(h.hex, 1, 8) || '-' || pg_catalog.substr(h.hex, 9, 4) || '-8' || pg_catalog.substr(h.hex, 14, 3) || '-'
          || pg_catalog.to_hex((('x' || pg_catalog.substr(h.hex, 17, 1))::bit(4)::integer & 3) | 8)
          || pg_catalog.substr(h.hex, 18, 3) || '-' || pg_catalog.substr(h.hex, 21, 12))::uuid
    FROM (SELECT pg_catalog.encode(pg_catalog.sha256(
            pg_catalog.convert_to('f2-c7:crm', 'UTF8') || '\x00'::bytea
            || pg_catalog.convert_to(p_tenant_id, 'UTF8') || '\x00'::bytea
            || pg_catalog.convert_to(p_company_id, 'UTF8') || '\x00'::bytea
            || pg_catalog.convert_to('system:crm', 'UTF8') || '\x00'::bytea
            || pg_catalog.convert_to(p_purpose, 'UTF8') || '\x00'::bytea
            || pg_catalog.convert_to(p_key, 'UTF8')), 'hex') AS hex) h
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_crm_id(text, text, text, text) FROM PUBLIC;

-- CPF normalizado (11 dígitos, DV módulo 11, sem 11 iguais) ou NULL. Mesma regra de
-- backend/shared/src/person-document.ts.
CREATE FUNCTION dz23_private.f2_e3_cpf(raw text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  candidate text := pg_catalog.regexp_replace(COALESCE(raw, ''), '[-./[:space:]]', '', 'g');
  total integer;
  first_digit integer;
  second_digit integer;
  position_index integer;
BEGIN
  IF candidate !~ '^[0-9]{11}$' OR candidate ~ '^(.)\1{10}$' THEN
    RETURN NULL;
  END IF;
  total := 0;
  FOR position_index IN 1..9 LOOP
    total := total + pg_catalog.substr(candidate, position_index, 1)::integer * (11 - position_index);
  END LOOP;
  first_digit := CASE WHEN total % 11 < 2 THEN 0 ELSE 11 - total % 11 END;
  total := 0;
  FOR position_index IN 1..10 LOOP
    total := total + (CASE WHEN position_index = 10 THEN first_digit ELSE pg_catalog.substr(candidate, position_index, 1)::integer END) * (12 - position_index);
  END LOOP;
  second_digit := CASE WHEN total % 11 < 2 THEN 0 ELSE 11 - total % 11 END;
  RETURN CASE WHEN pg_catalog.substr(candidate, 10, 2) = first_digit::text || second_digit::text THEN candidate END;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_cpf(text) FROM PUBLIC;

-- CNPJ normalizado (12 letras/dígitos + 2 DV; valor do caractere = ASCII − 48; pesos 2..9 da direita)
-- ou NULL. Mesma regra de backend/shared/src/cnpj.ts (IN RFB 2.229/2024).
CREATE FUNCTION dz23_private.f2_e3_cnpj(raw text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  candidate text := pg_catalog.upper(pg_catalog.regexp_replace(COALESCE(raw, ''), '[-./[:space:]]', '', 'g'));
  total integer;
  weight integer;
  first_digit integer;
  second_digit integer;
  position_index integer;
BEGIN
  IF candidate !~ '^[0-9A-Z]{12}[0-9]{2}$' OR candidate ~ '^(.)\1{13}$' THEN
    RETURN NULL;
  END IF;
  total := 0;
  weight := 2;
  FOR position_index IN REVERSE 12..1 LOOP
    total := total + (pg_catalog.ascii(pg_catalog.substr(candidate, position_index, 1)) - 48) * weight;
    weight := CASE WHEN weight = 9 THEN 2 ELSE weight + 1 END;
  END LOOP;
  first_digit := CASE WHEN total % 11 < 2 THEN 0 ELSE 11 - total % 11 END;
  total := first_digit * 2;
  weight := 3;
  FOR position_index IN REVERSE 12..1 LOOP
    total := total + (pg_catalog.ascii(pg_catalog.substr(candidate, position_index, 1)) - 48) * weight;
    weight := CASE WHEN weight = 9 THEN 2 ELSE weight + 1 END;
  END LOOP;
  second_digit := CASE WHEN total % 11 < 2 THEN 0 ELSE 11 - total % 11 END;
  RETURN CASE WHEN pg_catalog.substr(candidate, 13, 2) = first_digit::text || second_digit::text THEN candidate END;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_cnpj(text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- Apoio: marca do registro antigo, numeração e categoria.
-- ------------------------------------------------------------------------------------------------

-- Marca o registro antigo com data.__migratedTo = {table, id}. Só grava se a marca mudou (repetir
-- não reescreve a linha); updated_at do registro antigo não muda.
CREATE FUNCTION dz23_private.f2_e3_mark(p_tenant_id text, p_company_id text, p_resource text, p_id uuid, p_table text) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    AS $$
  UPDATE public.workspace_records w
     SET data = w.data || pg_catalog.jsonb_build_object('__migratedTo', pg_catalog.jsonb_build_object('table', p_table, 'id', p_id::text))
   WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = p_resource AND w.id = p_id AND w.deleted_at IS NULL
     AND (w.data -> '__migratedTo') IS DISTINCT FROM pg_catalog.jsonb_build_object('table', p_table, 'id', p_id::text)
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_mark(text, text, text, uuid, text) FROM PUBLIC;

-- Próximo número de orçamento ou contrato da empresa, sempre acima do maior já gravado (a sequência
-- pode estar atrás por causa dos números antigos preservados). Mesma linha que a aplicação usa (A3).
CREATE FUNCTION dz23_private.f2_e3_next_number(p_tenant_id text, p_company_id text, p_kind text) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  highest bigint;
  issued bigint;
BEGIN
  IF p_kind = 'contrato' THEN
    SELECT COALESCE(pg_catalog.max(c.number), 0) INTO highest FROM public.sales_contracts c
     WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id;
  ELSE
    SELECT COALESCE(pg_catalog.max(d.number), 0) INTO highest FROM public.sales_documents d
     WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.kind = p_kind;
  END IF;
  INSERT INTO public.document_sequences AS s (tenant_id, company_id, kind, next_value)
  VALUES (p_tenant_id, p_company_id, p_kind, highest + 2)
  ON CONFLICT (tenant_id, company_id, kind) DO UPDATE SET next_value = GREATEST(s.next_value, highest + 1) + 1
  RETURNING s.next_value - 1 INTO issued;
  RETURN issued;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_next_number(text, text, text) FROM PUBLIC;

-- Deixa a sequência acima do maior número gravado (só avança; não reescreve se já está acima).
CREATE FUNCTION dz23_private.f2_e3_bump_sequence(p_tenant_id text, p_company_id text, p_kind text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  highest bigint;
BEGIN
  SELECT COALESCE(pg_catalog.max(d.number), 0) INTO highest FROM public.sales_documents d
   WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.kind = p_kind;
  IF highest = 0 THEN
    RETURN;
  END IF;
  INSERT INTO public.document_sequences AS s (tenant_id, company_id, kind, next_value)
  VALUES (p_tenant_id, p_company_id, p_kind, highest + 1)
  ON CONFLICT (tenant_id, company_id, kind) DO UPDATE SET next_value = EXCLUDED.next_value
   WHERE s.next_value < EXCLUDED.next_value;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_bump_sequence(text, text, text) FROM PUBLIC;

-- Categoria do catálogo pelo nome (sem diferenciar caixa); cria com id determinístico se faltar.
-- Categoria apagada no domínio novo não é ressuscitada (item fica sem categoria).
CREATE FUNCTION dz23_private.f2_e3_category(p_tenant_id text, p_company_id text, p_name text) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  category_name text := pg_catalog.left(pg_catalog.btrim(COALESCE(p_name, '')), 80);
  category_id uuid;
BEGIN
  IF category_name = '' THEN
    RETURN NULL;
  END IF;
  SELECT c.id INTO category_id FROM public.catalog_categories c
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.deleted_at IS NULL
     AND pg_catalog.lower(c.name) = pg_catalog.lower(category_name)
   ORDER BY c.created_at, c.id LIMIT 1;
  IF FOUND THEN
    RETURN category_id;
  END IF;
  category_id := dz23_private.f2_e3_seed_uuid('f2-e3:category:' || p_tenant_id || pg_catalog.chr(31) || p_company_id || pg_catalog.chr(31) || pg_catalog.lower(category_name));
  INSERT INTO public.catalog_categories (id, tenant_id, company_id, name, created_by, updated_by)
  VALUES (category_id, p_tenant_id, p_company_id, category_name, 'system:migracao-f2-e3', 'system:migracao-f2-e3')
  ON CONFLICT DO NOTHING;
  SELECT c.id INTO category_id FROM public.catalog_categories c
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.deleted_at IS NULL
     AND pg_catalog.lower(c.name) = pg_catalog.lower(category_name)
   ORDER BY c.created_at, c.id LIMIT 1;
  RETURN category_id;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_category(text, text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- contacts → parties
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_e3_sync_contacts(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_actor constant text := 'system:migracao-f2-e3';
  r record;
  v_existing record;
  v_type text;
  v_kind_hint text;
  v_roles text[];
  v_kind text;
  v_raw_document text;
  v_document_kind text;
  v_document_value text;
  v_name text;
  v_company text;
  v_email text;
  v_notes text;
  v_tags text[];
  v_street text;
  v_city text;
  v_state text;
  v_postal text;
  v_inserted boolean;
  v_sqlstate text;
  v_constraint text;
  n_source integer := 0;
  n_inserted integer := 0;
  n_updated integer := 0;
  n_unchanged integer := 0;
  n_kept integer := 0;
  n_skipped integer := 0;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
BEGIN
  FOR r IN
    SELECT w.id, w.data, w.created_at, w.created_by FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'contacts' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    n_source := n_source + 1;
    BEGIN
      v_type := pg_catalog.lower(pg_catalog.btrim(COALESCE(r.data->>'type', '')));
      v_kind_hint := pg_catalog.lower(pg_catalog.btrim(COALESCE(r.data->>'kind', '')));
      v_roles := CASE
        WHEN v_type IN ('supplier', 'fornecedor') OR v_kind_hint IN ('supplier', 'fornecedor') THEN ARRAY['supplier']
        WHEN v_type IN ('carrier', 'transportadora') OR v_kind_hint IN ('carrier', 'transportadora') THEN ARRAY['carrier']
        ELSE ARRAY['customer'] END;

      v_notes := dz23_private.f2_e3_text(r.data->'notes', 9000);
      v_raw_document := COALESCE(dz23_private.f2_e3_text(r.data->'document', 60), dz23_private.f2_e3_text(r.data->'cnpj', 60), dz23_private.f2_e3_text(r.data->'cpf', 60));
      v_document_kind := NULL;
      v_document_value := NULL;
      IF v_raw_document IS NOT NULL THEN
        v_document_value := dz23_private.f2_e3_cpf(v_raw_document);
        IF v_document_value IS NOT NULL THEN
          v_document_kind := 'cpf';
        ELSE
          v_document_value := dz23_private.f2_e3_cnpj(v_raw_document);
          IF v_document_value IS NOT NULL THEN
            v_document_kind := 'cnpj';
          END IF;
        END IF;
        IF v_document_kind IS NULL THEN
          v_notes := pg_catalog.concat_ws(E'\n\n', v_notes, 'Aviso da migração: documento do cadastro antigo inválido, não migrado: ' || v_raw_document);
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contacts', 'id', r.id, 'warning', 'documento_invalido'));
        ELSIF EXISTS (SELECT 1 FROM public.parties p
                       WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.document_value = v_document_value
                         AND p.deleted_at IS NULL AND p.anonymized_at IS NULL AND p.id <> r.id) THEN
          v_notes := pg_catalog.concat_ws(E'\n\n', v_notes, 'Aviso da migração: documento já usado por outro cadastro, não migrado: ' || v_raw_document);
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contacts', 'id', r.id, 'warning', 'documento_duplicado'));
          v_document_kind := NULL;
          v_document_value := NULL;
        END IF;
      END IF;

      v_kind := CASE v_document_kind WHEN 'cnpj' THEN 'pj' WHEN 'cpf' THEN 'pf' ELSE
        CASE
          WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(r.data->>'personType', ''))) IN ('pj', 'juridica', 'pessoa_juridica', 'empresa', 'company')
            OR v_kind_hint IN ('pj', 'juridica', 'pessoa_juridica', 'empresa', 'company') THEN 'pj'
          WHEN pg_catalog.lower(pg_catalog.btrim(COALESCE(r.data->>'personType', ''))) IN ('estrangeiro', 'foreign')
            OR v_kind_hint IN ('estrangeiro', 'foreign') THEN 'estrangeiro'
          WHEN v_raw_document IS NOT NULL AND pg_catalog.char_length(pg_catalog.regexp_replace(v_raw_document, '[^0-9A-Za-z]', '', 'g')) = 14 THEN 'pj'
          ELSE 'pf' END
      END;

      v_company := dz23_private.f2_e3_text(r.data->'company', 300);
      v_email := pg_catalog.lower(dz23_private.f2_e3_text(r.data->'email', 320));
      v_name := COALESCE(dz23_private.f2_e3_text(r.data->'name', 300), v_company, v_email, dz23_private.f2_e3_text(r.data->'phone', 300));
      IF v_name IS NULL THEN
        v_name := 'Contato sem nome';
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contacts', 'id', r.id, 'warning', 'nome_ausente'));
      END IF;
      IF v_kind <> 'pj' AND v_company IS NOT NULL AND v_company <> v_name THEN
        v_notes := pg_catalog.concat_ws(E'\n\n', v_notes, 'Empresa (cadastro antigo): ' || v_company);
      END IF;
      v_notes := NULLIF(pg_catalog.left(v_notes, 10000), '');
      v_tags := CASE WHEN pg_catalog.jsonb_typeof(r.data->'tags') = 'array' THEN ARRAY(
          SELECT t.tag FROM (
            SELECT DISTINCT pg_catalog.left(pg_catalog.btrim(e.value), 80) AS tag
              FROM pg_catalog.jsonb_array_elements_text(r.data->'tags') AS e(value)
             WHERE pg_catalog.btrim(e.value) <> '') t
          ORDER BY t.tag LIMIT 50)
        ELSE ARRAY[]::text[] END;

      INSERT INTO public.parties AS p (id, tenant_id, company_id, kind, roles, name, trade_name, document_kind, document_value, email, phone, mobile,
                                       notes, tags, active, owner_id, is_demo, legacy_source, created_at, created_by, updated_by)
      VALUES (r.id, p_tenant_id, p_company_id, v_kind, v_roles, v_name,
              CASE WHEN v_kind = 'pj' AND v_company IS DISTINCT FROM v_name THEN v_company END,
              v_document_kind, v_document_value, v_email,
              dz23_private.f2_e3_text(r.data->'phone', 60), dz23_private.f2_e3_text(COALESCE(r.data->'mobile', r.data->'whatsapp'), 60),
              v_notes, v_tags, COALESCE((r.data->'active') <> 'false'::jsonb, true), COALESCE(r.created_by, v_actor),
              COALESCE((r.data->'__demo') = 'true'::jsonb, false), 'workspace', r.created_at, COALESCE(r.created_by, v_actor), v_actor)
      ON CONFLICT (id) DO UPDATE SET
        kind = EXCLUDED.kind, roles = EXCLUDED.roles, name = EXCLUDED.name, trade_name = EXCLUDED.trade_name,
        document_kind = EXCLUDED.document_kind, document_value = EXCLUDED.document_value, email = EXCLUDED.email,
        phone = EXCLUDED.phone, mobile = EXCLUDED.mobile, notes = EXCLUDED.notes, tags = EXCLUDED.tags,
        active = EXCLUDED.active, is_demo = EXCLUDED.is_demo
       WHERE p.tenant_id = EXCLUDED.tenant_id AND p.company_id = EXCLUDED.company_id
         AND p.legacy_source = 'workspace' AND p.updated_by = v_actor AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         AND (p.kind, p.roles, p.name, p.trade_name, p.document_kind, p.document_value, p.email, p.phone, p.mobile, p.notes, p.tags, p.active, p.is_demo)
             IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED.roles, EXCLUDED.name, EXCLUDED.trade_name, EXCLUDED.document_kind, EXCLUDED.document_value,
                               EXCLUDED.email, EXCLUDED.phone, EXCLUDED.mobile, EXCLUDED.notes, EXCLUDED.tags, EXCLUDED.active, EXCLUDED.is_demo)
      RETURNING (xmax = 0) INTO v_inserted;

      IF FOUND THEN
        IF v_inserted THEN
          n_inserted := n_inserted + 1;
          v_street := dz23_private.f2_e3_text(COALESCE(r.data->'address', r.data->'street'), 200);
          v_city := dz23_private.f2_e3_text(r.data->'city', 120);
          v_state := pg_catalog.upper(dz23_private.f2_e3_text(r.data->'state', 10));
          v_state := CASE WHEN v_state ~ '^[A-Z]{2}$' THEN v_state END;
          v_postal := pg_catalog.regexp_replace(COALESCE(dz23_private.f2_e3_text(COALESCE(r.data->'cep', r.data->'postalCode', r.data->'zipCode'), 20), ''), '[^0-9]', '', 'g');
          v_postal := CASE WHEN v_postal ~ '^[0-9]{8}$' THEN v_postal END;
          IF v_street IS NOT NULL OR v_city IS NOT NULL OR v_postal IS NOT NULL THEN
            INSERT INTO public.party_addresses (id, tenant_id, company_id, party_id, kind, postal_code, street, city, state, country, created_by, updated_by)
            VALUES (dz23_private.f2_e3_seed_uuid('f2-e3:address:' || r.id::text), p_tenant_id, p_company_id, r.id, 'principal',
                    v_postal, v_street, v_city, v_state, 'BR', v_actor, v_actor)
            ON CONFLICT (id) DO NOTHING;
          END IF;
        ELSE
          n_updated := n_updated + 1;
        END IF;
        PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'contacts', r.id, 'parties');
      ELSE
        SELECT p.tenant_id, p.company_id, p.legacy_source, p.updated_by, p.deleted_at, p.anonymized_at INTO v_existing
          FROM public.parties p WHERE p.id = r.id;
        IF v_existing.tenant_id IS DISTINCT FROM p_tenant_id OR v_existing.company_id IS DISTINCT FROM p_company_id
           OR v_existing.legacy_source IS DISTINCT FROM 'workspace' THEN
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contacts', 'id', r.id, 'reason', 'id_em_uso_no_dominio_novo'));
        ELSIF v_existing.updated_by IS DISTINCT FROM v_actor OR v_existing.deleted_at IS NOT NULL OR v_existing.anonymized_at IS NOT NULL THEN
          n_kept := n_kept + 1;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'contacts', r.id, 'parties');
        ELSE
          n_unchanged := n_unchanged + 1;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'contacts', r.id, 'parties');
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      n_skipped := n_skipped + 1;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contacts', 'id', r.id, 'reason', 'erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object('source', n_source, 'inserted', n_inserted, 'updated', n_updated, 'unchanged', n_unchanged, 'keptNewer', n_kept, 'skipped', n_skipped),
    'notMigrated', v_not, 'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_sync_contacts(text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- products → catalog_items (+ catalog_kit_components)
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_e3_sync_products(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_actor constant text := 'system:migracao-f2-e3';
  r record;
  e record;
  v_existing record;
  v_type text;
  v_name text;
  v_sku text;
  v_unit text;
  v_price numeric;
  v_cost numeric;
  v_gtin text;
  v_ncm text;
  v_category uuid;
  v_description text;
  v_component uuid;
  v_quantity numeric;
  v_components integer;
  v_inserted boolean;
  v_sqlstate text;
  v_constraint text;
  n_source integer := 0;
  n_inserted integer := 0;
  n_updated integer := 0;
  n_unchanged integer := 0;
  n_kept integer := 0;
  n_skipped integer := 0;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
BEGIN
  FOR r IN
    SELECT w.id, w.data, w.created_at, w.created_by FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'products' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    n_source := n_source + 1;
    BEGIN
      v_type := CASE
        WHEN r.data->>'retailKind' = 'kit' THEN 'kit'
        WHEN r.data->>'catalogType' = 'service' THEN 'servico'
        ELSE 'produto' END;

      v_name := dz23_private.f2_e3_text(r.data->'name', 1000);
      IF v_name IS NOT NULL AND pg_catalog.char_length(v_name) > 120 THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'nome_cortado'));
        v_name := pg_catalog.btrim(pg_catalog.left(v_name, 120));
      END IF;

      v_sku := dz23_private.f2_e3_text(r.data->'sku', 200);
      IF v_sku IS NULL OR pg_catalog.char_length(v_sku) > 60
         OR EXISTS (SELECT 1 FROM public.catalog_items i WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.deleted_at IS NULL
                       AND pg_catalog.lower(i.sku) = pg_catalog.lower(v_sku) AND i.id <> r.id)
         OR EXISTS (SELECT 1 FROM public.catalog_item_variants v WHERE v.tenant_id = p_tenant_id AND v.company_id = p_company_id AND v.deleted_at IS NULL
                       AND pg_catalog.lower(v.sku) = pg_catalog.lower(v_sku)) THEN
        v_sku := 'E3-' || pg_catalog.upper(pg_catalog.replace(r.id::text, '-', ''));
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'sku_gerado'));
      END IF;
      v_name := COALESCE(v_name, v_sku);

      v_unit := pg_catalog.upper(dz23_private.f2_e3_text(r.data->'unit', 10));
      v_unit := CASE WHEN v_unit ~ '^[A-Z0-9]{1,6}$' THEN v_unit ELSE 'UN' END;
      v_price := dz23_private.f2_e3_money(r.data->'price');
      IF v_price IS NULL AND r.data ? 'price' THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'preco_invalido'));
      END IF;
      v_price := COALESCE(v_price, 0);
      v_cost := dz23_private.f2_e3_money(r.data->'cost');
      v_gtin := dz23_private.f2_e3_text(r.data->'gtin', 20);
      v_gtin := CASE WHEN v_gtin ~ '^([0-9]{8}|[0-9]{12,14})$' THEN v_gtin END;
      v_ncm := pg_catalog.regexp_replace(COALESCE(dz23_private.f2_e3_text(r.data->'ncm', 20), ''), '[^0-9]', '', 'g');
      v_ncm := CASE WHEN v_ncm ~ '^[0-9]{8}$' THEN v_ncm END;
      v_description := dz23_private.f2_e3_text(r.data->'description', 10000);
      v_category := dz23_private.f2_e3_category(p_tenant_id, p_company_id, dz23_private.f2_e3_text(r.data->'category', 80));

      INSERT INTO public.catalog_items AS i (id, tenant_id, company_id, type, format, name, sku, gtin, unit, sale_price, cost_price, category_id, description,
                                             ncm, kit_pricing, active, owner_id, is_demo, legacy_source, created_at, created_by, updated_by)
      VALUES (r.id, p_tenant_id, p_company_id, v_type, 'simples', v_name, v_sku, v_gtin, v_unit, v_price, v_cost, v_category, v_description,
              v_ncm, CASE WHEN v_type = 'kit' THEN 'fixo' END, COALESCE((r.data->'active') <> 'false'::jsonb, true), COALESCE(r.created_by, v_actor),
              COALESCE((r.data->'__demo') = 'true'::jsonb, false), 'workspace', r.created_at, COALESCE(r.created_by, v_actor), v_actor)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name, sku = EXCLUDED.sku, gtin = EXCLUDED.gtin, unit = EXCLUDED.unit, sale_price = EXCLUDED.sale_price,
        cost_price = EXCLUDED.cost_price, category_id = EXCLUDED.category_id, description = EXCLUDED.description, ncm = EXCLUDED.ncm,
        active = EXCLUDED.active, is_demo = EXCLUDED.is_demo
       WHERE i.tenant_id = EXCLUDED.tenant_id AND i.company_id = EXCLUDED.company_id AND i.type = EXCLUDED.type
         AND i.legacy_source = 'workspace' AND i.updated_by = v_actor AND i.deleted_at IS NULL
         AND (i.name, i.sku, i.gtin, i.unit, i.sale_price, i.cost_price, i.category_id, i.description, i.ncm, i.active, i.is_demo)
             IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.sku, EXCLUDED.gtin, EXCLUDED.unit, EXCLUDED.sale_price, EXCLUDED.cost_price,
                               EXCLUDED.category_id, EXCLUDED.description, EXCLUDED.ncm, EXCLUDED.active, EXCLUDED.is_demo)
      RETURNING (xmax = 0) INTO v_inserted;

      IF FOUND THEN
        IF v_inserted THEN n_inserted := n_inserted + 1; ELSE n_updated := n_updated + 1; END IF;
        PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'products', r.id, 'catalog_items');
      ELSE
        SELECT i.tenant_id, i.company_id, i.legacy_source, i.updated_by, i.deleted_at, i.type INTO v_existing
          FROM public.catalog_items i WHERE i.id = r.id;
        IF v_existing.tenant_id IS DISTINCT FROM p_tenant_id OR v_existing.company_id IS DISTINCT FROM p_company_id
           OR v_existing.legacy_source IS DISTINCT FROM 'workspace' THEN
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'reason', 'id_em_uso_no_dominio_novo'));
        ELSE
          IF v_existing.type IS DISTINCT FROM v_type THEN
            v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'tipo_mudou_no_legado'));
          END IF;
          IF v_existing.updated_by IS DISTINCT FROM v_actor OR v_existing.deleted_at IS NOT NULL THEN
            n_kept := n_kept + 1;
          ELSE
            n_unchanged := n_unchanged + 1;
          END IF;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'products', r.id, 'catalog_items');
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      n_skipped := n_skipped + 1;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'reason', 'erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  -- Componentes do kit (depois de todos os itens existirem). Só no kit migrado que ainda não tem
  -- componente: repetir não mexe no kit que o usuário já ajustou.
  FOR r IN
    SELECT w.id, w.data FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'products' AND w.deleted_at IS NULL
       AND w.data->>'retailKind' = 'kit'
     ORDER BY w.created_at, w.id
  LOOP
    BEGIN
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM public.catalog_items i WHERE i.id = r.id AND i.tenant_id = p_tenant_id AND i.company_id = p_company_id
                                   AND i.legacy_source = 'workspace' AND i.type = 'kit');
      CONTINUE WHEN EXISTS (SELECT 1 FROM public.catalog_kit_components k WHERE k.tenant_id = p_tenant_id AND k.company_id = p_company_id AND k.kit_item_id = r.id);
      v_components := 0;
      FOR e IN
        SELECT x.value, x.ordinality FROM pg_catalog.jsonb_array_elements(
          CASE WHEN pg_catalog.jsonb_typeof(r.data->'kitItems') = 'array' THEN r.data->'kitItems' ELSE '[]'::jsonb END) WITH ORDINALITY AS x(value, ordinality)
      LOOP
        v_component := dz23_private.f2_e3_uuid(e.value->>'productId');
        v_quantity := pg_catalog.round(dz23_private.f2_e3_decimal(e.value->'quantity'), 4);
        IF v_component IS NULL OR v_component = r.id OR v_quantity IS NULL OR v_quantity <= 0 OR v_quantity > 9999999999
           OR NOT EXISTS (SELECT 1 FROM public.catalog_items i WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id
                            AND i.id = v_component AND i.type <> 'kit') THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'componente_ignorado'));
          CONTINUE;
        END IF;
        INSERT INTO public.catalog_kit_components (id, tenant_id, company_id, kit_item_id, component_item_id, quantity, unit_price, "position", created_by, updated_by)
        VALUES (dz23_private.f2_e3_seed_uuid('f2-e3:kit:' || r.id::text || ':' || v_component::text), p_tenant_id, p_company_id, r.id, v_component,
                v_quantity, 0, (e.ordinality - 1)::integer, v_actor, v_actor)
        ON CONFLICT (id) DO NOTHING;
        v_components := v_components + 1;
      END LOOP;
      IF v_components = 0 THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'kit_sem_componentes'));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'products', 'id', r.id, 'warning', 'kit_componentes_erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object('source', n_source, 'inserted', n_inserted, 'updated', n_updated, 'unchanged', n_unchanged, 'keptNewer', n_kept, 'skipped', n_skipped),
    'notMigrated', v_not, 'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_sync_products(text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- pos-commission-rules → salespeople + commission_rules
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_e3_sync_commission_rules(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_actor constant text := 'system:migracao-f2-e3';
  r record;
  v_existing record;
  v_vendor text;
  v_percent numeric;
  v_scope text;
  v_item uuid;
  v_product_raw text;
  v_salesperson uuid;
  v_inserted boolean;
  v_sqlstate text;
  v_constraint text;
  n_source integer := 0;
  n_inserted integer := 0;
  n_updated integer := 0;
  n_unchanged integer := 0;
  n_kept integer := 0;
  n_skipped integer := 0;
  n_salespeople integer := 0;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
BEGIN
  FOR r IN
    SELECT w.id, w.data, w.created_at, w.created_by FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'pos-commission-rules' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    n_source := n_source + 1;
    BEGIN
      v_vendor := pg_catalog.btrim(pg_catalog.left(dz23_private.f2_e3_text(r.data->'vendor', 200), 120));
      v_percent := dz23_private.f2_e3_decimal(r.data->'percent');
      v_product_raw := dz23_private.f2_e3_text(r.data->'productId', 200);
      v_item := NULL;
      v_scope := NULL;
      IF v_vendor IS NULL OR v_vendor = '' THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-commission-rules', 'id', r.id, 'reason', 'vendedor_ausente'));
        CONTINUE;
      END IF;
      IF v_percent IS NULL OR v_percent <= 0 OR v_percent > 100 THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-commission-rules', 'id', r.id, 'reason', 'percentual_invalido'));
        CONTINUE;
      END IF;
      IF v_product_raw IS NOT NULL THEN
        v_item := dz23_private.f2_e3_uuid(v_product_raw);
        IF v_item IS NULL OR NOT EXISTS (SELECT 1 FROM public.catalog_items i WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.id = v_item) THEN
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-commission-rules', 'id', r.id, 'reason', 'item_ausente'));
          CONTINUE;
        END IF;
        v_scope := 'item';
      ELSIF r.data->>'scope' = 'geral' THEN
        v_scope := 'geral';
      ELSE
        -- 'produto'/'servico' sem item: o domínio novo não tem regra por tipo de item.
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-commission-rules', 'id', r.id, 'reason', 'escopo_sem_equivalente'));
        CONTINUE;
      END IF;

      SELECT s.id INTO v_salesperson FROM public.salespeople s
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.deleted_at IS NULL
         AND pg_catalog.lower(pg_catalog.btrim(s.name)) = pg_catalog.lower(v_vendor)
       ORDER BY s.created_at, s.id LIMIT 1;
      IF NOT FOUND THEN
        v_salesperson := dz23_private.f2_e3_seed_uuid('f2-e3:salesperson:' || p_tenant_id || pg_catalog.chr(31) || p_company_id || pg_catalog.chr(31) || pg_catalog.lower(v_vendor));
        INSERT INTO public.salespeople (id, tenant_id, company_id, name, active, legacy_source, created_by, updated_by)
        VALUES (v_salesperson, p_tenant_id, p_company_id, v_vendor, true, 'workspace', v_actor, v_actor)
        ON CONFLICT (id) DO NOTHING;
        IF FOUND THEN
          n_salespeople := n_salespeople + 1;
        END IF;
      END IF;

      INSERT INTO public.commission_rules AS c (id, tenant_id, company_id, salesperson_id, scope, item_id, percent_bp, base, active, legacy_source,
                                                created_at, created_by, updated_by)
      VALUES (r.id, p_tenant_id, p_company_id, v_salesperson, v_scope, v_item, pg_catalog.round(v_percent * 100)::integer, 'faturamento', true, 'workspace',
              r.created_at, COALESCE(r.created_by, v_actor), v_actor)
      ON CONFLICT (id) DO UPDATE SET
        salesperson_id = EXCLUDED.salesperson_id, scope = EXCLUDED.scope, item_id = EXCLUDED.item_id, percent_bp = EXCLUDED.percent_bp
       WHERE c.tenant_id = EXCLUDED.tenant_id AND c.company_id = EXCLUDED.company_id
         AND c.legacy_source = 'workspace' AND c.updated_by = v_actor AND c.deleted_at IS NULL
         AND (c.salesperson_id, c.scope, c.item_id, c.percent_bp) IS DISTINCT FROM (EXCLUDED.salesperson_id, EXCLUDED.scope, EXCLUDED.item_id, EXCLUDED.percent_bp)
      RETURNING (xmax = 0) INTO v_inserted;

      IF FOUND THEN
        IF v_inserted THEN n_inserted := n_inserted + 1; ELSE n_updated := n_updated + 1; END IF;
        PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'pos-commission-rules', r.id, 'commission_rules');
      ELSE
        SELECT c.tenant_id, c.company_id, c.legacy_source, c.updated_by, c.deleted_at INTO v_existing FROM public.commission_rules c WHERE c.id = r.id;
        IF v_existing.tenant_id IS DISTINCT FROM p_tenant_id OR v_existing.company_id IS DISTINCT FROM p_company_id
           OR v_existing.legacy_source IS DISTINCT FROM 'workspace' THEN
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-commission-rules', 'id', r.id, 'reason', 'id_em_uso_no_dominio_novo'));
        ELSE
          IF v_existing.updated_by IS DISTINCT FROM v_actor OR v_existing.deleted_at IS NOT NULL THEN n_kept := n_kept + 1; ELSE n_unchanged := n_unchanged + 1; END IF;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'pos-commission-rules', r.id, 'commission_rules');
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      n_skipped := n_skipped + 1;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-commission-rules', 'id', r.id, 'reason', 'erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object('source', n_source, 'inserted', n_inserted, 'updated', n_updated, 'unchanged', n_unchanged, 'keptNewer', n_kept, 'skipped', n_skipped),
    'salespeople', pg_catalog.jsonb_build_object('inserted', n_salespeople),
    'notMigrated', v_not, 'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_sync_commission_rules(text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- deals → crm_opportunities (funil padrão)
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_e3_sync_deals(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_actor constant text := 'system:migracao-f2-e3';
  -- Colunas do Kanban antigo (pipeline.service.ts) e as etapas do funil padrão (CRM_DEFAULT_STAGES).
  v_columns constant text[] := ARRAY['new', 'qualified', 'proposal', 'won', 'lost'];
  v_titles constant text[] := ARRAY['Novo lead', 'Qualificado', 'Proposta', 'Fechado ganho', 'Perdido'];
  v_kinds constant text[] := ARRAY['aberta', 'aberta', 'aberta', 'ganha', 'perdida'];
  v_probabilities constant integer[] := ARRAY[1000, 3000, 6000, 10000, 0];
  r record;
  v_existing record;
  v_pipeline uuid;
  v_pipeline_created boolean := false;
  v_stage_ids uuid[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::uuid[];
  v_stage_kinds text[] := ARRAY[NULL, NULL, NULL, NULL, NULL]::text[];
  v_stage_id uuid;
  v_stage_kind text;
  v_index integer;
  v_raw text;
  v_column integer;
  v_status text;
  v_value numeric;
  v_party uuid;
  v_inserted boolean;
  v_sqlstate text;
  v_constraint text;
  n_source integer := 0;
  n_inserted integer := 0;
  n_updated integer := 0;
  n_unchanged integer := 0;
  n_kept integer := 0;
  n_skipped integer := 0;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
BEGIN
  PERFORM 1 FROM public.workspace_records w
   WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'deals' AND w.deleted_at IS NULL LIMIT 1;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'counts', pg_catalog.jsonb_build_object('source', 0, 'inserted', 0, 'updated', 0, 'unchanged', 0, 'keptNewer', 0, 'skipped', 0),
      'crmDefaultPipelineCreated', false, 'notMigrated', v_not, 'warnings', v_warn);
  END IF;

  -- Funil padrão: o que a empresa já tem; senão o do app (mesmos ids da C7, então a primeira leitura
  -- do app não cria outro).
  SELECT p.id INTO v_pipeline FROM public.crm_pipelines p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.is_default AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    v_pipeline := dz23_private.f2_e3_crm_id(p_tenant_id, p_company_id, 'default-pipeline', 'v1');
    INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default, "position", created_by, updated_by)
    VALUES (v_pipeline, p_tenant_id, p_company_id, 'Funil de vendas', true, 0, v_actor, v_actor)
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
      v_pipeline_created := true;
      FOR v_index IN 1..5 LOOP
        INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, "position", probability_bp, kind, created_by, updated_by)
        VALUES (dz23_private.f2_e3_crm_id(p_tenant_id, p_company_id, 'default-stage', (v_index - 1)::text), p_tenant_id, p_company_id, v_pipeline,
                v_titles[v_index], v_index - 1, v_probabilities[v_index], v_kinds[v_index], v_actor, v_actor)
        ON CONFLICT (id) DO NOTHING;
      END LOOP;
    END IF;
    SELECT p.id INTO v_pipeline FROM public.crm_pipelines p
     WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.deleted_at IS NULL
     ORDER BY p.is_default DESC, p."position", p.created_at, p.id LIMIT 1;
  END IF;

  -- Etapa de cada coluna: pelo nome no funil; senão a primeira etapa do mesmo tipo.
  IF v_pipeline IS NOT NULL THEN
    FOR v_index IN 1..5 LOOP
      v_stage_id := NULL;
      v_stage_kind := NULL;
      SELECT s.id, s.kind INTO v_stage_id, v_stage_kind FROM public.crm_stages s
       WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.pipeline_id = v_pipeline AND s.deleted_at IS NULL
         AND (pg_catalog.lower(s.name) = pg_catalog.lower(v_titles[v_index]) OR s.kind = v_kinds[v_index])
       ORDER BY (pg_catalog.lower(s.name) = pg_catalog.lower(v_titles[v_index])) DESC, s."position", s.id LIMIT 1;
      v_stage_ids[v_index] := v_stage_id;
      v_stage_kinds[v_index] := v_stage_kind;
    END LOOP;
  END IF;

  FOR r IN
    SELECT w.id, w.data, w.created_at, w.updated_at, w.created_by FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'deals' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    n_source := n_source + 1;
    BEGIN
      -- Mesma leitura de columnFor (src/services/pipeline.service.ts).
      v_raw := COALESCE(r.data->>'columnId', r.data->>'columnTitle', r.data->>'stage', r.data->>'status', '');
      v_column := NULL;
      FOR v_index IN 1..5 LOOP
        IF v_raw = v_columns[v_index] OR pg_catalog.lower(v_raw) = pg_catalog.lower(v_titles[v_index]) THEN
          v_column := v_index;
          EXIT;
        END IF;
      END LOOP;
      IF v_column IS NULL THEN
        v_column := CASE
          WHEN pg_catalog.lower(v_raw) LIKE '%ganho%' OR pg_catalog.lower(v_raw) LIKE '%won%' THEN 4
          WHEN pg_catalog.lower(v_raw) LIKE '%perdid%' OR pg_catalog.lower(v_raw) LIKE '%lost%' THEN 5
          ELSE 1 END;
      END IF;
      IF v_stage_ids[v_column] IS NULL THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'deals', 'id', r.id, 'reason', 'funil_sem_etapa'));
        CONTINUE;
      END IF;
      v_status := v_stage_kinds[v_column];

      v_value := dz23_private.f2_e3_money(r.data->'value');
      IF v_value IS NULL AND r.data ? 'value' THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'deals', 'id', r.id, 'warning', 'valor_invalido'));
      END IF;
      v_party := dz23_private.f2_e3_uuid(r.data->>'clientId');
      IF v_party IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.parties p WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = v_party) THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'deals', 'id', r.id, 'warning', 'cliente_nao_encontrado'));
        v_party := NULL;
      END IF;

      INSERT INTO public.crm_opportunities AS o (id, tenant_id, company_id, pipeline_id, stage_id, party_id, contact_name, title, value, owner_id, status,
                                                 lost_reason, "position", notes, won_at, lost_at, legacy_source, is_demo, created_at, created_by, updated_by)
      VALUES (r.id, p_tenant_id, p_company_id, v_pipeline, v_stage_ids[v_column], v_party, dz23_private.f2_e3_text(r.data->'contact', 200),
              COALESCE(dz23_private.f2_e3_text(r.data->'title', 200), dz23_private.f2_e3_text(r.data->'company', 200), dz23_private.f2_e3_text(r.data->'contact', 200), 'Oportunidade sem título'),
              COALESCE(v_value, 0), COALESCE(r.created_by, v_actor), v_status,
              CASE WHEN v_status = 'perdida' THEN COALESCE(dz23_private.f2_e3_text(r.data->'lostReason', 1000), 'Motivo não informado no funil antigo') END,
              0, dz23_private.f2_e3_text(r.data->'notes', 5000),
              CASE WHEN v_status = 'ganha' THEN r.updated_at END, CASE WHEN v_status = 'perdida' THEN r.updated_at END,
              'workspace', COALESCE((r.data->'__demo') = 'true'::jsonb, false), r.created_at, COALESCE(r.created_by, v_actor), v_actor)
      ON CONFLICT (id) DO UPDATE SET
        pipeline_id = EXCLUDED.pipeline_id, stage_id = EXCLUDED.stage_id, party_id = EXCLUDED.party_id, contact_name = EXCLUDED.contact_name,
        title = EXCLUDED.title, value = EXCLUDED.value, status = EXCLUDED.status, lost_reason = EXCLUDED.lost_reason, notes = EXCLUDED.notes,
        won_at = EXCLUDED.won_at, lost_at = EXCLUDED.lost_at, is_demo = EXCLUDED.is_demo
       WHERE o.tenant_id = EXCLUDED.tenant_id AND o.company_id = EXCLUDED.company_id
         AND o.legacy_source = 'workspace' AND o.updated_by = v_actor AND o.deleted_at IS NULL
         AND (o.pipeline_id, o.stage_id, o.party_id, o.contact_name, o.title, o.value, o.status, o.lost_reason, o.notes, o.won_at, o.lost_at, o.is_demo)
             IS DISTINCT FROM (EXCLUDED.pipeline_id, EXCLUDED.stage_id, EXCLUDED.party_id, EXCLUDED.contact_name, EXCLUDED.title, EXCLUDED.value,
                               EXCLUDED.status, EXCLUDED.lost_reason, EXCLUDED.notes, EXCLUDED.won_at, EXCLUDED.lost_at, EXCLUDED.is_demo)
      RETURNING (xmax = 0) INTO v_inserted;

      IF FOUND THEN
        IF v_inserted THEN n_inserted := n_inserted + 1; ELSE n_updated := n_updated + 1; END IF;
        PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'deals', r.id, 'crm_opportunities');
      ELSE
        SELECT o.tenant_id, o.company_id, o.legacy_source, o.updated_by, o.deleted_at INTO v_existing FROM public.crm_opportunities o WHERE o.id = r.id;
        IF v_existing.tenant_id IS DISTINCT FROM p_tenant_id OR v_existing.company_id IS DISTINCT FROM p_company_id
           OR v_existing.legacy_source IS DISTINCT FROM 'workspace' THEN
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'deals', 'id', r.id, 'reason', 'id_em_uso_no_dominio_novo'));
        ELSE
          IF v_existing.updated_by IS DISTINCT FROM v_actor OR v_existing.deleted_at IS NOT NULL THEN n_kept := n_kept + 1; ELSE n_unchanged := n_unchanged + 1; END IF;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'deals', r.id, 'crm_opportunities');
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      n_skipped := n_skipped + 1;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'deals', 'id', r.id, 'reason', 'erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object('source', n_source, 'inserted', n_inserted, 'updated', n_updated, 'unchanged', n_unchanged, 'keptNewer', n_kept, 'skipped', n_skipped),
    'crmDefaultPipelineCreated', v_pipeline_created, 'notMigrated', v_not, 'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_sync_deals(text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- pos-quotes → sales_documents 'orcamento' origem 'pdv' (+ linhas)
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_e3_sync_quotes(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_actor constant text := 'system:migracao-f2-e3';
  r record;
  e record;
  v_existing record;
  v_party uuid;
  v_client_raw text;
  v_reason text;
  v_lines jsonb;
  v_item uuid;
  v_quantity numeric;
  v_unit_price numeric;
  v_gross numeric;
  v_line_discount numeric;
  v_description text;
  v_items_total numeric;
  v_discount numeric;
  v_legacy_discount numeric;
  v_total numeric;
  v_legacy_total numeric;
  v_line_total numeric;
  v_allocated numeric;
  v_allocated_sum numeric;
  v_largest_index integer;
  v_largest_total numeric;
  v_index integer;
  v_legacy_number_text text;
  v_number bigint;
  v_status text;
  v_issue date;
  v_valid date;
  v_vendor text;
  v_salesperson uuid;
  v_internal text;
  v_sqlstate text;
  v_constraint text;
  n_source integer := 0;
  n_inserted integer := 0;
  n_unchanged integer := 0;
  n_skipped integer := 0;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
BEGIN
  FOR r IN
    SELECT w.id, w.data, w.created_at, w.created_by FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'pos-quotes' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    n_source := n_source + 1;
    BEGIN
      -- Entra uma vez só: o documento migrado não é regravado (pode estar travado).
      SELECT d.tenant_id, d.company_id, d.legacy_source INTO v_existing FROM public.sales_documents d WHERE d.id = r.id;
      IF FOUND THEN
        IF v_existing.tenant_id = p_tenant_id AND v_existing.company_id = p_company_id AND v_existing.legacy_source = 'workspace' THEN
          n_unchanged := n_unchanged + 1;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'pos-quotes', r.id, 'sales_documents');
        ELSE
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'reason', 'id_em_uso_no_dominio_novo'));
        END IF;
        CONTINUE;
      END IF;

      v_client_raw := dz23_private.f2_e3_text(r.data->'clientId', 200);
      v_party := dz23_private.f2_e3_uuid(v_client_raw);
      IF v_party IS NULL OR NOT EXISTS (SELECT 1 FROM public.parties p WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = v_party) THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id,
          'reason', CASE WHEN v_client_raw IS NULL THEN 'cliente_ausente' ELSE 'cliente_nao_migrado' END));
        CONTINUE;
      END IF;

      -- Linhas: item do catálogo (o mesmo id do produto antigo), quantidade, preço e desconto da linha.
      v_reason := NULL;
      v_lines := '[]'::jsonb;
      v_items_total := 0;
      FOR e IN
        SELECT x.value, x.ordinality FROM pg_catalog.jsonb_array_elements(
          CASE WHEN pg_catalog.jsonb_typeof(r.data->'items') = 'array' THEN r.data->'items' ELSE '[]'::jsonb END) WITH ORDINALITY AS x(value, ordinality)
      LOOP
        IF e.ordinality > 1000 THEN v_reason := 'itens_demais'; EXIT; END IF;
        v_item := dz23_private.f2_e3_uuid(e.value->>'productId');
        IF v_item IS NULL OR NOT EXISTS (SELECT 1 FROM public.catalog_items i WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.id = v_item) THEN
          v_reason := 'item_ausente';
          EXIT;
        END IF;
        v_quantity := pg_catalog.round(dz23_private.f2_e3_decimal(e.value->'quantity'), 4);
        v_unit_price := dz23_private.f2_e3_money(e.value->'unitPrice');
        IF v_quantity IS NULL OR v_quantity <= 0 OR v_quantity > 9999999999 OR v_unit_price IS NULL THEN
          v_reason := 'item_invalido';
          EXIT;
        END IF;
        v_gross := pg_catalog.round(v_quantity * v_unit_price, 2);
        IF v_gross > 999999999999.99 THEN v_reason := 'item_invalido'; EXIT; END IF;
        v_line_discount := LEAST(COALESCE(dz23_private.f2_e3_money(e.value->'discount'), 0), v_gross);
        v_description := COALESCE(dz23_private.f2_e3_text(e.value->'name', 500),
          (SELECT pg_catalog.left(i.name, 500) FROM public.catalog_items i WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.id = v_item));
        v_lines := v_lines || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('position', e.ordinality, 'item', v_item, 'description', v_description,
          'quantity', v_quantity, 'unitPrice', v_unit_price, 'discount', v_line_discount, 'total', v_gross - v_line_discount, 'allocated', 0));
        v_items_total := v_items_total + (v_gross - v_line_discount);
      END LOOP;
      IF v_reason IS NULL AND pg_catalog.jsonb_array_length(v_lines) = 0 THEN
        v_reason := 'sem_itens';
      END IF;
      IF v_reason IS NULL AND v_items_total > 999999999999.99 THEN
        v_reason := 'total_fora_do_limite';
      END IF;
      IF v_reason IS NOT NULL THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'reason', v_reason));
        CONTINUE;
      END IF;

      -- Desconto do cabeçalho rateado ao centavo pelo valor das linhas; a sobra vai para a maior linha.
      v_legacy_discount := COALESCE(dz23_private.f2_e3_money(r.data->'discount'), 0);
      v_discount := LEAST(v_legacy_discount, v_items_total);
      IF v_discount <> v_legacy_discount THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'warning', 'desconto_limitado_ao_total'));
      END IF;
      v_allocated_sum := 0;
      v_largest_index := 0;
      v_largest_total := -1;
      FOR v_index IN 0..pg_catalog.jsonb_array_length(v_lines) - 1 LOOP
        v_line_total := (v_lines->v_index->>'total')::numeric;
        v_allocated := CASE WHEN v_items_total > 0 THEN pg_catalog.floor(v_discount * v_line_total / v_items_total * 100) / 100 ELSE 0 END;
        v_lines := pg_catalog.jsonb_set(v_lines, ARRAY[v_index::text, 'allocated'], pg_catalog.to_jsonb(v_allocated));
        v_allocated_sum := v_allocated_sum + v_allocated;
        IF v_line_total > v_largest_total THEN
          v_largest_total := v_line_total;
          v_largest_index := v_index;
        END IF;
      END LOOP;
      IF v_discount - v_allocated_sum > 0 THEN
        v_lines := pg_catalog.jsonb_set(v_lines, ARRAY[v_largest_index::text, 'allocated'],
          pg_catalog.to_jsonb((v_lines->v_largest_index->>'allocated')::numeric + (v_discount - v_allocated_sum)));
      END IF;
      v_total := v_items_total - v_discount;
      v_legacy_total := dz23_private.f2_e3_money(r.data->'total');
      IF v_legacy_total IS DISTINCT FROM v_total THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'warning', 'total_recalculado'));
      END IF;

      -- Número antigo preservado se livre; senão o próximo da sequência (acima do maior).
      v_legacy_number_text := dz23_private.f2_e3_text(r.data->'number', 40);
      v_number := CASE WHEN v_legacy_number_text ~ '^[0-9]{1,12}$' AND v_legacy_number_text::bigint > 0 THEN v_legacy_number_text::bigint END;
      IF v_number IS NULL OR EXISTS (SELECT 1 FROM public.sales_documents d WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id
                                        AND d.kind = 'orcamento' AND d.number = v_number) THEN
        v_number := dz23_private.f2_e3_next_number(p_tenant_id, p_company_id, 'orcamento');
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'warning', 'numero_renumerado'));
      END IF;

      v_status := CASE r.data->>'status' WHEN 'convertido' THEN 'convertido' WHEN 'expirado' THEN 'expirado' WHEN 'cancelado' THEN 'recusado' ELSE 'enviado' END;
      v_issue := r.created_at::date;
      v_valid := dz23_private.f2_e3_date(r.data->'validUntil');
      IF v_valid IS NOT NULL AND v_valid < v_issue THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'warning', 'validade_anterior_a_emissao'));
        v_valid := NULL;
      END IF;
      v_vendor := pg_catalog.btrim(COALESCE(dz23_private.f2_e3_text(r.data->'vendor', 200), ''));
      v_salesperson := NULL;
      IF v_vendor <> '' THEN
        SELECT s.id INTO v_salesperson FROM public.salespeople s
         WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.deleted_at IS NULL
           AND pg_catalog.lower(pg_catalog.btrim(s.name)) = pg_catalog.lower(v_vendor)
         ORDER BY s.created_at, s.id LIMIT 1;
      END IF;
      v_internal := pg_catalog.concat_ws(E'\n',
        'Orçamento do PDV nº ' || COALESCE(v_legacy_number_text, 's/n') || ' (migrado do cadastro antigo).',
        CASE WHEN v_vendor <> '' AND v_salesperson IS NULL THEN 'Vendedor no PDV: ' || v_vendor || '.' END,
        CASE WHEN dz23_private.f2_e3_text(r.data->'convertedSaleId', 200) IS NOT NULL THEN 'Convertido no PDV na venda ' || dz23_private.f2_e3_text(r.data->'convertedSaleId', 200) || '.' END);

      INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, salesperson_id, issue_date, valid_until, discount_type,
                                         items_total, discount, freight, other_costs, total, notes, internal_notes, origin, owner_id, is_demo, legacy_source,
                                         created_by, updated_by)
      VALUES (r.id, p_tenant_id, p_company_id, 'orcamento', v_number, v_status, v_party, v_salesperson, v_issue, v_valid, 'valor',
              v_items_total, v_discount, 0, 0, v_total, dz23_private.f2_e3_text(r.data->'notes', 5000), pg_catalog.left(v_internal, 5000), 'pdv',
              COALESCE(r.created_by, v_actor), false, 'workspace', COALESCE(r.created_by, v_actor), v_actor);
      INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, discount,
                                               line_total, allocated_discount, created_by, updated_by)
      SELECT p_tenant_id, p_company_id, r.id, (l.value->>'position')::integer, (l.value->>'item')::uuid, l.value->>'description',
             (l.value->>'quantity')::numeric, (l.value->>'unitPrice')::numeric, (l.value->>'discount')::numeric, (l.value->>'total')::numeric,
             (l.value->>'allocated')::numeric, v_actor, v_actor
        FROM pg_catalog.jsonb_array_elements(v_lines) AS l(value);
      -- A conferência dos totais (gatilho adiado da C2) roda aqui, dentro do bloco deste registro: se
      -- não fechar, este orçamento sai como erro_banco e o resto da migração segue.
      SET CONSTRAINTS public.trg_sales_documents_reconcile, public.trg_sales_document_items_reconcile IMMEDIATE;
      SET CONSTRAINTS public.trg_sales_documents_reconcile, public.trg_sales_document_items_reconcile DEFERRED;

      n_inserted := n_inserted + 1;
      PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'pos-quotes', r.id, 'sales_documents');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      SET CONSTRAINTS public.trg_sales_documents_reconcile, public.trg_sales_document_items_reconcile DEFERRED;
      n_skipped := n_skipped + 1;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'pos-quotes', 'id', r.id, 'reason', 'erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  PERFORM dz23_private.f2_e3_bump_sequence(p_tenant_id, p_company_id, 'orcamento');

  RETURN pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object('source', n_source, 'inserted', n_inserted, 'updated', 0, 'unchanged', n_unchanged, 'keptNewer', 0, 'skipped', n_skipped),
    'notMigrated', v_not, 'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_sync_quotes(text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- contracts → sales_contracts (sempre rascunho)
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_e3_sync_contracts(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_actor constant text := 'system:migracao-f2-e3';
  r record;
  v_existing record;
  v_party uuid;
  v_client_raw text;
  v_start date;
  v_end date;
  v_terms jsonb;
  v_title text;
  v_number integer;
  v_sqlstate text;
  v_constraint text;
  n_source integer := 0;
  n_inserted integer := 0;
  n_unchanged integer := 0;
  n_skipped integer := 0;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
BEGIN
  FOR r IN
    SELECT w.id, w.data, w.created_at, w.created_by FROM public.workspace_records w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'contracts' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    n_source := n_source + 1;
    BEGIN
      -- Entra uma vez só (o número da sequência é consumido na primeira cópia).
      SELECT c.tenant_id, c.company_id, c.legacy_source INTO v_existing FROM public.sales_contracts c WHERE c.id = r.id;
      IF FOUND THEN
        IF v_existing.tenant_id = p_tenant_id AND v_existing.company_id = p_company_id AND v_existing.legacy_source = 'workspace' THEN
          n_unchanged := n_unchanged + 1;
          PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'contracts', r.id, 'sales_contracts');
        ELSE
          n_skipped := n_skipped + 1;
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contracts', 'id', r.id, 'reason', 'id_em_uso_no_dominio_novo'));
        END IF;
        CONTINUE;
      END IF;

      v_client_raw := dz23_private.f2_e3_text(r.data->'clientId', 200);
      v_party := dz23_private.f2_e3_uuid(v_client_raw);
      IF v_party IS NULL OR NOT EXISTS (SELECT 1 FROM public.parties p WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = v_party) THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contracts', 'id', r.id,
          'reason', CASE WHEN v_client_raw IS NULL THEN 'cliente_ausente' ELSE 'cliente_nao_migrado' END));
        CONTINUE;
      END IF;

      v_start := COALESCE(dz23_private.f2_e3_date(r.data->'startDate'), r.created_at::date);
      v_end := dz23_private.f2_e3_date(r.data->'endDate');
      IF v_end IS NOT NULL AND v_end < v_start THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contracts', 'id', r.id, 'warning', 'fim_anterior_ao_inicio'));
        v_end := NULL;
      END IF;
      v_title := dz23_private.f2_e3_text(r.data->'title', 500);
      v_terms := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
        'origem', 'workspace:contracts',
        'titulo', v_title,
        'valor', r.data->'value',
        'statusAntigo', r.data->'status',
        'assinadoEm', r.data->'signedAt',
        'clienteNome', r.data->'clientName',
        'dealId', r.data->'dealId',
        'invoiceId', r.data->'invoiceId',
        'envelopeId', r.data->'envelopeId',
        'secoes', CASE WHEN pg_catalog.jsonb_typeof(r.data->'sections') = 'array' THEN r.data->'sections' ELSE '[]'::jsonb END,
        'versoes', CASE WHEN pg_catalog.jsonb_typeof(r.data->'versions') = 'array' THEN r.data->'versions' ELSE '[]'::jsonb END,
        'eventos', CASE WHEN pg_catalog.jsonb_typeof(r.data->'events') = 'array' THEN r.data->'events' ELSE '[]'::jsonb END));
      IF pg_catalog.octet_length(v_terms::text) > 1048576 THEN
        n_skipped := n_skipped + 1;
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contracts', 'id', r.id, 'reason', 'termos_grandes_demais'));
        CONTINUE;
      END IF;

      v_number := dz23_private.f2_e3_next_number(p_tenant_id, p_company_id, 'contrato')::integer;
      INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, discount_type, discount_amount, billing_frequency, billing_day,
                                         start_date, end_mode, end_date, payment_method, terms, notes, owner_id, legacy_source, created_at, created_by, updated_by)
      VALUES (r.id, p_tenant_id, p_company_id, v_number, v_party, 'rascunho', 'valor', 0, 'mensal', NULL,
              v_start, CASE WHEN v_end IS NULL THEN 'sem_fim' ELSE 'ate_data' END, v_end, 'a_combinar', v_terms,
              NULLIF(pg_catalog.left(pg_catalog.concat_ws(E'\n\n', CASE WHEN v_title IS NOT NULL THEN 'Contrato antigo: ' || v_title END,
                                                         dz23_private.f2_e3_text(r.data->'notes', 9000)), 10000), ''),
              COALESCE(r.created_by, v_actor), 'workspace', r.created_at, COALESCE(r.created_by, v_actor), v_actor);
      n_inserted := n_inserted + 1;
      PERFORM dz23_private.f2_e3_mark(p_tenant_id, p_company_id, 'contracts', r.id, 'sales_contracts');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      n_skipped := n_skipped + 1;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'contracts', 'id', r.id, 'reason', 'erro_banco',
        'sqlstate', v_sqlstate, 'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object('source', n_source, 'inserted', n_inserted, 'updated', 0, 'unchanged', n_unchanged, 'keptNewer', 0, 'skipped', n_skipped),
    'notMigrated', v_not, 'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_e3_sync_contracts(text, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- Entrada: uma empresa por chamada.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f2_sync_legacy_records(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_resource text;
  v_part jsonb;
  v_counts jsonb := '{}'::jsonb;
  v_not jsonb := '[]'::jsonb;
  v_warn jsonb := '[]'::jsonb;
  v_pipeline_created boolean := false;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR pg_catalog.char_length(p_tenant_id) NOT BETWEEN 1 AND 200 OR pg_catalog.char_length(p_company_id) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_SCOPE_REQUIRED' USING ERRCODE = '22023',
      DETAIL = 'Informe o inquilino e a empresa: a cópia é sempre de uma empresa só.';
  END IF;
  -- Duas execuções para a mesma empresa fazem fila (a segunda vê a primeira confirmada).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dz23:f2-e3:' || p_tenant_id || pg_catalog.chr(31) || p_company_id, 0));

  FOREACH v_resource IN ARRAY ARRAY['contacts', 'products', 'pos-commission-rules', 'deals', 'pos-quotes', 'contracts'] LOOP
    v_part := CASE v_resource
      WHEN 'contacts' THEN dz23_private.f2_e3_sync_contacts(p_tenant_id, p_company_id)
      WHEN 'products' THEN dz23_private.f2_e3_sync_products(p_tenant_id, p_company_id)
      WHEN 'pos-commission-rules' THEN dz23_private.f2_e3_sync_commission_rules(p_tenant_id, p_company_id)
      WHEN 'deals' THEN dz23_private.f2_e3_sync_deals(p_tenant_id, p_company_id)
      WHEN 'pos-quotes' THEN dz23_private.f2_e3_sync_quotes(p_tenant_id, p_company_id)
      WHEN 'contracts' THEN dz23_private.f2_e3_sync_contracts(p_tenant_id, p_company_id)
    END;
    v_counts := v_counts || pg_catalog.jsonb_build_object(v_resource, v_part->'counts');
    IF v_part ? 'salespeople' THEN
      v_counts := v_counts || pg_catalog.jsonb_build_object('salespeople', v_part->'salespeople');
    END IF;
    IF (v_part->'crmDefaultPipelineCreated') = 'true'::jsonb THEN
      v_pipeline_created := true;
    END IF;
    v_not := v_not || COALESCE(v_part->'notMigrated', '[]'::jsonb);
    v_warn := v_warn || COALESCE(v_part->'warnings', '[]'::jsonb);
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'tenantId', p_tenant_id,
    'companyId', p_company_id,
    'migration', '20261202001800_f2_migra_registros_legados',
    'counts', v_counts,
    'crmDefaultPipelineCreated', v_pipeline_created,
    'notMigrated', v_not,
    'warnings', v_warn);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.f2_sync_legacy_records(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.f2_sync_legacy_records(text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.f2_sync_legacy_records(text, text) TO dz23_migrator;

-- ------------------------------------------------------------------------------------------------
-- Cópia de todas as empresas com registro antigo. O gatilho de atividade fica desligado só aqui:
-- a marca __migratedTo não é edição de usuário e não deve virar evento na linha do tempo.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
DO $f2_migra_legados_run$
DECLARE
  scope record;
BEGIN
  FOR scope IN
    SELECT DISTINCT w.tenant_id, w.company_id FROM public.workspace_records w
     WHERE w.resource IN ('contacts', 'products', 'pos-commission-rules', 'deals', 'pos-quotes', 'contracts') AND w.deleted_at IS NULL
     ORDER BY w.tenant_id, w.company_id
  LOOP
    PERFORM dz23_private.f2_sync_legacy_records(scope.tenant_id, scope.company_id);
  END LOOP;
  -- A marca nos produtos enfileira o gatilho adiado de estoque (trg_product_stock_ledger; o estoque não
  -- muda, então ele só confere e sai). Com evento pendente o ALTER TABLE abaixo é recusado (55006):
  -- dispara agora e volta a adiar na conferência final.
  SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
END
$f2_migra_legados_run$;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;

-- Conferência final: funções sem EXECUTE público, a de entrada sem EXECUTE para os papéis de
-- execução e como SECURITY DEFINER de search_path fixo; gatilho de atividade de volta.
DO $f2_migra_legados_check$
DECLARE
  migration_function regprocedure;
  runtime_role text;
BEGIN
  SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;
  FOREACH migration_function IN ARRAY ARRAY[
    'dz23_private.f2_sync_legacy_records(text, text)',
    'dz23_private.f2_e3_text(jsonb, integer)',
    'dz23_private.f2_e3_decimal(jsonb)',
    'dz23_private.f2_e3_money(jsonb)',
    'dz23_private.f2_e3_date(jsonb)',
    'dz23_private.f2_e3_uuid(text)',
    'dz23_private.f2_e3_seed_uuid(text)',
    'dz23_private.f2_e3_crm_id(text, text, text, text)',
    'dz23_private.f2_e3_cpf(text)',
    'dz23_private.f2_e3_cnpj(text)',
    'dz23_private.f2_e3_mark(text, text, text, uuid, text)',
    'dz23_private.f2_e3_next_number(text, text, text)',
    'dz23_private.f2_e3_bump_sequence(text, text, text)',
    'dz23_private.f2_e3_category(text, text, text)',
    'dz23_private.f2_e3_sync_contacts(text, text)',
    'dz23_private.f2_e3_sync_products(text, text)',
    'dz23_private.f2_e3_sync_commission_rules(text, text)',
    'dz23_private.f2_e3_sync_deals(text, text)',
    'dz23_private.f2_e3_sync_quotes(text, text)',
    'dz23_private.f2_e3_sync_contracts(text, text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = migration_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_FUNCTION_EXPOSED:%', migration_function;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege('dz23_app', migration_function, 'EXECUTE')
         OR pg_catalog.has_function_privilege(runtime_role, migration_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_FUNCTION_EXPOSED:%:%', migration_function, runtime_role;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.f2_sync_legacy_records(text, text)'::pg_catalog.regprocedure
       AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog']
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_FUNCTION_EXPOSED:%', 'f2_sync_legacy_records sem SECURITY DEFINER ou search_path fixo';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = 'trg_workspace_activity' AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_ACTIVITY_TRIGGER_OFF';
  END IF;
END
$f2_migra_legados_check$;

SET LOCAL search_path TO DEFAULT;
