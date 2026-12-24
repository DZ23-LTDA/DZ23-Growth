-- F7-FIX-SEG-K3 (SEG-K3-1 e SEG-K3-4, PEND-191; REQ-F7-032, 050, 053 e 059; ADR-0012): duas falhas do despacho interno, a porta por onde a
-- IA conectada executa rotas do sistema. Roda na transação do motor, como dz23_migrator.
--
--   connection_daily_usage.request_hash   resumo (SHA-256) do pedido que reservou o limite. A mesma operação só pode repetir com o mesmo
--                                         conteúdo. Gravado uma vez; o dz23_app não o altera.
--   connection_daily_usage_guard          devolvida pode virar concluida: se a rota confirmar depois da devolução, o que aconteceu conta. As
--                                         outras passagens ficam como eram.
--   audit_trail.via_*                     de qual conexão veio a mudança: a conexão, o nome do cliente naquele momento, a função e o número da
--                                         operação (vazio em consulta). Vazias = a própria pessoa, na tela. A pessoa continua em actor_id.
--
-- A trilha continua só de inserção: gatilhos, RLS e privilégios não mudam, e nenhuma linha antiga é tocada.
-- Travas: colunas novas vazias, sem reescrever tabela. A regra da trilha entra NOT VALID para não reler a trilha inteira com ela travada: vale
-- para toda linha nova, e as antigas a cumprem porque têm as quatro colunas vazias.
-- Reversão manual: scripts/down/20270101001810_f7_despacho_seguranca.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7segk3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.connection_daily_usage') IS NULL OR pg_catalog.to_regclass('public.audit_trail') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_DEPENDENCY_MISSING';
  END IF;
END
$f7segk3_role$;

ALTER TABLE public.connection_daily_usage
  ADD COLUMN request_hash text,
  ADD CONSTRAINT connection_daily_usage_request_hash_check CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'::text);
COMMENT ON COLUMN public.connection_daily_usage.request_hash IS 'F7-FIX-SEG-K3: SHA-256 do pedido que reservou. A mesma operação com outro conteúdo é recusada.';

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
  RETURN NEW;
END;
$guard$;

ALTER TABLE public.audit_trail
  ADD COLUMN via_connection_id uuid,
  ADD COLUMN via_client_name text,
  ADD COLUMN via_function_key text,
  ADD COLUMN via_operation_id uuid;
ALTER TABLE public.audit_trail ADD CONSTRAINT audit_trail_via_check CHECK (
  (via_connection_id IS NULL AND via_client_name IS NULL AND via_function_key IS NULL AND via_operation_id IS NULL)
  OR (via_connection_id IS NOT NULL AND via_client_name IS NOT NULL AND pg_catalog.char_length(via_client_name) BETWEEN 1 AND 200
    AND via_function_key IS NOT NULL AND pg_catalog.char_length(via_function_key) BETWEEN 1 AND 200)) NOT VALID;
COMMENT ON COLUMN public.audit_trail.via_connection_id IS 'F7-FIX-SEG-K3: a conexão (aplicativo ou chave) que fez isto em nome de actor_id. Vazia = a própria pessoa.';
COMMENT ON COLUMN public.audit_trail.via_client_name IS 'Nome do cliente da conexão no momento do evento.';
COMMENT ON COLUMN public.audit_trail.via_function_key IS 'Função do catálogo que rodou.';
COMMENT ON COLUMN public.audit_trail.via_operation_id IS 'Número da operação (connection_daily_usage.operation_id). Vazio em consulta.';

-- Conferência final: qualquer desvio desfaz a migração inteira. Um privilégio por chamada (R-F7-74): com lista, basta um deles para dar certo.
DO $f7segk3_check$
DECLARE
  v_name text;
  v_role text;
BEGIN
  IF pg_catalog.has_column_privilege('dz23_app', 'public.connection_daily_usage', 'request_hash', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_PRIVILEGE:connection_daily_usage:request_hash:UPDATE';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.connection_daily_usage', 'request_hash', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_PRIVILEGE:connection_daily_usage:request_hash:INSERT';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['via_connection_id', 'via_client_name', 'via_function_key', 'via_operation_id'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.audit_trail', v_name, 'SELECT')
      OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.audit_trail', v_name, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F7_DESPACHO_PRIVILEGE:audit_trail:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_column_privilege(v_role, 'public.audit_trail', v_name, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F7_DESPACHO_PRIVILEGE:audit_trail:%:%:UPDATE', v_name, v_role;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', 'public.audit_trail', v_name) THEN
      RAISE EXCEPTION 'DZ23_F7_DESPACHO_PRIVILEGE:audit_trail:%', v_name;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.audit_trail'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgname IN ('trg_audit_trail_a_append_only', 'trg_audit_trail_append_only', 'trg_audit_trail_no_truncate')) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_AUDIT_GUARD_MISSING';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['audit_trail', 'connection_daily_usage'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.' || v_name) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_DESPACHO_RLS_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7segk3_check$;

SET LOCAL search_path TO DEFAULT;
