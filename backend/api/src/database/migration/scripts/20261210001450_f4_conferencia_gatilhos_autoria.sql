-- FIX-O9 (item 21): ajustes e conferências que as migrações já gravadas não fizeram. Elas NÃO são editadas (o checksum do
-- motor cobre o texto inteiro; mudar faria MIGRATION_CHECKSUM_MISMATCH em todo banco que já as aplicou).
--
--   1. 20261210001400_f4_nfcom.sql: o CHECK de autoria das duas tabelas da NFCom (fiscal_nfcom_product_profiles e
--      fiscal_nfcom_subscribers) exige btrim(created_by) <> '' mas aceitava updated_by só de espaços. O CHECK é refeito com o
--      MESMO critério para as duas colunas (btrim não vazio e até 200 caracteres). Antes de trocar, recusa com mensagem clara
--      se alguma linha já tiver updated_by só de espaços (nada é apagado nem corrigido em silêncio).
--   2. 20261210001410_f4_intencao_remocao_certificado.sql: a conferência final contava 3 gatilhos ativos em
--      fiscal_certificate_removal_intents sem conferir QUAIS. Aqui confere os nomes exatos (carimbo, só-inserção e sem
--      TRUNCATE), cada um ativo e na tabela certa.
--   3. 20261210001401_f4_nfgas.sql: a conferência final exigia de dz23_app 'SELECT,INSERT' numa lista só (verdadeiro com
--      QUALQUER um). A 20261210001420 já refez essa conferência um privilégio por vez; aqui ela é repetida para as duas tabelas
--      do gás (SELECT AND INSERT), para o retrato desta onda ficar completo.
--   Daqui para a frente nenhuma migração usa has_table_privilege(...) com lista separada por vírgula (o vigia estático
--   tests/f4-migracao-privilegio-lista.test.ts falha se usar): um privilégio por chamada.
--
-- Migração para a frente; roda na transação do motor, como dz23_migrator. lock_timeout curto (ALTER TABLE pega trava nas
-- duas tabelas da NFCom por instantes). Não muda dado.
--
-- Reversão manual: scripts/down/20261210001450_f4_conferencia_gatilhos_autoria.sql (volta os dois CHECK ao texto da 001400).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_o9_autoria_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_O9_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_nfcom_product_profiles') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_nfcom_subscribers') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_certificate_removal_intents') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_gas_units') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_gas_readings') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_O9_DEPENDENCY_MISSING'
      USING HINT = 'As migrações até a 20261210001440 precisam estar aplicadas.';
  END IF;
END
$f4_o9_autoria_role$;

-- 1. Autoria da NFCom: o mesmo critério para quem criou e para quem alterou. --------------------------------------------
-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4_o9_autoria_dados$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_nfcom_product_profiles WHERE updated_by IS NOT NULL AND pg_catalog.btrim(updated_by) = '')
       + (SELECT pg_catalog.count(*) FROM public.fiscal_nfcom_subscribers WHERE updated_by IS NOT NULL AND pg_catalog.btrim(updated_by) = '')
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_O9_UPDATED_BY_BLANK:%', v_rows
      USING HINT = 'Há cadastro da NFCom com updated_by só de espaços; corrija pela rota (com a trilha) antes. Nada foi mudado.';
  END IF;
END
$f4_o9_autoria_dados$;

ALTER TABLE public.fiscal_nfcom_product_profiles DROP CONSTRAINT fiscal_nfcom_product_profiles_text_check;
ALTER TABLE public.fiscal_nfcom_product_profiles
  ADD CONSTRAINT fiscal_nfcom_product_profiles_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
    AND ((updated_by IS NULL) OR (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200)));
ALTER TABLE public.fiscal_nfcom_subscribers DROP CONSTRAINT fiscal_nfcom_subscribers_text_check;
ALTER TABLE public.fiscal_nfcom_subscribers
  ADD CONSTRAINT fiscal_nfcom_subscribers_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
    AND ((updated_by IS NULL) OR (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200)));

-- 2 e 3. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f4_o9_autoria_check$
DECLARE
  v_table text;
  v_trigger text;
  v_privilege text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.fiscal_nfcom_product_profiles', 'public.fiscal_nfcom_subscribers'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                    WHERE k.conrelid = v_table::pg_catalog.regclass AND k.contype = 'c' AND k.convalidated
                      AND k.conname = pg_catalog.replace(v_table, 'public.', '') || '_text_check'
                      AND pg_catalog.pg_get_constraintdef(k.oid) LIKE '%btrim(updated_by)%') THEN
      RAISE EXCEPTION 'DZ23_F4_O9_TEXT_CHECK_MISSING:%', v_table;
    END IF;
  END LOOP;

  -- Os três gatilhos da intenção de remoção, pelo nome, ativos e na tabela certa (e só eles).
  FOREACH v_trigger IN ARRAY ARRAY['trg_fiscal_certificate_removal_intents_stamp', 'trg_fiscal_certificate_removal_intents_append_only',
                                   'trg_fiscal_certificate_removal_intents_no_truncate'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = 'public.fiscal_certificate_removal_intents'::pg_catalog.regclass AND t.tgname = v_trigger
                      AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F4_O9_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.fiscal_certificate_removal_intents'::pg_catalog.regclass AND NOT t.tgisinternal) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_O9_TRIGGER_EXTRA:fiscal_certificate_removal_intents';
  END IF;

  -- dz23_app lê e insere nas tabelas do gás: um privilégio por vez (AND).
  FOREACH v_table IN ARRAY ARRAY['public.fiscal_gas_units', 'public.fiscal_gas_readings'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
      IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F4_O9_PRIVILEGE:dz23_app:%:%', v_privilege, v_table;
      END IF;
    END LOOP;
  END LOOP;
END
$f4_o9_autoria_check$;

SET LOCAL search_path TO DEFAULT;
