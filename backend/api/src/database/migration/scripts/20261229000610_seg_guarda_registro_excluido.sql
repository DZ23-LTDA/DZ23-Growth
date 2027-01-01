-- SEG-13: prazo do registro excluído no dia a dia. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Uma linha nova na matriz de guarda (public.privacy_retention_policies, só-inserção): classe 21 `registro_excluido` versão 1, 90 dias depois
-- da exclusão, a validar. Os MESMOS valores de backend/api/src/privacy/retention/retention-policy.ts.
--
-- Nada é apagado: a rotina lgpd-expurgo-guarda só conta esta classe. Reversão manual: scripts/down/20261229000610_seg_guarda_registro_excluido.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_excluido_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_REGISTRO_EXCLUIDO_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_excluido_role$;

INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
VALUES
  ('registro_excluido', 21, 1, 'Registro excluído sem obrigação de guarda (tarefa, conversa, artigo, agenda, automação)', 'data_da_exclusao', 'dias', 90, false, true, 'LGPD arts. 15, I, e 16 — registro excluído sem obrigação própria de guarda: 90 dias depois da exclusão (proposta técnica, a validar); nota, financeiro, contrato, compra, estoque, venda e trilha seguem as suas classes; processo aberto suspende o prazo', 'eliminar', 'proposta_tecnica', true, 'migracao:20261229000610');

DO $seg_excluido_check$
BEGIN
  IF dz23_private.privacy_retention_until('registro_excluido', DATE '2026-12-01') IS DISTINCT FROM DATE '2027-03-01'
     OR dz23_private.privacy_retention_until('registro_excluido', DATE '2026-12-01', NULL, true) IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_SEG_REGISTRO_EXCLUIDO_CHECK';
  END IF;
END
$seg_excluido_check$;

SET LOCAL search_path TO DEFAULT;
