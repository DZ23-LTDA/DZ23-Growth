import { FakePaymentProvider } from './charges-fixtures.js';
import { buildActions, connect, OWNER } from './f7-acoes-previa.js';

/*
 * F7-C5: um processo de verdade que aprova uma ação. A integração abre dois para disputar a mesma aprovação, ou derruba um no meio:
 * F7_ACOES_PARADA=registro para depois de gravar o registro da ação e antes de a transação confirmar; =provedor, depois de o provedor
 * de pagamento receber o pedido e antes de responder. Dados SINTETICOS.
 */
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`falta ${name}`);
  return value;
};
const scope = { tenantId: env('F7_ACOES_TENANT'), companyId: env('F7_ACOES_COMPANY') };
const stop = process.env.F7_ACOES_PARADA;
const forever = () => { process.stdout.write('PAROU\n'); return new Promise<never>(() => { setInterval(() => undefined, 1_000); }); };

const provider = new FakePaymentProvider();
if (stop === 'provedor') provider.createCharge = forever;
const database = connect(env('F7_ACOES_DATABASE_URL'));
const { service } = buildActions(database, scope, env('F7_ACOES_AGENTE'), { provider, ...(stop === 'registro' ? { onAudit: forever } : {}) });
process.stdout.write('PRONTO\n');
await new Promise((resolve) => process.stdin.once('data', resolve));
const outcome = await service.approve(scope, env('F7_ACOES_OPERACAO'), 'ana', `processo-${process.pid}`, OWNER, { authKind: 'sessao', previewHash: env('F7_ACOES_PREVIA') })
  .then((operation) => ({ status: operation.status }), (error: { code?: string }) => ({ code: error.code ?? String(error) }));
process.stdin.pause();
await database.shutdown();
process.stdout.write(`FIM ${JSON.stringify(outcome)}\n`);
