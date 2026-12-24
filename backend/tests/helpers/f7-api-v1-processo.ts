import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { PostgresIdempotencyStore } from '../../api/src/public-api/v1/idempotency.js';
import { validEnv } from './env.js';
import { buildRealPublicApi } from './f7-api-v1-real.js';

/*
 * F7-C2: um segundo servidor de verdade, em outro processo, sobre o mesmo Postgres e o mesmo Redis. A integração chama os dois ao mesmo tempo.
 * Escuta só em 127.0.0.1, diz a porta e termina quando recebe qualquer linha. Dados SINTETICOS.
 * Com F7_API_PARADA, para para sempre entre gravar o registro e concluir a Idempotency-Key, e avisa: quem testa mata o processo ali.
 */
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`falta ${name}`);
  return value;
};
class StopsBeforeCompleting extends PostgresIdempotencyStore {
  override complete(): Promise<boolean> {
    process.stdout.write('\nGRAVOU\n');
    return new Promise(() => undefined);
  }
}
const store = () => new StopsBeforeCompleting(new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: env('F7_API_DATABASE_URL') }))));
const { app, close } = await buildRealPublicApi({ database: env('F7_API_DATABASE_URL'), redis: env('F7_API_REDIS_URL') }, process.env.F7_API_PARADA ? { idempotency: store() } : {});
await app.listen({ host: '127.0.0.1', port: 0 });
const address = app.server.address();
if (!address || typeof address === 'string') throw new Error('sem porta');
process.stdout.write(`\nPORTA ${address.port}\n`);
await new Promise((resolve) => process.stdin.once('data', resolve));
process.stdin.pause();
await close();
