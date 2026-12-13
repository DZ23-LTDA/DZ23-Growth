-- F4-FIX-DS-B (B-03, REQ-F4-016): e-mail em dobro. O NOT EXISTS da rotina `envio-fiscal` e o índice único
-- `fiscal_deliveries_automatic_key` (20261210001100) só olhavam `trigger = 'automatico'`: um envio MANUAL que já tinha saído
-- (enviado ou incerto) não impedia o automático, e a mesma nota ia duas vezes ao mesmo destinatário.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 função e 1 gatilho); não altera
-- tabela, índice nem dado existente.
--
--   dz23_private.f4_fiscal_delivery_sent_once() (BEFORE INSERT em public.fiscal_deliveries, SECURITY INVOKER: lê os envios
--   pela RLS de quem grava): sob trava por (empresa, nota, destinatário), recusa a linha AUTOMÁTICA quando já existe envio
--   desta nota a este destinatário que SAIU (`outcome` enviado ou incerto), seja manual ou automático
--   (FISCAL_DELIVERY_ALREADY_SENT, 23505). Envio manual que sai também passa pela trava, para o automático e o manual não
--   conferirem juntos. O índice único continua (uma linha automática por nota e destinatário): um índice parcial não
--   enxerga linhas de outro `trigger`, por isso a regra entre linhas fica no gatilho.
--
-- Reversão manual: scripts/down/20261210001221_f4_fix_envio.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixe_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_ENVIO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_deliveries') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_ENVIO_DEPENDENCY_MISSING:%', 'public.fiscal_deliveries (20261210001100)';
  END IF;
END
$f4fixe_role$;

CREATE FUNCTION dz23_private.f4_fiscal_delivery_sent_once() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $sent_once$
BEGIN
  IF NEW.trigger = 'automatico' OR NEW.outcome = ANY (ARRAY['enviado', 'incerto']) THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      pg_catalog.concat_ws('|', 'f4_fiscal_delivery_sent', NEW.tenant_id::text, NEW.company_id::text, NEW.document_id::text, NEW.recipient_kind), 0));
  END IF;
  IF NEW.trigger = 'automatico' AND EXISTS (
    SELECT 1 FROM public.fiscal_deliveries AS x
     WHERE x.tenant_id = NEW.tenant_id AND x.company_id = NEW.company_id AND x.document_id = NEW.document_id
       AND x.recipient_kind = NEW.recipient_kind AND x.outcome = ANY (ARRAY['enviado', 'incerto'])) THEN
    RAISE EXCEPTION 'FISCAL_DELIVERY_ALREADY_SENT' USING ERRCODE = '23505', HINT = 'DZ23_FISCAL_DELIVERY_ALREADY_SENT',
      DETAIL = 'Esta nota já saiu para este destinatário (envio manual ou automático); o envio automático não repete.';
  END IF;
  RETURN NEW;
END;
$sent_once$;
ALTER FUNCTION dz23_private.f4_fiscal_delivery_sent_once() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_delivery_sent_once() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_deliveries_sent_once BEFORE INSERT ON public.fiscal_deliveries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_delivery_sent_once();

-- Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4fixe_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_function pg_catalog.regprocedure := 'dz23_private.f4_fiscal_delivery_sent_once()'::pg_catalog.regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.fiscal_deliveries'::pg_catalog.regclass AND t.tgname = 'trg_fiscal_deliveries_sent_once'
                    AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_ENVIO_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
                  WHERE c.relname = 'fiscal_deliveries_automatic_key' AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_ENVIO_INDEX_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                 WHERE p.oid = v_function
                   AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_ENVIO_FUNCTION_UNSAFE:%', v_function;
  END IF;
END
$f4fixe_check$;

SET LOCAL search_path TO DEFAULT;
