-- F7-LOTE-IA, parte 1 (REQ-F7-033, 050 e 059): o que a chave de API guarda sobre quem a usa. Roda na transação do motor, como dz23_migrator.
--
--   secret_held_by   quem recebeu o segredo que vale agora (criou ou girou). Só essa pessoa muda o que a chave pode; outra gira primeiro.
--   usage_kind       'ia' (assistente) ou 'sistema' (loja, site, outro programa), escolhido ao criar e fixo. Diz quantas linhas ela lê por dia.
--   sofia:message    permissão própria de conversar com a Sofia. Quem já conversava (modules:read) a recebe: nenhuma integração para.
--
-- As chaves que já existem ficam como assistente, o limite menor. Quem tem o segredo delas sai da trilha: o último que criou ou girou.
-- RLS e privilégios não mudam. Travas: coluna com valor fixo não reescreve a tabela, que é pequena.
-- Reversão manual: scripts/down/20270101001801_f7_credenciais_de_uso.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7lote1_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['developer_api_keys', 'developer_api_key_audit_events'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7lote1_role$;

-- Ninguém cria nem muda chave entre o preenchimento e a conferência do fim.
LOCK TABLE public.developer_api_keys IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.developer_api_keys
  ADD COLUMN secret_held_by text,
  ADD COLUMN usage_kind text NOT NULL DEFAULT 'ia',
  ADD CONSTRAINT developer_api_keys_usage_kind_check CHECK (usage_kind IN ('ia', 'sistema'));

UPDATE public.developer_api_keys AS k
   SET secret_held_by = COALESCE((
     SELECT e.actor_id FROM public.developer_api_key_audit_events AS e
      WHERE e.api_key_id = k.id AND e.tenant_id = k.tenant_id AND e.company_id = k.company_id
        AND e.action IN ('key.created', 'key.rotated') AND e.outcome = 'success' AND e.actor_id IS NOT NULL
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1), k.created_by);
UPDATE public.developer_api_keys
   SET permissions = permissions || '["sofia:message"]'::jsonb
 WHERE permissions @> '["modules:read"]'::jsonb AND NOT permissions @> '["sofia:message"]'::jsonb;
ALTER TABLE public.developer_api_keys ALTER COLUMN secret_held_by SET NOT NULL;
COMMENT ON COLUMN public.developer_api_keys.secret_held_by IS 'F7-LOTE-IA: quem recebeu o segredo que vale agora. Muda só junto com o segredo.';
COMMENT ON COLUMN public.developer_api_keys.usage_kind IS 'F7-LOTE-IA: ia ou sistema. Escolhido ao criar; não muda.';

CREATE FUNCTION dz23_private.developer_api_keys_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Quem cria recebe o segredo.
    NEW.secret_held_by := COALESCE(NEW.secret_held_by, NEW.created_by);
    RETURN NEW;
  END IF;
  IF NEW.usage_kind IS DISTINCT FROM OLD.usage_kind THEN
    RAISE EXCEPTION 'DEVELOPER_API_KEY_USAGE_KIND_FIXED' USING ERRCODE = '23514', DETAIL = 'O tipo de uso é escolhido ao criar a chave.';
  END IF;
  IF NEW.secret_held_by IS DISTINCT FROM OLD.secret_held_by AND NEW.token_digest = OLD.token_digest THEN
    RAISE EXCEPTION 'DEVELOPER_API_KEY_SECRET_HOLDER_FIXED' USING ERRCODE = '23514', DETAIL = 'Quem tem o segredo só muda com um segredo novo.';
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.developer_api_keys_guard() FROM PUBLIC;
CREATE TRIGGER trg_developer_api_keys_guard BEFORE INSERT OR UPDATE ON public.developer_api_keys
  FOR EACH ROW EXECUTE FUNCTION dz23_private.developer_api_keys_guard();

-- Conferência final: qualquer desvio desfaz a migração inteira. A primeira conta linhas: NO FORCE e row_security off, porque sob RLS
-- "nenhuma" poderia ser mentira. A segunda confere que a proteção voltou.
ALTER TABLE public.developer_api_keys NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);
DO $f7lote1_rows$
BEGIN
  IF EXISTS (SELECT 1 FROM public.developer_api_keys WHERE permissions @> '["modules:read"]'::jsonb AND NOT permissions @> '["sofia:message"]'::jsonb) THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_PERMISSIONS';
  END IF;
END
$f7lote1_rows$;
SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.developer_api_keys FORCE ROW LEVEL SECURITY;

DO $f7lote1_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.developer_api_keys') AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_RLS_MISSING';
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', 'dz23_private.developer_api_keys_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_CREDENCIAIS_PRIVILEGE:developer_api_keys_guard';
  END IF;
END
$f7lote1_check$;

SET LOCAL search_path TO DEFAULT;
