import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { expect, it, vi } from 'vitest';

import { INSIGHT_LIMITS } from '../api/src/dashboard/dashboard-insight-limit.js';
import { ANALYSTS, analysisUrl, buildAnalysisServer, fakeModel, sessionOf } from './helpers/f7-lote-analise.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/** F7-LOTE-IA (PEND-211): o limite da análise do painel somado entre DOIS servidores, em processos diferentes, no Redis de verdade. Dados SINTETICOS. */
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithRedis = describeWithIntegrationDatabase(['REDIS_INTEGRATION_URL']);
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

describeWithRedis('F7-LOTE-IA: limite da análise entre servidores', () => {
  it('100 pedidos diferentes ao mesmo tempo, metade em cada servidor: passam exatamente os 60 da empresa, e só eles gastam IA', async () => {
    const llm = await fakeModel();
    const here = await buildAnalysisServer({ llmUrl: llm.url, redisUrl: redisUrl! });
    await here.app.listen({ host: '127.0.0.1', port: 0 });
    const address = here.app.server.address();
    if (!address || typeof address === 'string') throw new Error('sem porta');
    const other = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/f7-lote-analise.ts', import.meta.url)), 'servir'], {
      env: { ...process.env, F7_ANALISE_MODELO: llm.url, F7_ANALISE_REDIS: redisUrl! }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const ended = new Promise<void>((resolve) => { other.once('exit', () => resolve()); });
    try {
      const port = await new Promise<string>((resolve, reject) => {
        let seen = '';
        other.stdout.on('data', (chunk: Buffer) => {
          seen += chunk.toString('utf8');
          const found = /^PORTA (\d+)$/mu.exec(seen);
          if (found) resolve(found[1]!);
        });
        other.once('exit', () => reject(new Error('o segundo servidor não subiu')));
      });
      const servers = [String(address.port), port];
      // Cinco pessoas: a rota aceita 20 pedidos por minuto de cada uma em cada servidor, e aqui cada uma faz 10.
      const people = await Promise.all(ANALYSTS.map(sessionOf));
      const answers = await Promise.all(Array.from({ length: 100 }, async (_, index) => {
        const response = await fetch(`http://127.0.0.1:${servers[index % 2]}${analysisUrl(index + 1)}`, { headers: people[Math.floor(index / 20)]! });
        const body = await response.json() as { data?: { status?: string }; error?: { code?: string } };
        return { server: index % 2, outcome: `${response.status} ${body.data?.status ?? body.error?.code}` };
      }));
      const count = (outcome: string, server?: number) => answers.filter((answer) => answer.outcome === outcome && (server === undefined || answer.server === server)).length;
      expect([count('200 available'), count('429 DASHBOARD_INSIGHT_LIMIT')], JSON.stringify(answers)).toEqual([INSIGHT_LIMITS.perCompany, 100 - INSIGHT_LIMITS.perCompany]);
      expect(llm.calls()).toBe(INSIGHT_LIMITS.perCompany);
      // Os dois servidores atenderam: a soma é entre eles, e não de um só.
      expect(Math.min(count('200 available', 0), count('200 available', 1))).toBeGreaterThan(0);
    } finally {
      if (other.exitCode === null) other.stdin.write('fim\n');
      await ended;
      await here.close();
      await llm.close();
    }
  });
});
