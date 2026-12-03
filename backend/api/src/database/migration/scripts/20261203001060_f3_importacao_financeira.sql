-- F3-C7: importar contas a pagar e a receber e saldos de outro ERP (planilha). Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Só troca UMA regra de verificação: o lote da importação
-- (data_import_batches, F2-E1, migração 20261202001400) passa a aceitar os destinos novos
-- 'finance-titles' (títulos do financeiro, B2/B3) e 'bank-opening-balances' (saldo inicial das contas,
-- B1). Nenhuma tabela, coluna, privilégio nem função nova: os títulos importados vão para fin_documents
-- (origem 'importacao', já prevista na 000300), a baixa do que já foi pago para fin_settlements (origem
-- 'migracao', também prevista) e o saldo inicial para fin_bank_accounts — tudo pelo serviço do razão,
-- como dz23_app, com RLS e a trilha na mesma transação.
--
-- A regra nova é criada NOT VALID e validada em seguida (VALIDATE pega SHARE UPDATE EXCLUSIVE: não
-- bloqueia leitura nem gravação do app); a lista nova contém a antiga, então nenhuma linha existente
-- falha. Bloco final (falha fechada): a regra nova está lá, validada e com os seis destinos; RLS forçado
-- e políticas do lote intactos; nada de UPDATE do app na coluna target; e o dono (proowner) de TODA
-- função SECURITY DEFINER dos esquemas da aplicação continua dz23_migrator (padrão FIX19).
--
-- lock_timeout curto: DROP/ADD CONSTRAINT pedem ACCESS EXCLUSIVE por um instante; com fila de bloqueio,
-- falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203001060_f3_importacao_financeira.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c7_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.data_import_batches') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_DEPENDENCY_MISSING:%', 'importações (data_import_batches)'
      USING HINT = 'A migração 20261202001400_f2_importacoes precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_documents') IS NULL OR pg_catalog.to_regclass('public.fin_settlements') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_DEPENDENCY_MISSING:%', 'títulos e razão (fin_documents, fin_settlements)'
      USING HINT = 'A migração 20261203000300_f3_titulos_e_razao precisa estar aplicada.';
  END IF;
END
$f3c7_role$;

ALTER TABLE public.data_import_batches DROP CONSTRAINT data_import_batches_target_check;
ALTER TABLE public.data_import_batches ADD CONSTRAINT data_import_batches_target_check
  CHECK (target IN ('clientes', 'fornecedores', 'produtos', 'servicos', 'finance-titles', 'bank-opening-balances')) NOT VALID;
ALTER TABLE public.data_import_batches VALIDATE CONSTRAINT data_import_batches_target_check;

DO $f3c7_check$
DECLARE
  v_migrator oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator');
  v_definition text;
  v_valid boolean;
  v_name text;
  v_role text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid), c.convalidated
    INTO v_definition, v_valid
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.data_import_batches'::pg_catalog.regclass AND c.conname = 'data_import_batches_target_check' AND c.contype = 'c';
  IF v_definition IS NULL OR NOT v_valid
     OR pg_catalog.strpos(v_definition, '''finance-titles''') = 0 OR pg_catalog.strpos(v_definition, '''bank-opening-balances''') = 0
     OR pg_catalog.strpos(v_definition, '''clientes''') = 0 OR pg_catalog.strpos(v_definition, '''servicos''') = 0 THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_TARGET_CHECK:%', COALESCE(v_definition, 'ausente');
  END IF;

  -- O lote continua com RLS forçado e as políticas da F2.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.data_import_batches'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_RLS_MISSING:data_import_batches';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'data_import_batches') < 4 THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_POLICY_MISSING:data_import_batches';
  END IF;

  -- O destino de um lote nunca muda (o app só insere o target).
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_column_privilege(v_role, 'public.data_import_batches', 'target', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_PRIVILEGE:%:data_import_batches.target', v_role;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3c7_check$;

SET LOCAL search_path TO DEFAULT;
