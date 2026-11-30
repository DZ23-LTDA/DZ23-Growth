-- F0-B7 (limpeza final da Fase 0). Migração para a frente sobre a 20261128250000; roda na
-- transação do motor. Não reescreve tabela nem mexe em dado.
--
-- 1. channel_routing: o app mobile saiu do produto, e com ele o canal 'mobile_app' da Sofia (a
--    rota POST /api/sofia/app/message foi removida). O CHECK de provedor deixa de aceitar
--    'mobile_app'. Se ainda houver rota com esse provedor, a migração falha (nada é apagado
--    em silêncio): arquive a rota antes.
-- 2. dz23_api.cleanup_operational_test_fixture: sem EXECUTE para dz23_app, como o irmão
--    public.cleanup_operational_test_user (C4b item 14). O comando test-user:cleanup roda com o
--    migrador (DATABASE_MIGRATION_URL).
--
-- lock_timeout curto: o ALTER TABLE pega trava exclusiva em channel_routing (tabela pequena);
-- se houver fila de bloqueio, falha rápido em vez de parar a API.
--
-- F0-E1b (auditoria Codex da E1): channel_routing tem FORCE ROW LEVEL SECURITY e o dz23_migrator
-- não tem bypass de RLS. Hoje a política channel_routing_migrator (USING true) mostra as linhas, mas a
-- trava não pode depender dela: trava exclusiva, NO FORCE (só o dono consegue) e row_security off
-- (com RLS ainda no caminho, a consulta dá ERRO em vez de esconder linha) antes da checagem; o
-- FORCE volta logo após o CHECK novo e é conferido no fim. Tudo na transação do motor.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $b7_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_B7_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$b7_role$;

LOCK TABLE public.channel_routing IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.channel_routing NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $b7_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.channel_routing WHERE provider = 'mobile_app') THEN
    RAISE EXCEPTION 'DZ23_B7_MOBILE_APP_ROUTES_EXIST'
      USING HINT = 'Arquive as rotas de channel_routing com provider mobile_app antes de migrar.';
  END IF;
END
$b7_empty$;

SET LOCAL row_security TO DEFAULT;

-- 1. Canal mobile_app fora do CHECK de provedor.
ALTER TABLE public.channel_routing DROP CONSTRAINT chk_channel_routing_provider;
ALTER TABLE public.channel_routing
  ADD CONSTRAINT chk_channel_routing_provider CHECK ((provider = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text, 'public_api'::text])));
ALTER TABLE public.channel_routing FORCE ROW LEVEL SECURITY;

-- 2. Limpeza de fixture de teste só pelo migrador.
REVOKE ALL ON FUNCTION dz23_api.cleanup_operational_test_fixture(p_user_id text) FROM dz23_app;

DO $b7_check$
BEGIN
  IF pg_catalog.has_function_privilege('dz23_app', 'dz23_api.cleanup_operational_test_fixture(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_B7_CLEANUP_FIXTURE_EXECUTABLE_BY_APP';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.channel_routing'::pg_catalog.regclass
      AND conname = 'chk_channel_routing_provider'
      AND pg_catalog.pg_get_constraintdef(oid) NOT LIKE '%mobile_app%'
  ) THEN
    RAISE EXCEPTION 'DZ23_B7_CHANNEL_PROVIDER_CHECK_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid = 'public.channel_routing'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_B7_CHANNEL_ROUTING_FORCE_RLS_MISSING';
  END IF;
END
$b7_check$;

SET LOCAL search_path TO DEFAULT;
