-- FIX-O9 (item 10): RNTRC do transportador POR ESTABELECIMENTO. Até aqui o número só existia no cofre cifrado da conexão
-- da Focus (um por empresa) e, no open_notas_br, no cofre do emissor (ONB-073; o DZ23 guardava só "configurado sim/não").
-- O RNTRC é o registro público do transportador na ANTT (8 dígitos, tipo TRNTRC dos leiautes do CT-e e do MDF-e: o mesmo
-- formato que a frota já confere em transport_vehicles.owner_rntrc), não segredo: fica no cadastro do estabelecimento.
--
-- 1. public.transport_carrier_settings ganha a coluna rntrc (NULL = não cadastrado) com CHECK do formato TRNTRC.
-- 2. dz23_app ganha UPDATE só nessa coluna (gravar pela rota PUT /api/fiscal/v2/carrier-settings/:establishmentId, com a
--    trilha de auditoria fiscal_setup.carrier.rntrc). Os demais privilégios da tabela não mudam.
-- 3. Comentários: a tabela deixa de dizer "o número nunca fica no DZ23"; rntrc_configured continua dizendo se o EMISSOR tem o
--    número no cofre dele. A emissão pela Focus lê o RNTRC do cadastro do estabelecimento; sem ele, o da conexão (compatível).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente (coluna nova,
-- nula). lock_timeout curto (ALTER TABLE pega trava na tabela por instantes).
--
-- Reversão manual: scripts/down/20261210001440_f4_rntrc_por_estabelecimento.sql (recusa com RNTRC gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_rntrc_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.transport_carrier_settings') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_DEPENDENCY_MISSING:%', 'public.transport_carrier_settings'
      USING HINT = 'As migrações até a 20261210001430 precisam estar aplicadas.';
  END IF;
END
$f4_rntrc_role$;

-- 1. Coluna e formato -------------------------------------------------------------------------------------------------
ALTER TABLE public.transport_carrier_settings ADD COLUMN rntrc text;
ALTER TABLE public.transport_carrier_settings
  ADD CONSTRAINT transport_carrier_settings_rntrc_check CHECK ((rntrc IS NULL) OR (rntrc ~ '^[0-9]{8}$'::text));

COMMENT ON TABLE public.transport_carrier_settings IS
  'F4-M1 + FIX-O9: por estabelecimento, o RNTRC do transportador (registro público da ANTT, 8 dígitos) e se o emissor tem o RNTRC e o TAF/registro do CT-e OS de passageiros no cofre dele (ONB-073).';
COMMENT ON COLUMN public.transport_carrier_settings.rntrc IS
  'FIX-O9 (item 10): RNTRC do transportador no cadastro do estabelecimento (TRNTRC, 8 dígitos); NULL = não cadastrado. A Focus lê daqui (sem ele, da conexão).';
COMMENT ON COLUMN public.transport_carrier_settings.rntrc_configured IS
  'F4-M1 (ONB-073): o emissor declarou ter o RNTRC no cofre dele.';

-- 2. Privilégio ----------------------------------------------------------------------------------------------------------
GRANT UPDATE (rntrc) ON TABLE public.transport_carrier_settings TO dz23_app;

-- 3. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------
DO $f4_rntrc_check$
DECLARE
  v_table constant text := 'public.transport_carrier_settings';
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = v_table::pg_catalog.regclass AND a.attname = 'rntrc' AND NOT a.attisdropped
                    AND a.atttypid = 'pg_catalog.text'::pg_catalog.regtype AND NOT a.attnotnull) THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_COLUMN_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                  WHERE k.conrelid = v_table::pg_catalog.regclass AND k.conname = 'transport_carrier_settings_rntrc_check' AND k.contype = 'c' AND k.convalidated) THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_CHECK_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_RLS_MISSING';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'rntrc', 'SELECT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'rntrc', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'rntrc', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_PRIVILEGE:dz23_app';
  END IF;
  -- dz23_app continua sem apagar a linha nem mudar a chave.
  IF pg_catalog.has_table_privilege('dz23_app', v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'establishment_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'tenant_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'company_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_PRIVILEGE:dz23_app:forbidden';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_column_privilege(v_role, v_table, 'rntrc', 'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F4_RNTRC_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
END
$f4_rntrc_check$;

SET LOCAL search_path TO DEFAULT;
