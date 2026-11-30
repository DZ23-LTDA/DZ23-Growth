-- F0-E1 (DEC-54: app de celular fora da v1). Migração para a frente sobre a 20261128270000; roda
-- na transação do motor. Não apaga dado em silêncio.
--
-- 1. public.apple_auth_identities: identidade do login Apple do app. As rotas /api/mobile/auth/*
--    saíram na B8 e o esquema Drizzle (api/src/auth/apple) saiu na E1; nada lê nem grava a tabela.
-- 2. public.mobile_push_tokens: token de push do app. A rota /api/mobile/push-tokens/current saiu
--    na E1. O push do navegador (public.push_subscriptions, /api/push/*) continua.
--
-- Se alguma das duas tabelas ainda tiver linha, a migração falha (nada some sem alguém decidir):
-- exporte/arquive antes. Sem cascata: se outro objeto depender delas, o DROP falha e mostra qual.
--
-- lock_timeout curto: DROP TABLE pega trava exclusiva; se houver fila de bloqueio, falha rápido
-- em vez de parar a API.
--
-- F0-E1b (auditoria Codex da E1, ALTO): as duas tabelas têm FORCE ROW LEVEL SECURITY e o
-- dz23_migrator não tem bypass de RLS nem política que lhe mostre as linhas; um EXISTS direto dava falso
-- com linha presente e o DROP apagava em silêncio. Antes da checagem: trava exclusiva (ninguém
-- grava entre a checagem e o DROP), NO FORCE (o dono deixa de passar pelo RLS; só o dono consegue,
-- então outro papel falha aqui) e row_security off (se ainda houver RLS no caminho, a consulta dá
-- ERRO em vez de esconder linha). Tudo na transação do motor: se falhar, nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $e1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_E1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$e1_role$;

LOCK TABLE public.apple_auth_identities, public.mobile_push_tokens IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.apple_auth_identities NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.mobile_push_tokens NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $e1_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.apple_auth_identities) THEN
    RAISE EXCEPTION 'DZ23_E1_APPLE_IDENTITIES_EXIST'
      USING HINT = 'Há identidades Apple gravadas; exporte/arquive antes de migrar (DEC-54).';
  END IF;
  IF EXISTS (SELECT 1 FROM public.mobile_push_tokens) THEN
    RAISE EXCEPTION 'DZ23_E1_MOBILE_PUSH_TOKENS_EXIST'
      USING HINT = 'Há tokens de push do app gravados; exporte/arquive antes de migrar (DEC-54).';
  END IF;
END
$e1_empty$;

SET LOCAL row_security TO DEFAULT;

DROP TABLE public.apple_auth_identities;
DROP TABLE public.mobile_push_tokens;

DO $e1_check$
BEGIN
  IF pg_catalog.to_regclass('public.apple_auth_identities') IS NOT NULL
     OR pg_catalog.to_regclass('public.mobile_push_tokens') IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_E1_MOBILE_TABLES_STILL_PRESENT';
  END IF;
  IF pg_catalog.to_regclass('public.push_subscriptions') IS NULL THEN
    RAISE EXCEPTION 'DZ23_E1_PUSH_SUBSCRIPTIONS_MISSING';
  END IF;
END
$e1_check$;

SET LOCAL search_path TO DEFAULT;
