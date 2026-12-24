-- F7-FIX-SEG-2 (SEG2-3, SEG2-5 e o que faltava de SEG-K3-2 e SEG-K3-4; REQ-F7-050, 053 e 059; ADR-0012): a origem "feito pela IA X, autorizada
-- por Y" em todas as trilhas, e a contagem real de itens no limite da conexão. Roda na transação do motor, como dz23_migrator.
--
--   via_* em inbox_audit_events, fiscal_audit_events e oauth_audit_events   as mesmas quatro colunas de audit_trail (20270101001810).
--   valor padrão de via_*, nas quatro trilhas   lê a origem que o app deixa na transação (dz23.via_*, em database/pool/context-pool.ts). Quem grava
--                                               a trilha não sabe disso: vale para o drizzle, para SQL direto e para função do banco. Vazia = a pessoa.
--   connection_daily_usage                      a quantidade pode AUMENTAR quando a operação termina; nunca diminuir, nem mudar depois.
--
-- As trilhas continuam só de inserção: gatilhos, RLS e privilégios não mudam, e nenhuma linha antiga é tocada.
-- Travas: o valor padrão não é volátil e vale NULL agora, então nenhuma tabela é reescrita. As regras entram NOT VALID para não reler as trilhas.
-- Reversão manual: scripts/down/20270101001820_f7_origem_trilhas.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7seg2_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['audit_trail', 'inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events', 'connection_daily_usage'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_ORIGEM_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7seg2_role$;

DO $f7seg2_columns$
DECLARE
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ADD COLUMN via_connection_id uuid, ADD COLUMN via_client_name text, ADD COLUMN via_function_key text, ADD COLUMN via_operation_id uuid', v_name);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (
      (via_connection_id IS NULL AND via_client_name IS NULL AND via_function_key IS NULL AND via_operation_id IS NULL)
      OR (via_connection_id IS NOT NULL AND via_client_name IS NOT NULL AND pg_catalog.char_length(via_client_name) BETWEEN 1 AND 200
        AND via_function_key IS NOT NULL AND pg_catalog.char_length(via_function_key) BETWEEN 1 AND 200)) NOT VALID', v_name, v_name || '_via_check');
    EXECUTE pg_catalog.format('COMMENT ON COLUMN public.%I.via_connection_id IS %L', v_name, 'F7-FIX-SEG-2: a conexão (aplicativo ou chave) que fez isto em nome da pessoa. Vazia = a própria pessoa.');
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['audit_trail', 'inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'] LOOP
    EXECUTE pg_catalog.format($default$ALTER TABLE public.%I
      ALTER COLUMN via_connection_id SET DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_connection_id', true), '')::uuid,
      ALTER COLUMN via_client_name SET DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_client_name', true), ''),
      ALTER COLUMN via_function_key SET DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_function_key', true), ''),
      ALTER COLUMN via_operation_id SET DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_operation_id', true), '')::uuid$default$, v_name);
  END LOOP;
END
$f7seg2_columns$;

CREATE OR REPLACE FUNCTION dz23_private.connection_daily_usage_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'reservada' THEN
      RAISE EXCEPTION 'CONNECTION_USAGE_START_INVALID' USING ERRCODE = '23514', DETAIL = 'A operação começa reservada.';
    END IF;
    RETURN NEW;
  END IF;
  -- Incerta ainda pode ser esclarecida, e devolvida que a rota confirmou depois conta. Concluída é final: estorno não devolve limite.
  IF NOT (
    (OLD.status = 'reservada' AND NEW.status IN ('concluida', 'incerta', 'devolvida'))
    OR (OLD.status = 'incerta' AND NEW.status IN ('concluida', 'devolvida'))
    OR (OLD.status = 'devolvida' AND NEW.status = 'concluida')
  ) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'Operação encerrada não muda.';
  END IF;
  -- A quantidade real só entra com a conclusão, e só para mais. Quem não contava nota, mensagem ou exclusão continua sem contar.
  IF (NEW.items, NEW.invoices, NEW.messages, NEW.deletions) IS DISTINCT FROM (OLD.items, OLD.invoices, OLD.messages, OLD.deletions)
     AND (NEW.status <> 'concluida' OR NEW.items < OLD.items
       OR NEW.invoices < OLD.invoices OR (OLD.invoices = 0 AND NEW.invoices <> 0)
       OR NEW.messages < OLD.messages OR (OLD.messages = 0 AND NEW.messages <> 0)
       OR NEW.deletions < OLD.deletions OR (OLD.deletions = 0 AND NEW.deletions <> 0)) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_COUNT_INVALID' USING ERRCODE = '23514', DETAIL = 'A quantidade só aumenta, e só quando a operação termina.';
  END IF;
  RETURN NEW;
END;
$guard$;
GRANT UPDATE (items, invoices, messages, deletions) ON public.connection_daily_usage TO dz23_app;

-- Conferência final: qualquer desvio desfaz a migração inteira. Um privilégio por chamada (R-F7-74).
DO $f7seg2_check$
DECLARE
  v_table text;
  v_name text;
  v_role text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['audit_trail', 'inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'] LOOP
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_name IN ARRAY ARRAY['via_connection_id', 'via_client_name', 'via_function_key', 'via_operation_id'] LOOP
        IF pg_catalog.has_column_privilege(v_role, 'public.' || v_table, v_name, 'UPDATE') THEN
          RAISE EXCEPTION 'DZ23_F7_ORIGEM_PRIVILEGE:%:%:%:UPDATE', v_table, v_name, v_role;
        END IF;
      END LOOP;
      FOREACH v_name IN ARRAY ARRAY['DELETE', 'TRUNCATE'] LOOP
        IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, v_name) THEN
          RAISE EXCEPTION 'DZ23_F7_ORIGEM_PRIVILEGE:%:%:%', v_table, v_role, v_name;
        END IF;
      END LOOP;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_ORIGEM_RLS_MISSING:%', v_table;
    END IF;
    FOREACH v_name IN ARRAY ARRAY['append_only', 'no_truncate'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_table)
                      AND NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname = 'trg_' || v_table || '_' || v_name) THEN
        RAISE EXCEPTION 'DZ23_F7_ORIGEM_GUARD_MISSING:%:%', v_table, v_name;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['items', 'invoices', 'messages', 'deletions'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.connection_daily_usage', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_ORIGEM_PRIVILEGE:connection_daily_usage:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['amount_cents', 'business_date', 'connection_id', 'function_key', 'request_hash'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.connection_daily_usage', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_ORIGEM_PRIVILEGE:connection_daily_usage:%:UPDATE', v_name;
    END IF;
  END LOOP;
END
$f7seg2_check$;

SET LOCAL search_path TO DEFAULT;
