-- F7-B2 (R-F7-22; REQ-F7-005): tempo de primeira resposta por fila e hora de chegada da mensagem. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Só acrescenta duas colunas; não muda linha nenhuma.
--
-- inbox_queues.first_response_minutes: minutos de ATENDIMENTO até a primeira resposta. NULL (padrão) = a fila não tem prazo: a
--   conversa nasce sem prazo e a tela não mostra atraso.
-- inbox_messages.received_at: hora em que a linha entrou no DZ23, pelo relógio do banco. created_at guarda a hora do provedor, que
--   pode vir atrasada; a lista por cursor precisa saber o que já tinha chegado na primeira página. As linhas antigas ficam com a hora
--   desta migração (já tinham chegado), sem reescrever a tabela.
-- Bloco final (falha fechada): colunas, padrão e regra.
--
-- Reversão manual: scripts/down/20270101000700_f7_conversa_negocio.sql.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7b2_role$
DECLARE
  v_table text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['inbox_queues', 'inbox_messages', 'inbox_conversation_links'] LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_DEPENDENCY_MISSING:%', v_table;
    END IF;
  END LOOP;
END
$f7b2_role$;

ALTER TABLE public.inbox_queues ADD COLUMN first_response_minutes integer;
ALTER TABLE public.inbox_queues ADD CONSTRAINT inbox_queues_first_response_minutes_check
  CHECK (first_response_minutes IS NULL OR first_response_minutes BETWEEN 1 AND 10080);

-- now() vale para a transação inteira: o Postgres guarda o valor uma vez, sem reescrever. Depois o padrão passa a ser a hora de cada linha.
ALTER TABLE public.inbox_messages ADD COLUMN received_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL;
ALTER TABLE public.inbox_messages ALTER COLUMN received_at SET DEFAULT pg_catalog.clock_timestamp();

DO $f7b2_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
       WHERE a.attrelid = 'public.inbox_queues'::pg_catalog.regclass AND a.attname = 'first_response_minutes'
         AND a.atttypid = 'pg_catalog.int4'::pg_catalog.regtype AND NOT a.attnotnull AND NOT a.atthasdef) THEN
    RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_COLUMN_UNSAFE:%', 'inbox_queues.first_response_minutes';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
       WHERE c.conrelid = 'public.inbox_queues'::pg_catalog.regclass AND c.conname = 'inbox_queues_first_response_minutes_check'
         AND c.contype = 'c' AND c.convalidated) THEN
    RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_CHECK_MISSING:%', 'inbox_queues_first_response_minutes_check';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
       JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = 'public.inbox_messages'::pg_catalog.regclass AND a.attname = 'received_at' AND a.attnotnull
         AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = 'clock_timestamp()') THEN
    RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_COLUMN_UNSAFE:%', 'inbox_messages.received_at';
  END IF;
END
$f7b2_check$;

SET LOCAL search_path TO DEFAULT;
