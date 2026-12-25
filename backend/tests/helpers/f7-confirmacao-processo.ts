import { buildApp } from '../../api/src/app.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { ConnectionOperations } from '../../api/src/function-catalog/confirm.service.js';
import { validEnv } from './env.js';
import { COM_CHAVE, FICHAS } from './f7-fichas-acao.js';

import type { DispatchPrincipal } from '../../api/src/function-catalog/dispatcher.js';

/*
 * F7-K4: outro servidor, noutro processo, que confirma os pedidos de F7_K4_PEDIDOS e para para sempre DEPOIS de a rota gravar e ANTES de o resultado
 * ser anotado. Diz GRAVOU a cada rota; quem testa mata o processo ali. Dados SINTETICOS.
 */
const { principal, confirmacoes } = JSON.parse(process.env.F7_K4_PEDIDOS!) as { principal: DispatchPrincipal; confirmacoes: Parameters<ConnectionOperations['confirm']>[1][] };
const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', DATABASE_URL: process.env.F7_K4_DATABASE_URL!, RATE_LIMIT_MAX: '100000' }));
const app = await buildApp(config, new DatabaseService(config));
app.addHook('onSend', async (request) => {
  if (request.method !== 'POST') return;
  process.stdout.write('\nGRAVOU\n');
  await new Promise(() => undefined);
});
await app.ready();
const operations = new ConnectionOperations(app, { cardOf: (key) => FICHAS.get(key), keyedRoutes: COM_CHAVE });
await Promise.all(confirmacoes.map((confirmacao) => operations.confirm({ ...principal, expiresAt: new Date(principal.expiresAt) }, confirmacao, { requestId: 'processo-que-cai' })));
