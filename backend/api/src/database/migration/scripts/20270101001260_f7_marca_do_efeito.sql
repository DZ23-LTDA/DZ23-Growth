-- F7-FIX-K4G: a marca do efeito na trilha do pedido de uma conexão. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Quando uma gravação da ação vale, a mesma transação põe na trilha do pedido a linha 'connection.operation.effect'. O índice único garante uma por pedido,
-- e é por ele que a resposta "não aconteceu" descobre que aconteceu. Só cria o índice: nenhuma linha, função, regra ou permissão muda.
-- Bloco final (falha fechada): o índice existe, vale, é único e tem a mesma condição que o servidor escreve.
--
-- Reversão manual: scripts/down/20270101001260_f7_marca_do_efeito.sql.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7fixk4g_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_MARCA_DO_EFEITO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.agent_tool_audit_events') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_MARCA_DO_EFEITO_DEPENDENCY_MISSING:%', 'agent_tool_audit_events';
  END IF;
END
$f7fixk4g_role$;

CREATE UNIQUE INDEX uq_agent_tool_audit_events_effect ON public.agent_tool_audit_events USING btree (tenant_id, company_id, operation_id)
  WHERE action = 'connection.operation.effect';

DO $f7fixk4g_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i WHERE i.indexrelid = pg_catalog.to_regclass('public.uq_agent_tool_audit_events_effect') AND i.indisunique AND i.indisvalid
       AND i.indrelid = 'public.agent_tool_audit_events'::pg_catalog.regclass AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) LIKE '%''connection.operation.effect''%') THEN
    RAISE EXCEPTION 'DZ23_F7_MARCA_DO_EFEITO_INDEX_MISSING';
  END IF;
END
$f7fixk4g_check$;

SET LOCAL search_path TO DEFAULT;
