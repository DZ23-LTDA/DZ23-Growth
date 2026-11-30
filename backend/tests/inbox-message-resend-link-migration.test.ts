import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D8d item 2: conferência estática da migração que liga o reenvio manual à mensagem
 * original (no máximo um reenvio por original). O efeito no banco real (unicidade sob
 * concorrência, RLS) está em omnichannel-resend-once.integration.test.ts.
 */
const name = '20261128190000_inbox_message_resend_link.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-D8d)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).not.toMatch(/lock_timeout = 0/u);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('SET LOCAL search_path TO DEFAULT;');
  });

  it('só acrescenta: nada de DROP nem de mexer em dado existente', () => {
    expect(sql).not.toMatch(/\bDROP\b/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|TRUNCATE)\b/imu);
  });

  it('coluna opcional, só em mensagem de saída, presa à original da mesma empresa e única por original', () => {
    expect(sql).toContain('ALTER TABLE public.inbox_messages ADD COLUMN resend_of_message_id uuid;');
    expect(sql).toContain("CHECK (resend_of_message_id IS NULL OR (direction = 'outbound' AND resend_of_message_id <> id))");
    expect(sql).toContain('FOREIGN KEY (tenant_id, company_id, resend_of_message_id) REFERENCES public.inbox_messages (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(sql).toContain('CREATE UNIQUE INDEX uq_inbox_messages_resend_of\n  ON public.inbox_messages USING btree (tenant_id, company_id, resend_of_message_id)\n  WHERE (resend_of_message_id IS NOT NULL);');
    expect(sql).not.toMatch(/\bGRANT\b|\bREVOKE\b|CREATE POLICY/u);
  });
});
