-- F4-PEND-SRV (item 4, I7): busca global da nota fiscal v2 por número, série e chave de acesso. Na v2 esses dados ficam em
-- colunas próprias (o search_text antigo só lê a referência e o provider_response da v1). A busca (search.repository.ts)
-- casa `lower(number || ' ' || series || ' ' || access_key)` com LIKE '%termo%'; este índice trigrama acelera a MESMA
-- expressão. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Só cria índice: nenhuma linha de fiscal_documents é reescrita (a nota é imutável: o gatilho de guarda
-- trg_fiscal_documents_v2_guard nem é acionado), nenhuma coluna, função ou privilégio muda.
-- lock_timeout curto: CREATE INDEX pede trava SHARE na tabela; com fila, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261210001381_f4_busca_nota_v2.sql (só apaga o índice; não há dado a proteger).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_busca_nota_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_BUSCA_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND attname = 'access_key' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_BUSCA_NOTA_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261201140000_workspace_search.sql (pg_trgm) e a 20261210000550_f4_documentos_fiscais_v2.sql.';
  END IF;
END
$f4_busca_nota_role$;

CREATE INDEX idx_fiscal_documents_v2_proof_search ON public.fiscal_documents
  USING gin (pg_catalog.lower(COALESCE(number, '') || ' ' || COALESCE(series, '') || ' ' || COALESCE(access_key, '')) public.gin_trgm_ops);

SET LOCAL search_path TO DEFAULT;