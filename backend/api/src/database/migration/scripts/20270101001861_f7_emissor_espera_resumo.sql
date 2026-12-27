-- F7-ON-AUTO (DEC-79): muita empresa esperando o emissor vira um aviso só para quem opera. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Só cria uma função: não muda coluna nem apaga linha.
-- Reversão manual: scripts/down/20270101001861_f7_emissor_espera_resumo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $onauto_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_ESPERA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.fiscal_issuer_late(timestamp with time zone, boolean, integer)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_ESPERA_DEPENDENCY_MISSING:%', 'dz23_private.fiscal_issuer_late';
  END IF;
END
$onauto_role$;

-- Mais de `p_above` empresas ativas sem emissor há mais de 1 hora (a mesma regra de `fiscal_issuer_late`): devolve UMA linha com o total, o motivo mais
-- comum (vazio = nunca tentada) e até 10 ids. `due`: é hora de avisar, porque mais de `p_above` estão sem aviso na última hora ou porque o último aviso
-- já passou de 1 hora; nesse caso todas ficam marcadas como avisadas agora. Até `p_above`: nenhuma linha, e vale um aviso por empresa.
CREATE FUNCTION dz23_private.fiscal_issuer_late_summary(p_now timestamp with time zone, p_force boolean, p_above integer)
  RETURNS TABLE (total integer, due boolean, reason text, reason_total integer, companies text[])
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $onauto_summary$
  WITH late AS (
    SELECT account.tenant_id, account.company_id, account.last_error_code, account.waiting_alert_at, account.created_at
      FROM public.companies AS company
      JOIN public.fiscal_issuer_accounts AS account ON account.company_id = company.id
     WHERE company.status = 'active'
       AND CASE WHEN account.status = 'pronto' THEN account.updated_at ELSE account.created_at END <= p_now - interval '1 hour'
       AND NOT EXISTS (SELECT 1 FROM public.integration_connections AS link WHERE link.company_id = company.id AND link.provider_id = 'open_notas_br')
  ), counted AS (
    SELECT count(*)::integer AS total,
           p_force OR count(*) FILTER (WHERE late.waiting_alert_at IS NULL OR late.waiting_alert_at <= p_now - interval '1 hour') > p_above
             OR COALESCE(max(late.waiting_alert_at) <= p_now - interval '1 hour', true) AS due
      FROM late
  ), common AS (
    SELECT late.last_error_code AS reason, count(*)::integer AS reason_total FROM late GROUP BY 1 ORDER BY 2 DESC, 1 NULLS LAST LIMIT 1
  ), marked AS (
    UPDATE public.fiscal_issuer_accounts AS account SET waiting_alert_at = p_now
      FROM late, counted
     WHERE counted.total > p_above AND counted.due AND account.tenant_id = late.tenant_id AND account.company_id = late.company_id
  )
  SELECT counted.total, counted.due, common.reason, common.reason_total,
         ARRAY(SELECT late.company_id::text FROM late ORDER BY late.created_at, late.company_id LIMIT 10)
    FROM counted, common
   WHERE counted.total > p_above
$onauto_summary$;

DO $onauto_summary_grants$
DECLARE
  v_function text := 'dz23_private.fiscal_issuer_late_summary(timestamp with time zone, boolean, integer)';
BEGIN
  EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO dz23_migrator', v_function);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, dz23_app', v_function);
  EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO dz23_scheduler', v_function);
  IF NOT pg_catalog.has_function_privilege('dz23_scheduler', v_function, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_ESPERA_PRIVILEGE:%', v_function;
  END IF;
END
$onauto_summary_grants$;

SET LOCAL search_path TO DEFAULT;
