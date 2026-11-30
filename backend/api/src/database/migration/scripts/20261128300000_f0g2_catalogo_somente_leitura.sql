-- F0-G2 (auditoria DeepSeek flash da F0-G, item b). Migração para a frente sobre a 20261128290000;
-- roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- A conferência final da 20261128290000 olhava só INSERT, UPDATE, DELETE e TRUNCATE do dz23_app em
-- public.plans e public.plan_features. REFERENCES e TRIGGER ficavam sem prova. A 290000 já foi
-- aplicada (checksum fixo), então o reforço vem aqui:
--   1. REVOKE de novo (idempotente) dos seis privilégios de escrita, do dz23_app e de PUBLIC
--      (um GRANT a PUBLIC também valeria para o dz23_app);
--   2. a leitura continua (GRANT SELECT, idempotente);
--   3. conferência pelo privilégio EFETIVO (has_table_privilege), que também pega o que vier
--      herdado de outro papel. Se algum privilégio sobrar por herança, a migração falha e desfaz
--      tudo (quem concedeu ao papel herdado precisa ser corrigido à mão, com revisão).
--
-- lock_timeout curto: REVOKE pega trava; com fila de bloqueio, falha rápido em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0g2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0G2_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.plans') IS NULL OR pg_catalog.to_regclass('public.plan_features') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F0G2_PLAN_CATALOG_MISSING';
  END IF;
END
$f0g2_role$;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plans FROM dz23_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plan_features FROM dz23_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plans FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plan_features FROM PUBLIC;
GRANT SELECT ON TABLE public.plans TO dz23_app;
GRANT SELECT ON TABLE public.plan_features TO dz23_app;

-- Conferência final pelo privilégio efetivo: falha (e desfaz tudo) se sobrar qualquer escrita.
DO $f0g2_check$
DECLARE
  catalog_table text;
BEGIN
  FOREACH catalog_table IN ARRAY ARRAY['public.plans', 'public.plan_features'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', catalog_table, 'INSERT')
       OR pg_catalog.has_table_privilege('dz23_app', catalog_table, 'UPDATE')
       OR pg_catalog.has_table_privilege('dz23_app', catalog_table, 'DELETE')
       OR pg_catalog.has_table_privilege('dz23_app', catalog_table, 'TRUNCATE')
       OR pg_catalog.has_table_privilege('dz23_app', catalog_table, 'REFERENCES')
       OR pg_catalog.has_table_privilege('dz23_app', catalog_table, 'TRIGGER') THEN
      RAISE EXCEPTION 'DZ23_F0G2_PLAN_CATALOG_STILL_WRITABLE:%', catalog_table;
    END IF;
    IF NOT pg_catalog.has_table_privilege('dz23_app', catalog_table, 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F0G2_PLAN_CATALOG_NOT_READABLE';
    END IF;
  END LOOP;
END
$f0g2_check$;

SET LOCAL search_path TO DEFAULT;
