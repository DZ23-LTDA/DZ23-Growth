-- F4-FIX-O7 (item 1, guarda legal do XML de evento): a linha do tempo do documento fiscal (`fiscal_document_events`)
-- passa a guardar o número do evento NO EMISSOR (`provider_sequence`, o nSeqEvento que veio na prova), gravado na MESMA
-- transação do evento registrado. É com ele que a rotina `arquivo-fiscal-pendente` baixa de novo o XML do evento quando a
-- guarda da primeira leitura falhou (encerramento, inclusão de condutor e de DF-e do MDF-e; comprovante de entrega do
-- CT-e...): a pendência de guarda nasce com o evento, não com uma linha de log. Migração para a frente; roda na transação
-- do motor, como dz23_migrator. Não cria tabela nem função; não muda privilégio nem dado (linhas antigas ficam com nulo).
--
--   1. fiscal_document_events.provider_sequence integer NULL, de 1 a 1000 (nSeqEvento, MOC: até 2 dígitos na NF-e, 3 no
--      CT-e/MDF-e). A coluna herda o privilégio de tabela (o app insere e lê; a tabela continua só-inserção pelo gatilho).
--
-- Errata (F4-FIX-O7, item 5): o cabeçalho da 20261210001300_f4_evento_contabil_fiscal.sql diz "Não cria tabela, coluna nem
-- função", mas ela RECRIA (CREATE OR REPLACE) a função do gatilho dz23_private.accounting_event_check(). Aquele arquivo não é
-- editado: o checksum do motor (schema_migrations) cobre o texto inteiro, comentário incluído, e mudar o comentário faria
-- MIGRATION_CHECKSUM_MISMATCH em todo banco que já a aplicou.
--
-- lock_timeout curto: ALTER TABLE pede trava rápida; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261210001345_f4_fix_guarda_eventos.sql (recusa com número do emissor gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_fix_guarda_eventos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_GUARDA_EVENTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_document_events') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_GUARDA_EVENTOS_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261210000550_f4_documentos_fiscais_v2.sql.';
  END IF;
END
$f4_fix_guarda_eventos_role$;

ALTER TABLE public.fiscal_document_events
  ADD COLUMN provider_sequence integer;

ALTER TABLE public.fiscal_document_events
  ADD CONSTRAINT fiscal_document_events_provider_sequence_check CHECK ((provider_sequence IS NULL) OR (provider_sequence BETWEEN 1 AND 1000));

COMMENT ON COLUMN public.fiscal_document_events.provider_sequence IS
  'F4-FIX-O7: nSeqEvento do evento no emissor (da prova), gravado com o evento registrado; a rotina do arquivo fiscal baixa o XML do evento por ele.';

SET LOCAL search_path TO DEFAULT;
