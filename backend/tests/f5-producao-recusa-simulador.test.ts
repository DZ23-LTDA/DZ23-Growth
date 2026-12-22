import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { loadEnv } from '../api/src/config/env.js';
import {
  TEF_SIMULATOR_DEFAULT_URL,
  checkTefEnv,
  createCardTerminalProvider,
  tefEnvIssues,
  tefEnvShape,
} from '../api/src/pos/tef/index.js';
import { createTefRecheckJob, defaultTefRecheckRuntime, tefEnvOf } from '../api/src/pos/tef/tef-recheck.job.js';
import { validEnv } from './helpers/env.js';

/*
 * F5-D4 (REQ-F5-113): produção NUNCA sobe com o simulador da maquininha, no mesmo molde da F3 (f3-producao-recusa-simulador)
 * e da F4 (f4-producao-recusa-simulador):
 *   1. a validação de ambiente (`loadEnv`) recusa NODE_ENV=production com TEF_PROVIDER=simulador (a subida falha) — o bloco
 *      `tefEnvShape` + `checkTefEnv` entra no `config/env.ts` pela junção do coordenador;
 *   2. defesa em profundidade: a fábrica do provedor (quem montar sem o loadEnv: plugin, rotina, saúde) também recusa;
 *   3. simulador só em loopback, mesmo fora de produção; sem TEF_PROVIDER, produção fica em `nenhum` (pronto, aguardando
 *      credencial), nunca no simulador.
 * O controle mostra o mesmo ambiente aceito fora de produção, em loopback (o teste não passa "por acaso").
 */
const schema = z.object({ NODE_ENV: z.string(), ...tefEnvShape }).superRefine(checkTefEnv);

describe('F5-D4: produção recusa o simulador de TEF (regras do bloco de ambiente)', () => {
  it('sem declarar, o provedor é nenhum (pronto, aguardando credencial) com a URL padrão do simulador em 4690', () => {
    expect(schema.parse({ NODE_ENV: 'production' })).toEqual({ NODE_ENV: 'production', TEF_PROVIDER: 'nenhum', TEF_SIMULATOR_URL: TEF_SIMULATOR_DEFAULT_URL });
    expect(TEF_SIMULATOR_DEFAULT_URL).toBe('http://127.0.0.1:4690');
  });

  it('produção com TEF_PROVIDER=simulador → TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION', () => {
    expect(() => schema.parse({ NODE_ENV: 'production', TEF_PROVIDER: 'simulador' })).toThrow('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(tefEnvIssues({ NODE_ENV: 'production', TEF_PROVIDER: 'simulador' }).map((issue) => issue.path)).toEqual(['TEF_PROVIDER']);
  });

  it('simulador fora do loopback → TEF_SIMULATOR_REQUIRES_LOOPBACK_URL (também fora de produção)', () => {
    expect(() => schema.parse({ NODE_ENV: 'development', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: 'http://192.168.0.10:4690' }))
      .toThrow('TEF_SIMULATOR_REQUIRES_LOOPBACK_URL');
    expect(tefEnvIssues({ NODE_ENV: 'test', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: 'http://127.0.0.1:4690/caminho' })).toHaveLength(1);
  });

  it('controle: fora de produção, em loopback, o simulador é aceito', () => {
    expect(schema.parse({ NODE_ENV: 'development', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: 'http://localhost:4690' }).TEF_PROVIDER).toBe('simulador');
  });
});

describe('F5-D4: defesa em profundidade — quem monta o provedor sem o loadEnv também recusa', () => {
  it('fábrica do provedor, rotina reconsulta-tef e leitura do ambiente', async () => {
    expect(() => createCardTerminalProvider({ NODE_ENV: 'production', TEF_PROVIDER: 'simulador' })).toThrow('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(createCardTerminalProvider({ NODE_ENV: 'production', TEF_PROVIDER: 'nenhum' })).toBeNull();
    // Valor desconhecido no ambiente nunca vira simulador.
    expect(tefEnvOf({ NODE_ENV: 'production', TEF_PROVIDER: 'qualquer' }).TEF_PROVIDER).toBe('nenhum');
    const job = createTefRecheckJob(() => { throw new Error('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION'); });
    await expect(job.run({} as Parameters<typeof job.run>[0])).rejects.toMatchObject({ code: 'TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION' });
    expect(typeof defaultTefRecheckRuntime).toBe('function');
  });
});

describe('F5-D4: a subida da API (loadEnv) recusa o simulador de TEF em produção — depende da junção do config/env.ts', () => {
  it('TEF_PROVIDER=simulador com NODE_ENV=production → TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION', () => {
    expect(() => loadEnv(validEnv({ NODE_ENV: 'production', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: 'http://127.0.0.1:4690' })))
      .toThrow('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  });

  it('controle: TEF_PROVIDER=simulador fora de produção, em loopback, é aceito e lido como simulador', () => {
    const env = loadEnv(validEnv({ NODE_ENV: 'development', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: 'http://127.0.0.1:4690' }));
    expect(tefEnvOf(env).TEF_PROVIDER).toBe('simulador');
  });
});
