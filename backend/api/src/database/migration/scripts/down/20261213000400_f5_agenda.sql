-- Reversão manual de 20261213000400_f5_agenda.sql (F5-E2). Roda como dz23_migrator, numa transação.
-- Recusa se houver dado que só existe aqui: agendamento criado pelo caminho novo (sem origem no sistema anterior), agendamento
-- convertido que já foi remarcado ou mudou de estado (versão > 1), expediente ou folga cadastrados, chave de repetição
-- gravada (FIX-F5-O2). Os agendamentos
-- convertidos e intactos são reprodutíveis a partir do registro antigo (que continua onde estava) e saem junto com a tabela.
-- Sem nada disso, apaga as 4 tabelas (políticas, gatilhos, exclusões e índices vão junto) e as 3 funções.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5e2_down$
DECLARE
  v_rows bigint;
BEGIN
  -- Junção F5 onda 2 (mesma regra do FIX-F5-O1 nos downs das ondas 0 e 1): fora de transação explícita uma falha no meio
  -- deixaria o banco pela metade; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000400_f5_agenda.sql  depois  COMMIT;';
  END IF;
  -- Correção O8 (P-E6-b): o vínculo com a oportunidade do funil também é dado que só existe aqui.
  SELECT (SELECT pg_catalog.count(*) FROM public.appointments AS a WHERE a.legacy_record_id IS NULL OR a.version > 1 OR a.crm_opportunity_id IS NOT NULL)
         + (SELECT pg_catalog.count(*) FROM public.professional_working_hours)
         + (SELECT pg_catalog.count(*) FROM public.professional_time_off)
         -- FIX-F5-O2: chave de repetição também é dado que só existe aqui (inclusive a de agendamento convertido e intacto).
         + (SELECT pg_catalog.count(*) FROM public.appointment_requests)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_AGENDA_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há agendamentos do caminho novo (ou alterados depois da conversão), expediente ou folga gravados; a reversão não apaga dado que só existe aqui.';
  END IF;

DROP TABLE public.appointment_requests;
DROP TABLE public.professional_time_off;
DROP TABLE public.professional_working_hours;
DROP TABLE public.appointments;

DROP FUNCTION dz23_private.f5_appointments_backfill_legacy();
DROP FUNCTION dz23_private.f5_appointment_reject_mutation();
DROP FUNCTION dz23_private.f5_appointment_guard();
END
$f5e2_down$;

SET LOCAL search_path TO DEFAULT;
