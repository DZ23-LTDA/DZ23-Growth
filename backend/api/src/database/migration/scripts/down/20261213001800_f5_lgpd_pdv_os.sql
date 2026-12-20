-- Desfaz a 20261213001800_f5_lgpd_pdv_os.sql (FIX-O11D, REQ-F5-121). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação explícita, como dz23_migrator (no psql cada comando na sua linha):
--   BEGIN;  depois  \i down/20261213001800_f5_lgpd_pdv_os.sql  depois  COMMIT;
-- Depois apague a linha 20261213001800_f5_lgpd_pdv_os.sql de schema_migrations e volte o código (privacy/subject-requests).
--
-- Tira as duas funções da LGPD do PDV (e a de conferência), a política pos_sales_privacy_migrator e volta o gatilho de guarda da
-- venda offline ao texto da 20261213001000 (sem a exceção da LGPD). Não recusa por dado: as observações já redigidas continuam
-- válidas (o gatilho antigo só recusa mudanças novas) e nenhum dado é apagado. Tudo num bloco DO (falha = nada muda).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);

DO $f5_lgpd_pos_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_PDV_OS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001800_f5_lgpd_pdv_os.sql  depois  COMMIT;';
  END IF;

  DROP FUNCTION IF EXISTS dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb);
  DROP FUNCTION IF EXISTS dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text);
  DROP FUNCTION IF EXISTS dz23_private.f5_privacy_pos_assert(text, text, uuid, text);
  DROP POLICY IF EXISTS pos_sales_privacy_migrator ON public.pos_sales;

  -- O texto da 20261213001000 (sem a exceção da LGPD), se a venda offline ainda existe.
  IF pg_catalog.to_regprocedure('dz23_private.f5_pos_offline_sales_guard()') IS NOT NULL THEN
    EXECUTE $guard_sql$
CREATE OR REPLACE FUNCTION dz23_private.f5_pos_offline_sales_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR NEW.client_sale_id IS DISTINCT FROM OLD.client_sale_id OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
     OR NEW.register_id IS DISTINCT FROM OLD.register_id OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR NEW.sold_at IS DISTINCT FROM OLD.sold_at OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.reason_message IS DISTINCT FROM OLD.reason_message
     OR NEW.conflicts IS DISTINCT FROM OLD.conflicts OR NEW.late_sync IS DISTINCT FROM OLD.late_sync OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_IMMUTABLE',
      DETAIL = 'O que chegou do aparelho (corpo, datas, estado da chegada, conflitos) não muda; só a resolução da pendência é gravada.';
  END IF;
  IF OLD.resolved_at IS NOT NULL
     OR NOT ((NEW.state = OLD.state AND NEW.resolution IS NOT DISTINCT FROM OLD.resolution AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at)
          OR (OLD.state = 'pendencia_estoque' AND NEW.resolved_at IS NOT NULL
              AND ((NEW.state = 'aceita' AND NEW.resolution = 'baixada') OR (NEW.state = 'pendencia_estoque' AND NEW.resolution = 'estornada')))) THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_SALE_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Só a pendência de estoque é resolvida, uma vez (de %s para %s).', OLD.state, NEW.state);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
$guard_sql$;
    ALTER FUNCTION dz23_private.f5_pos_offline_sales_guard() OWNER TO dz23_migrator;
    REVOKE ALL ON FUNCTION dz23_private.f5_pos_offline_sales_guard() FROM PUBLIC;
  END IF;
END
$f5_lgpd_pos_down$;

SET LOCAL search_path TO DEFAULT;
