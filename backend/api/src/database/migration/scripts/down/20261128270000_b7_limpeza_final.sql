-- Desfaz a 20261128270000_b7_limpeza_final.sql (F0-B7, limpeza final da F0).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128270000_b7_limpeza_final.sql  COMMIT;
-- Depois apague a linha 20261128270000_b7_limpeza_final.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- O CHECK de channel_routing.provider volta a aceitar 'mobile_app' (só alarga: nenhuma linha fica
-- inválida) e dz23_api.cleanup_operational_test_fixture volta a ser executável por dz23_app.
--
-- REABRE BRECHA (a limpeza de fixture executável pela aplicação): só roda com a chave
-- dz23.allow_weaker_security_down = 'on' na transação.
--
-- RECUSA (não muda nada) quando:
--   - falta a chave dz23.allow_weaker_security_down = 'on' (sempre, antes de mudar qualquer coisa).
-- O que se perde: nada de dado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0b7_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0b7_down_role$;

-- Reabre uma brecha que a up fechou: só com a chave explícita na transação (banco descartável, ou
-- reversão decidida com revisão). Sem a chave, recusa antes de mudar qualquer coisa.
DO $f0b7_down_weaker$
BEGIN
  IF pg_catalog.current_setting('dz23.allow_weaker_security_down', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_WEAKENS_SECURITY:B7'
      USING HINT = 'Este down volta uma proteção mais fraca. Se for mesmo o caso, rode na mesma transação: SELECT pg_catalog.set_config(''dz23.allow_weaker_security_down'', ''on'', true);';
  END IF;
END
$f0b7_down_weaker$;

ALTER TABLE public.channel_routing DROP CONSTRAINT chk_channel_routing_provider;
ALTER TABLE public.channel_routing ADD CONSTRAINT chk_channel_routing_provider CHECK ((provider = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text, 'mobile_app'::text, 'public_api'::text])));
GRANT ALL ON FUNCTION dz23_api.cleanup_operational_test_fixture(p_user_id text) TO dz23_app;

SET LOCAL search_path TO DEFAULT;
