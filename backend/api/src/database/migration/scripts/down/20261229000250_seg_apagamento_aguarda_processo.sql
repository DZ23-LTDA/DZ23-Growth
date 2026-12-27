-- Desfaz a 20261229000250_seg_apagamento_aguarda_processo.sql (SEG-13, R-SEG-19). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/,
-- sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000250_seg_apagamento_aguarda_processo.sql  COMMIT;
-- Depois apague a linha 20261229000250_seg_apagamento_aguarda_processo.sql de schema_migrations e volte o código de privacy/subject-requests/.
-- Recusa se houver linha gravada: ela diz qual pedido espera um processo e quem decidiu seguir. Recusa também se um processo aberto
-- guarda telefone que já não está no cadastro: sem ele, a conversa daquele número deixaria de estar protegida.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segdown$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000250_seg_apagamento_aguarda_processo.sql  depois  COMMIT;';
  END IF;
  -- A trava precisa ver as linhas de todas as empresas: sem o recorte da empresa e, se sobrar política no caminho, com erro.
  LOCK TABLE public.privacy_erase_suspensions, public.privacy_legal_holds, public.privacy_legal_hold_links, public.parties, public.party_contacts IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.privacy_erase_suspensions NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.privacy_legal_hold_links NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.parties NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.party_contacts NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  IF EXISTS (SELECT 1 FROM public.privacy_erase_suspensions) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_DOWN_COM_DADOS' USING HINT = 'Há pedido de apagamento que esperou um processo. Exporte antes e decida com a dona do sistema.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l WHERE l.kind = 'phone' AND NOT EXISTS (
       SELECT 1 FROM public.privacy_legal_hold_links AS o JOIN public.parties AS p ON p.tenant_id = o.tenant_id AND p.company_id = o.company_id AND p.id::text = o.value
         LEFT JOIN public.party_contacts AS t ON t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id
        WHERE o.hold_id = l.hold_id AND o.kind = 'party'
          AND l.value = ANY (dz23_private.phone_keys(p.phone) || dz23_private.phone_keys(p.mobile) || dz23_private.phone_keys(t.phone)))) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_DOWN_COM_TELEFONE' USING HINT = 'Há processo aberto com telefone que saiu do cadastro. Encerre o processo ou exporte antes e decida com a dona do sistema.';
  END IF;
  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.parties FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.party_contacts FORCE ROW LEVEL SECURITY;
  DROP TRIGGER trg_privacy_legal_holds_links ON public.privacy_legal_holds;
  DROP TRIGGER trg_parties_legal_hold_links ON public.parties;
  DROP TRIGGER trg_party_contacts_legal_hold_links ON public.party_contacts;
  DROP TABLE public.privacy_legal_hold_links;
  DROP FUNCTION dz23_private.privacy_legal_hold_add_phones(uuid, text[]);
  DROP FUNCTION dz23_private.privacy_legal_hold_links_of_party();
  DROP FUNCTION dz23_private.privacy_legal_hold_links_of_hold();
  DROP FUNCTION dz23_private.privacy_legal_hold_remember(uuid);
  DROP FUNCTION dz23_private.privacy_legal_hold_parties(text, text, uuid, text, text);
  DROP FUNCTION dz23_private.phone_keys(text);
  DROP FUNCTION dz23_private.phone_key(text, boolean, boolean);
  DROP TABLE public.privacy_erase_suspensions;
  DROP FUNCTION dz23_private.privacy_erase_suspension_guard();
END
$segdown$;

SET LOCAL search_path TO DEFAULT;
