// F1-FIX10: a resposta de GET /api/billing/plans que os verificadores locais servem dentro do
// navegador, no lugar de pedir à API de produção.
//
// Não é um JSON escrito à mão: é o próprio handler do backend (`handleListBillingPlans`) rodando
// sobre o repositório em memória do backend e uma configuração SEM Stripe — o que uma pilha local
// sem chave de pagamento responde. Preço, nome e limites saem da matriz comercial (plan-matrix.ts),
// então o dia em que o contrato mudar, a simulação muda junto.
import { resolve } from 'node:path';

import { createJiti } from 'jiti';

const RAIZ = resolve(import.meta.dirname, '..', '..');
const CAMINHO_PLANOS = '/api/billing/plans';

let corpoEmCache;

/** Corpo JSON (string) que o backend devolve em GET /api/billing/plans numa pilha local sem Stripe. */
export async function respostaDosPlanos() {
  corpoEmCache ??= (async () => {
    const jiti = createJiti(resolve(RAIZ, 'scripts', 'lib', 'contrato-planos.mjs'));
    const { handleListBillingPlans } = await jiti.import(resolve(RAIZ, 'backend/api/src/routes/billing/billing.handlers.ts'));
    const { InMemoryBillingRepository } = await jiti.import(
      resolve(RAIZ, 'backend/api/src/billing/repositories/in-memory-billing.repository.ts'),
    );
    const repositorio = new InMemoryBillingRepository();
    const app = {
      billing: { listPlans: () => repositorio.listPlans() },
      config: { get: () => undefined },
    };
    return JSON.stringify(await handleListBillingPlans({ id: 'verificacao-local' }, app));
  })();
  return corpoEmCache;
}

function cabecalhosCors(pedido) {
  const origem = pedido.headers().origin;
  return {
    ...(origem ? { 'access-control-allow-origin': origem, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}),
    'cross-origin-resource-policy': 'cross-origin',
  };
}

/** Simulação para `instalarBarreira`: atende GET (e o preflight) de /api/billing/plans em qualquer host. */
export function simulacaoDosPlanos(corpo) {
  return {
    atende: (pedido) =>
      new URL(pedido.url()).pathname === CAMINHO_PLANOS && ['GET', 'OPTIONS'].includes(pedido.method()),
    responder: (rota) => {
      const pedido = rota.request();
      if (pedido.method() === 'OPTIONS') {
        return rota.fulfill({
          status: 204,
          headers: {
            ...cabecalhosCors(pedido),
            'access-control-allow-methods': 'GET, OPTIONS',
            'access-control-allow-headers': pedido.headers()['access-control-request-headers'] ?? '',
          },
        });
      }
      return rota.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', headers: cabecalhosCors(pedido), body: corpo });
    },
  };
}
