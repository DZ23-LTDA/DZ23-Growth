-- SEG-13: quando o dia de um aparelho sem internet foge do costume (muitas vendas ou soma alta), todas as vendas dele no dia ficam a conferir,
-- inclusive as que já tinham entrado. Migração para a frente; roda na transação do motor, como dz23_migrator. Nenhuma linha muda aqui.
--
-- A guarda de public.pos_offline_sales passa a aceitar mais uma mudança: venda que entrou sem precisar de aprovação (approval_state nula) vira
-- 'pendente', com diferença zero. O resto é igual à 20261229000240. Decidir continua uma vez só e por outra pessoa.
-- Reversão manual: scripts/down/20261229000930_seg_dia_do_aparelho_a_conferir.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_dia_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_DIA_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_dia_role$;

CREATE OR REPLACE FUNCTION dz23_private.f5_pos_offline_sales_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $segalc_guard$
DECLARE
  resolution_changed boolean := NEW.state IS DISTINCT FROM OLD.state OR NEW.resolution IS DISTINCT FROM OLD.resolution
    OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by;
  approval_changed boolean := NEW.approval_state IS DISTINCT FROM OLD.approval_state OR NEW.approval_decided_at IS DISTINCT FROM OLD.approval_decided_at
    OR NEW.approval_decided_by IS DISTINCT FROM OLD.approval_decided_by OR NEW.approval_note IS DISTINCT FROM OLD.approval_note;
BEGIN
  -- FIX-O11D: só a anonimização do titular (função SECURITY DEFINER do migrador, chave local ligada) troca a observação livre do
  -- corpo guardado e o texto do motivo da decisão; nenhuma outra coluna nem outra chave do corpo muda.
  IF CURRENT_USER = 'dz23_migrator'
     AND COALESCE(pg_catalog.current_setting('dz23.f5_lgpd_pos', true), '') = 'on'
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['payload', 'approval_note', 'updated_at', 'updated_by']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['payload', 'approval_note', 'updated_at', 'updated_by'])
     AND (NEW.approval_note IS NULL) = (OLD.approval_note IS NULL)
     AND (NEW.payload - 'observations') IS NOT DISTINCT FROM (OLD.payload - 'observations')
     AND (NEW.payload IS NOT DISTINCT FROM OLD.payload OR pg_catalog.jsonb_typeof(NEW.payload -> 'observations') = ANY (ARRAY['string', 'null'])) THEN
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR NEW.client_sale_id IS DISTINCT FROM OLD.client_sale_id OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
     OR NEW.register_id IS DISTINCT FROM OLD.register_id OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR NEW.sold_at IS DISTINCT FROM OLD.sold_at OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.reason_message IS DISTINCT FROM OLD.reason_message
     OR NEW.conflicts IS DISTINCT FROM OLD.conflicts OR NEW.late_sync IS DISTINCT FROM OLD.late_sync OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.approval_diff_cents IS DISTINCT FROM OLD.approval_diff_cents THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_IMMUTABLE',
      DETAIL = 'O que chegou do aparelho (corpo, datas, estado da chegada, conflitos) não muda; só a resolução da pendência é gravada.';
  END IF;
  -- A aprovação da alçada é decidida uma vez, por quem não enviou a venda nem abriu o turno dela, e não depende da pendência de estoque.
  IF approval_changed THEN
    IF OLD.approval_state IS NULL AND NEW.approval_state = 'pendente' AND OLD.sale_id IS NOT NULL AND NOT resolution_changed
       AND NEW.approval_decided_at IS NULL AND NEW.approval_decided_by IS NULL AND NEW.approval_note IS NULL THEN
      -- A venda que já tinha entrado passa a esperar a conferência, com as outras do mesmo aparelho no dia que fugiu do costume.
      NEW.approval_diff_cents := 0;
      NEW.updated_at := pg_catalog.now();
      RETURN NEW;
    END IF;
    IF OLD.approval_state IS DISTINCT FROM 'pendente' OR NEW.approval_state IS NULL OR NEW.approval_state NOT IN ('aprovada', 'contestada') THEN
      RAISE EXCEPTION 'POS_OFFLINE_APPROVAL_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_APPROVAL_TRANSITION_INVALID',
        DETAIL = 'A aprovação pendente é decidida uma vez (aprovada ou contestada).';
    END IF;
    IF NEW.approval_decided_by = OLD.created_by
       OR EXISTS (SELECT 1 FROM public.pos_cash_registers AS r
                   WHERE r.id = OLD.register_id AND r.tenant_id = OLD.tenant_id AND r.company_id = OLD.company_id AND r.created_by = NEW.approval_decided_by) THEN
      RAISE EXCEPTION 'POS_OFFLINE_APPROVAL_OTHER_PERSON' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_APPROVAL_OTHER_PERSON',
        DETAIL = 'Quem vendeu ou enviou a venda não decide a aprovação dela.';
    END IF;
  END IF;
  IF (resolution_changed OR NOT approval_changed) AND (OLD.resolved_at IS NOT NULL
     OR NOT ((NEW.state = OLD.state AND NEW.resolution IS NOT DISTINCT FROM OLD.resolution AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at)
          OR (OLD.state = 'pendencia_estoque' AND NEW.resolved_at IS NOT NULL
              AND ((NEW.state = 'aceita' AND NEW.resolution = 'baixada') OR (NEW.state = 'pendencia_estoque' AND NEW.resolution = 'estornada'))))) THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_SALE_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Só a pendência de estoque é resolvida, uma vez (de %s para %s).', OLD.state, NEW.state);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$segalc_guard$;

SET LOCAL search_path TO DEFAULT;
