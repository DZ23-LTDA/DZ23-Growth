-- F7-C5 (REQ-F7-025, ADR-0010 §4.2): a prévia que a pessoa vê fica presa à operação da ferramenta. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Número reservado para a C5 (20270101000900).
--
--   agent_tool_operations.preview_envelope   a prévia (resumo, valor, destinatário, efeitos), no envelope cifrado que a tabela já usa.
--   agent_tool_operations.preview_hash       SHA-256 da prévia com a ação e o pedido. É o que a aprovação devolve e o servidor confere.
--
-- Travas: colunas novas sem valor padrão, sem reescrever a tabela. Operação antiga fica sem prévia; se ainda estiver pendente, a primeira
-- aprovação mostra a prévia e pede outra. Isolamento e permissões da tabela não mudam.
-- Reversão manual: scripts/down/20270101000900_f7_acoes_previa.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7c5_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.agent_tool_operations') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_DEPENDENCY_MISSING:%', 'agent_tool_operations';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_app') THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_DEPENDENCY_MISSING:%', 'dz23_app';
  END IF;
END
$f7c5_role$;

ALTER TABLE public.agent_tool_operations ADD COLUMN preview_envelope jsonb, ADD COLUMN preview_hash text;
ALTER TABLE public.agent_tool_operations
  ADD CONSTRAINT agent_tool_operations_preview_hash_check CHECK (preview_hash IS NULL OR preview_hash ~ '^[0-9a-f]{64}$'::text),
  ADD CONSTRAINT agent_tool_operations_preview_pair_check CHECK ((preview_envelope IS NULL) = (preview_hash IS NULL));
COMMENT ON COLUMN public.agent_tool_operations.preview_envelope IS 'F7-C5: a prévia mostrada a quem aprova, cifrada.';
COMMENT ON COLUMN public.agent_tool_operations.preview_hash IS 'F7-C5: SHA-256 da prévia; aprovar exige este valor.';

DO $f7c5_check$
DECLARE
  v_column text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.agent_tool_operations'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_RLS_MISSING:%', 'agent_tool_operations';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['preview_envelope', 'preview_hash'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.agent_tool_operations', v_column, 'SELECT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.agent_tool_operations', v_column, 'INSERT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.agent_tool_operations', v_column, 'UPDATE')
       OR pg_catalog.has_column_privilege('public', 'public.agent_tool_operations', v_column, 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_PRIVILEGE:%', v_column;
    END IF;
  END LOOP;
END
$f7c5_check$;

SET LOCAL search_path TO DEFAULT;
