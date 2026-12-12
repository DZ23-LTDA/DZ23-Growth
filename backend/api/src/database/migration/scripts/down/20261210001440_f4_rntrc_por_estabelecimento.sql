-- Desfaz a 20261210001440_f4_rntrc_por_estabelecimento.sql (FIX-O9, item 10). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001440_f4_rntrc_por_estabelecimento.sql  COMMIT;
-- Depois apague a linha 20261210001440_f4_rntrc_por_estabelecimento.sql de schema_migrations e volte o código
-- (fiscal/transport/carrier-settings.ts, a rota de fiscal-carrier.ts e o `carrier` do roteador).
--
-- RECUSA (DZ23_F4_RNTRC_DOWN_HAS_ROWS) enquanto houver RNTRC gravado em algum estabelecimento: o down apagaria o cadastro e
-- a Focus voltaria a ler só o da conexão. Limpe os RNTRC pela rota (com a trilha) antes, se a reversão for mesmo necessária.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_rntrc_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_rntrc_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4_rntrc_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.transport_carrier_settings WHERE rntrc IS NOT NULL;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_RNTRC_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há RNTRC gravado em estabelecimento; o down apagaria o cadastro. Nada foi desfeito.';
  END IF;
END
$f4_rntrc_down_data$;

REVOKE UPDATE (rntrc) ON TABLE public.transport_carrier_settings FROM dz23_app;
ALTER TABLE public.transport_carrier_settings DROP CONSTRAINT transport_carrier_settings_rntrc_check;
ALTER TABLE public.transport_carrier_settings DROP COLUMN rntrc;

COMMENT ON TABLE public.transport_carrier_settings IS
  'F4-M1 (ONB-073): se o RNTRC (e o TAF/registro do CT-e OS de passageiros) está cadastrado no cofre do emissor. Só sim/não; o número nunca fica no DZ23.';
COMMENT ON COLUMN public.transport_carrier_settings.rntrc_configured IS NULL;

SET LOCAL search_path TO DEFAULT;
