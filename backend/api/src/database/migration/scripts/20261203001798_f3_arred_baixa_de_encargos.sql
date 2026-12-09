-- F3-ARRED (PEND-13 decidido em autonomia; Código Civil art. 354; ADR-0001 L-02): o pagamento a menor é imputado
-- primeiro nos juros, depois na multa e só então no principal. Quando o valor pago nem cobre os encargos, a baixa
-- registra SÓ multa e/ou juros, com principal 0 (a parcela segue aberta; o gatilho fin_settlement_apply soma o
-- principal e não muda o pago).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Troca UMA restrição de fin_settlements:
--   fin_settlements_amounts_check: principal_cents passa de BETWEEN 1 AND 2^53−1 para BETWEEN 0 AND 2^53−1, e entra a
--   exigência de algo a baixar (principal + multa + juros >= 1). Multa, juros, desconto e total seguem iguais; a
--   restrição fin_settlements_total_check (total = principal + multa + juros − desconto) não muda.
-- Estorno de baixa só de encargos espelha a original (mesmo principal 0), como já exige fin_settlement_apply.
-- Não cria tabela, função, gatilho nem privilégio; não muda dado (toda linha existente tem principal >= 1 e passa).
-- Juros e multa NÃO são calculados no banco (só conferidos), então não há conta SQL para igualar à do TypeScript.
-- Reversão manual: scripts/down/20261203001798_f3_arred_baixa_de_encargos.sql (recusa se houver baixa com principal 0).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3arred_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ARRED_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_settlements') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_ARRED_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203000300_f3_titulos_e_razao.sql precisa estar aplicada.';
  END IF;
END
$f3arred_role$;

ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_amounts_check;
ALTER TABLE public.fin_settlements ADD CONSTRAINT fin_settlements_amounts_check CHECK (
  principal_cents BETWEEN 0 AND 9007199254740991 AND fine_cents BETWEEN 0 AND 9007199254740991
  AND interest_cents BETWEEN 0 AND 9007199254740991 AND discount_cents BETWEEN 0 AND 9007199254740991
  AND total_cents BETWEEN 0 AND 9007199254740991
  AND principal_cents + fine_cents + interest_cents >= 1
);

-- Falha fechada: a restrição nova existe, validada, com o piso 0 do principal e a exigência de algo a baixar.
DO $f3arred_check$
DECLARE
  v_def text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.fin_settlements'::pg_catalog.regclass AND c.conname = 'fin_settlements_amounts_check' AND c.contype = 'c' AND c.convalidated;
  IF v_def IS NULL OR pg_catalog.strpos(v_def, '(principal_cents >= 0)') = 0
     OR pg_catalog.strpos(v_def, '(((principal_cents + fine_cents) + interest_cents) >= 1)') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_ARRED_UP_CONSTRAINT:%', COALESCE(v_def, 'ausente');
  END IF;
END
$f3arred_check$;

SET LOCAL search_path TO DEFAULT;
