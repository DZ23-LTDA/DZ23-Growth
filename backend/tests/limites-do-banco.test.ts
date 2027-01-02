import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isTransientDatabaseError } from '../api/src/database/transient-error.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { normalizeError } from '../api/src/core/errors.js';
import { HoldSlots, HoldSlotsBusyError } from '../api/src/database/hold-slots.js';
import { createDatabasePoolConfig, toPgPoolConfig } from '../api/src/database/pool/pool.config.js';
import { validEnv } from './helpers/env.js';

const RAIZ = path.resolve(import.meta.dirname, '..');

/** Quem abre conexão sem os limites de tempo, e por quê. */
const SEM_LIMITE: Readonly<Record<string, string>> = {
  'api/src/database/migration/migration.engine.ts': 'A migração roda sozinha, antes de a versão subir: encerrá-la no meio de uma alteração longa seria pior do que esperar.',
};
const LIMITES = ['statement_timeout', 'idle_in_transaction_session_timeout', 'lock_timeout'];

describe('limites de tempo do banco', () => {
  it('todo programa que abre conexão diz os três limites, ou está na lista com o porquê', () => {
    const arquivos = readdirSync(path.join(RAIZ, 'api/src'), { recursive: true, encoding: 'utf8' }).filter((nome) => nome.endsWith('.ts'))
      .map((nome) => `api/src/${nome.replaceAll('\\', '/')}`);
    const abrem = arquivos.filter((nome) => /new\s+(?:pg\.)?(?:Pool|Client)\s*\(/u.test(readFileSync(path.join(RAIZ, nome), 'utf8')));
    expect(abrem).toContain('api/src/database/pool/pool.manager.ts');
    const semLimite = abrem.filter((nome) => {
      const fonte = readFileSync(path.join(RAIZ, nome), 'utf8');
      // O pool comum recebe os limites por `toPgPoolConfig`, conferido abaixo.
      return !fonte.includes('new Pool(toPgPoolConfig(') && !LIMITES.every((limite) => fonte.includes(limite));
    });
    expect(semLimite).toEqual(Object.keys(SEM_LIMITE));
  });

  it('o pool comum leva os limites do ambiente; sem nada no ambiente, valem os de fábrica', () => {
    expect(toPgPoolConfig(createDatabasePoolConfig(ConfigService.fromEnv(validEnv({ DATABASE_STATEMENT_TIMEOUT: undefined })).env)))
      .toMatchObject({ statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000, lock_timeout: 15_000 });
    expect(toPgPoolConfig(createDatabasePoolConfig(ConfigService.fromEnv(validEnv({ DATABASE_IDLE_IN_TRANSACTION_TIMEOUT: '20000', DATABASE_LOCK_TIMEOUT: '700' })).env)))
      .toMatchObject({ idle_in_transaction_session_timeout: 20_000, lock_timeout: 700 });
  });

  it('zero (sem limite) não é aceito', () => {
    for (const nome of ['DATABASE_IDLE_IN_TRANSACTION_TIMEOUT', 'DATABASE_LOCK_TIMEOUT', 'DATABASE_STATEMENT_TIMEOUT']) {
      expect(() => ConfigService.fromEnv(validEnv({ [nome]: '0' })), nome).toThrow();
    }
  });

  it('conexão que acaba no meio tem código próprio e não promete que nada foi gravado', () => {
    const quedas = [
      ...['25P03', '57P01', '57P02', '08006', '08003'].map((code) => Object.assign(new Error('terminating connection'), { code })),
      ...['Connection terminated unexpectedly', 'Client has encountered a connection error and is not queryable', 'Client was closed and is not queryable'].map((texto) => new Error(texto)),
    ];
    for (const queda of quedas) {
      for (const erro of [queda, Object.assign(new Error('Failed query: rollback'), { cause: queda })]) {
        const resposta = normalizeError(erro);
        expect(resposta, queda.message).toMatchObject({ statusCode: 503, code: 'REQUEST_INTERRUPTED', headers: { 'Retry-After': '5' }, details: {} });
        expect(resposta.message).toMatch(/Tente de novo; se ele já aparecer/u);
        expect(isTransientDatabaseError(erro)).toBe(true);
      }
    }
    for (const texto of ['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout']) expect(normalizeError(new Error(texto))).toMatchObject({ statusCode: 503, code: 'DATABASE_BUSY' });
    // Rede de um provedor não é o banco.
    expect(normalizeError(Object.assign(new Error('x'), { code: 'ECONNRESET' })).code).not.toMatch(/DATABASE|INTERRUPTED/u);
  });

  it('vagas de quem segura trava: por empresa, na ordem de chegada, e quem não consegue recebe resposta clara', async () => {
    const vagas = new HoldSlots(2, 30);
    const [a1, a2] = [await vagas.take('a'), await vagas.take('a')];
    // A outra empresa não espera pela primeira.
    (await vagas.take('b'))();
    const ordem: string[] = [];
    const terceira = vagas.take('a').then((soltar) => { ordem.push('terceira'); return soltar; });
    const quarta = vagas.take('a').then((soltar) => { ordem.push('quarta'); return soltar; });
    a1();
    a1();
    (await terceira)();
    (await quarta)();
    expect(ordem).toEqual(['terceira', 'quarta']);
    const ocupa = await vagas.take('a');
    const erro = await vagas.take('a').catch((falha: unknown) => falha);
    expect(erro).toBeInstanceOf(HoldSlotsBusyError);
    expect(normalizeError(erro)).toMatchObject({ statusCode: 503, code: 'EXTERNAL_ACTION_BUSY', message: expect.stringContaining('tente de novo'), headers: { 'Retry-After': '10' } });
    // Quem desistiu não fica na fila nem gasta vaga.
    ocupa();
    a2();
    const livres = [await vagas.take('a'), await vagas.take('a')];
    livres.forEach((soltar) => soltar());
  });

  it.each(['55P03', '57014', '40P01', '40001', '53300', '57P03'])('%s vira "tente de novo", também embrulhado, sem contar nada do banco', (code) => {
    const doBanco = Object.assign(new Error('canceling statement on relation "fin_documents"'), { code });
    for (const erro of [doBanco, Object.assign(new Error('Failed query: select segredo'), { cause: doBanco })]) {
      const resposta = normalizeError(erro);
      expect(resposta).toMatchObject({ statusCode: 503, code: 'DATABASE_BUSY', headers: { 'Retry-After': '5' }, details: {} });
      expect(resposta.message).not.toMatch(/fin_documents|segredo|relation/u);
      expect(isTransientDatabaseError(erro)).toBe(true);
    }
  });

  it('o erro do produto, que já diz o que houve, continua como veio', () => {
    const doProduto = Object.assign(new Error('Outra pessoa está mexendo neste caixa.'), { statusCode: 409, code: 'POS_SHIFT_CONCURRENT_UPDATE', cause: Object.assign(new Error('x'), { code: '55P03' }) });
    expect(normalizeError(doProduto)).toMatchObject({ statusCode: 409, code: 'POS_SHIFT_CONCURRENT_UPDATE' });
  });
});
