-- Desfaz a 20261128130000_omnichannel_worker_role.sql (F0-D8, papel do worker do omnichannel).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128130000_omnichannel_worker_role.sql  COMMIT;
-- Depois apague a linha 20261128130000_omnichannel_worker_role.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Tira as três funções da fila (claim/complete/backlog) e a política irrestrita do migrador na fila.
-- O papel dz23_omnichannel_worker NÃO é apagado: papel é do cluster (vale para outros bancos) e fica
-- sem privilégio nenhum quando as funções saem. Antes de rodar, pare o worker dedicado (o API volta a
-- cuidar da fila).
--
-- RECUSA (não muda nada) quando:
--   - há item inbound_received em andamento (status processing), reclamado pelo worker: as funções que o
--     concluem sumiriam e o item ficaria preso;
--   - (F3-FIX8) há item inbound_received pendente (status pending): ninguém mais o reclamaria (órfão).
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "vazio" não mente.
-- O que se perde: nada de dado; só as funções e a política.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d8_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d8_down_role$;

LOCK TABLE public.inbox_channel_outbox IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_channel_outbox NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d8_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox WHERE effect = 'inbound_received' AND status = 'processing') THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:fila do worker em andamento'
      USING HINT = 'Pare o worker dedicado e espere os itens em processing vencerem o lease antes de desfazer.';
  END IF;
  -- F3-FIX8 (D): item recebido ainda na fila (pending) ficaria órfão: as funções que o reclamam e concluem saem.
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox WHERE effect = 'inbound_received' AND status = 'pending') THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:fila do worker com item pendente'
      USING HINT = 'Deixe o worker dedicado drenar os itens inbound_received pendentes (ou conclua-os) antes de desfazer.';
  END IF;
END
$f0d8_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_channel_outbox FORCE ROW LEVEL SECURITY;

DROP FUNCTION public.omnichannel_outbox_backlog();
DROP FUNCTION public.complete_omnichannel_outbox(uuid, uuid, text);
DROP FUNCTION public.claim_omnichannel_outbox(integer, integer);
DROP POLICY inbox_channel_outbox_migrator ON public.inbox_channel_outbox;

SET LOCAL search_path TO DEFAULT;
