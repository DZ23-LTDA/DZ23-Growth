import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { RESTORED_ACCESS } from '../api/src/privacy/retention/restored-access.js';

/*
 * PEND-345: depois de restaurar uma cópia, todo acesso que ela trouxe volta suspenso ou encerrado. Tabela nova que guarde um acesso entra em
 * RESTORED_ACCESS ou diz aqui por que fica. O efeito no Postgres: seg13-acesso-da-copia.integration.test.ts.
 */
const SCRIPTS = join(import.meta.dirname, '..', 'api', 'src', 'database', 'migration', 'scripts');
const ACCESS_COLUMN = /^(?:.*(?:token|otp|codes?|password)_(?:hash|digest|sha256|envelope)|credential_id|credential_envelope|challenge|auth_secret|secret_encrypted)$/u;
/** O que a cópia devolve e continua valendo, com o motivo. */
const STAYS: Record<string, string> = {
  user_credentials: 'a senha que não mudou garante que ninguém fique sem entrar; a trocada depois da cópia cai pelo registro de fora (seg13-senha-e-vinculo-da-copia)',
  billing_onboarding_requests: 'link da contratação: único jeito de entrar de quem ainda não criou a senha; vence em 72 horas',
  auth_otp_challenges: 'código digitado na hora; vence em minutos',
  billing_trial_claims: 'registro de teste grátis já usado; não abre nada',
  fin_charges: 'página de pagamento da cobrança: o cliente precisa dela para pagar',
  fin_party_dunning_prefs: 'serve só para o cliente parar de receber cobrança',
  fin_pix_webhook_hooks: 'aviso do banco para o sistema; a assinatura é conferida a cada aviso',
  fiscal_establishment_secrets: 'certificado da própria empresa; o guia manda conferir o que foi trocado',
  integration_connections: 'do sistema para fora: não abre o DZ23; o guia manda conferir o que foi desligado',
  integration_oauth_grants: 'do sistema para fora: não abre o DZ23; o guia manda conferir o que foi desligado',
  observability_integrations: 'do sistema para fora: não abre o DZ23; o guia manda conferir o que foi desligado',
};

function accessTables(): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(SCRIPTS).filter((name) => name.endsWith('.sql'))) {
    const script = readFileSync(join(SCRIPTS, file), 'utf8').replace(/\r\n/gu, '\n');
    for (const [, table, body] of script.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?public\.(\w+) \((.*?)\n\);/gsu)) {
      if ([...body!.matchAll(/^\s+(\w+) /gmu)].some(([, column]) => ACCESS_COLUMN.test(column!))) found.add(table!);
    }
    for (const [, table, column] of script.matchAll(/ALTER TABLE (?:ONLY )?public\.(\w+)\s+ADD COLUMN (?:IF NOT EXISTS )?(\w+)/gu)) if (ACCESS_COLUMN.test(column!)) found.add(table!);
  }
  return [...found].sort();
}

describe('PEND-345: o acesso que a cópia trouxe', () => {
  it('toda tabela que guarda um acesso é suspensa ao refazer a cópia, ou diz por que fica', () => {
    const suspended = RESTORED_ACCESS.map(({ table }) => table);
    const tables = accessTables();
    expect(tables).toEqual(expect.arrayContaining(['auth_sessions', 'developer_api_keys', 'user_passkeys', 'user_totp']));
    expect(tables.filter((table) => !suspended.includes(table) && !(table in STAYS))).toEqual([]);
    expect(Object.keys(STAYS).filter((table) => !tables.includes(table) || suspended.includes(table))).toEqual([]);
  });

  it('cada comando mexe só na tabela que diz, e cada nome aparece uma vez na resposta', () => {
    for (const { table, statement } of RESTORED_ACCESS) expect(statement).toMatch(new RegExp(`^(?:UPDATE|DELETE FROM) public\\.${table}\\b`, 'u'));
    expect(new Set(RESTORED_ACCESS.map(({ name }) => name)).size).toBe(RESTORED_ACCESS.length);
  });
});
