import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/* Contrato estático da 20261229000400: quem grava evento contábil já tem número de transação quando recebe o `seq`. */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const NAME = '20261229000400_f4_numero_da_transacao_no_evento.sql';
const code = (path: string) => readFileSync(path, 'utf8').replace(/^\s*--.*$/gmu, '');
const up = code(resolve(scripts, NAME));
const down = code(resolve(scripts, 'down', NAME));

describe('20261229000400: número da transação antes do seq do evento', () => {
  it('o gatilho roda uma vez por comando, antes dele, em toda gravação do log', () => {
    expect(up).toContain('CREATE TRIGGER trg_accounting_events_writer_xid BEFORE INSERT ON public.accounting_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.accounting_event_writer_xid();');
    expect(up).toContain('PERFORM pg_catalog.pg_current_xact_id();');
    expect(up).toContain('t.tgtype = 6');
  });

  it('função do migrador, sem elevar privilégio e sem EXECUTE para PUBLIC; nenhum dado muda', () => {
    expect(up).toContain('ALTER FUNCTION dz23_private.accounting_event_writer_xid() OWNER TO dz23_migrator;');
    expect(up).toContain('REVOKE ALL ON FUNCTION dz23_private.accounting_event_writer_xid() FROM PUBLIC;');
    expect(up).toContain("SET search_path TO 'pg_catalog'");
    expect(up).not.toMatch(/SECURITY DEFINER|GRANT |UPDATE public|DELETE FROM|INSERT INTO|DROP |ALTER TABLE/u);
  });

  it('a volta remove só o gatilho e a função', () => {
    expect(down.match(/DROP [^;]+;/gu)).toEqual(['DROP TRIGGER trg_accounting_events_writer_xid ON public.accounting_events;', 'DROP FUNCTION dz23_private.accounting_event_writer_xid();']);
    expect(down).not.toMatch(/CASCADE|UPDATE |DELETE |ALTER /u);
  });
});
