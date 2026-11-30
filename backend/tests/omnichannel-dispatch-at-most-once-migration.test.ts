import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D8c (DEC-52): conferência estática da migração "no máximo uma vez". O efeito no banco real
 * está em omnichannel-outbound-dispatch.integration.test.ts.
 */
const name = '20261128160000_omnichannel_dispatch_at_most_once.sql';
const sql = readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
const body = (fn: string) => {
  const start = sql.indexOf(`FUNCTION public.${fn}(`);
  return sql.slice(start, sql.indexOf('\n$$;', start));
};

describe(`migração ${name} (F0-D8c)`, () => {
  it('roda na transação do motor, como migrador, sem vazar configuração nem apagar nada', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).not.toMatch(/DROP (TABLE|COLUMN|POLICY|ROLE|FUNCTION)/u);
    expect(sql).toContain('SET LOCAL search_path TO DEFAULT;');
  });

  it('begin: token de lease anterior sem id do provedor vira incerto, nunca dispatch', () => {
    const begin = body('begin_omnichannel_outbox_dispatch');
    expect(begin).toMatch(/ELSIF v_row\.dispatch_token IS NOT NULL THEN[\s\S]*OMNICHANNEL_DISPATCH_UNCERTAIN[\s\S]*v_outcome := 'uncertain'/u);
  });

  it('fail não zera dispatch_token e transforma envio iniciado em incerto', () => {
    const fail = body('fail_omnichannel_outbox');
    expect(fail).not.toMatch(/dispatch_token = NULL/u);
    expect(fail).toContain("WHEN outbox.dispatch_token IS NOT NULL THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN'");
    expect(fail).toContain('AND outbox.provider_message_id IS NULL');
  });

  it('claim: o lease esgotado marca a mensagem e audita; o claim normal não esgota', () => {
    const claim = body('claim_omnichannel_outbox');
    expect(claim).toContain("PERFORM public.omnichannel_outbox_settle_message(");
    expect(claim).toContain('AND outbox.attempts + 1 < v_max_attempts))');
  });

  it('o ajudante não é executável por ninguém e as funções novas ficam no papel certo', () => {
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT ALL ON FUNCTION public.release_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text) TO dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT ALL ON FUNCTION public.release_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) TO dz23_app;');
    expect(sql).toContain('GRANT ALL ON FUNCTION public.mark_omnichannel_outbox_dispatch_uncertain(p_id uuid, p_token uuid, p_cause text) TO dz23_app;');
    expect(sql).toContain('DZ23_SECURITY_DEFINER_EXECUTABLE_BY_PUBLIC');
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_FOREIGN_FUNCTION');
    expect(sql).toContain("'uncertain'::text]))");
  });
});
