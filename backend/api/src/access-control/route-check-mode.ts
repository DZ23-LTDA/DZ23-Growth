/**
 * F7-FIX-K4 (PEND-211, item 5): o que "mais de uma permissão" quer dizer em cada rota do inventário.
 *
 * O inventário só lista as permissões; se basta uma ou se são todas, quem sabe é a rota. Quem pergunta de fora dela (o link de arquivo e a prévia de
 * uma ação) usa esta lista. Rota que não está aqui exige TODAS: esquecer de classificar fecha, nunca abre. O teste confere que toda rota do
 * inventário com mais de uma permissão está classificada.
 *
 * Isto é a conferência de fora. A rota continua decidindo sozinha, com o registro na mão.
 */
import { decideAccess } from './access-policy.js';

import type { AccessTarget } from './access-policy.js';
import type { EffectiveAccess } from './access.types.js';
import type { RouteAccessCheck, RouteAccessDecision } from './route-inventory/builders.js';

/** Basta uma. Onde a rota escolhe pela direção do título, pelo papel da pessoa ou pelo uso do arquivo, a escolha é dela. */
const ONE: ReadonlySet<string> = new Set([
  'GET /api/pos/advanced',
  'POST /api/assets/upload-requests', 'POST /api/assets/:id/complete', 'POST /api/assets/:id/content', 'GET /api/assets/:id/download-url', 'DELETE /api/assets/:id',
  'GET /api/parties', 'GET /api/parties/:id', 'GET /api/parties/by-document/:document', 'GET /api/parties/:id/summary', 'POST /api/parties', 'PATCH /api/parties/:id', 'DELETE /api/parties/:id', 'POST /api/parties/:id/roles',
  'GET /api/price-lists', 'GET /api/price-lists/:id', 'GET /api/salespeople', 'GET /api/salespeople/:id', 'GET /api/pricing/unit-price',
  'GET /api/finance/categories', 'GET /api/finance/categories/:id', 'GET /api/finance/cost-centers', 'GET /api/finance/cost-centers/:id', 'GET /api/finance/settings',
  'GET /api/finance/titles', 'POST /api/finance/documents', 'GET /api/finance/documents/:id', 'PATCH /api/finance/documents/:id', 'POST /api/finance/documents/:id/clone',
  'GET /api/finance/installments/:id/amount-due', 'POST /api/finance/installments/:id/settle', 'POST /api/finance/installments/:id/reschedule', 'POST /api/finance/installments/cancel',
  'POST /api/finance/settlements/:id/reverse', 'POST /api/finance/renegotiations',
  'POST /api/finance/documents/:id/attachments', 'GET /api/finance/documents/:id/attachments/:attachmentId', 'DELETE /api/finance/documents/:id/attachments/:attachmentId',
  'GET /api/finance/suggestions/category', 'GET /api/finance/parties/:id/titles', 'GET /api/finance/dre-layouts', 'GET /api/finance/dre-layouts/:id',
  'GET /api/finance/recurrences', 'POST /api/finance/recurrences', 'GET /api/finance/recurrences/:id', 'PATCH /api/finance/recurrences/:id',
  'POST /api/finance/recurrences/:id/pause', 'POST /api/finance/recurrences/:id/resume', 'POST /api/finance/recurrences/:id/end',
  'GET /api/pos/v2/shifts/:id/closing-preview', 'GET /api/pos/v2/offline-sales/:id/resolve-preview',
  'GET /api/reports/indicators/operational-summary', 'POST /api/reports/schedules/:id/pause', 'POST /api/reports/schedules/:id/resume',
  'POST /api/sofia/extractions', 'GET /api/sofia/extractions/:id', 'POST /api/sofia/extractions/:id/confirm', 'POST /api/sofia/extractions/:id/refuse',
]);

/** Todas. */
const ALL: ReadonlySet<string> = new Set([
  'GET /api/finance/dre', 'POST /api/sales/contracts/:id/pix-mandate', 'GET /api/sales/contracts/:id/pix-mandate', 'POST /api/finance/pix-mandates/:id/cancel',
  'POST /api/fiscal/v2/received/:id/returns/preview', 'POST /api/fiscal/v2/received/:id/returns', 'POST /api/fiscal/v2/received/:id/payable',
  'GET /api/fiscal/v2/received/:id/product-import', 'POST /api/fiscal/v2/received/:id/product-import', 'POST /api/service-orders/:id/schedule', 'GET /api/reports/indicators/customer-health',
  'POST /api/inbox/v2/conversations/:id/contact/confirm', 'POST /api/inbox/v2/conversations/:id/contact/link', 'POST /api/inbox/v2/conversations/:id/contact/refuse',
  'PUT /api/inbox/v2/conversations/:id/chosen-opportunity', 'POST /api/inbox/v2/conversations/:id/actions/opportunity', 'POST /api/inbox/v2/conversations/:id/actions/quote',
  'POST /api/inbox/v2/conversations/:id/actions/sale', 'POST /api/inbox/v2/conversations/:id/actions/charge', 'POST /api/inbox/v2/conversations/:id/actions/invoice-preview',
  'POST /api/inbox/v2/conversations/:id/actions/invoice',
]);

/** Esta permissão E pelo menos uma das outras. */
const THIS_AND_ONE: ReadonlyMap<string, string> = new Map([
  ['GET /api/finance/balances', 'bank_accounts'], ['GET /api/finance/cash-flow', 'bank_accounts'], ['GET /api/finance/bank-accounts/:id/ledger', 'bank_accounts'],
  ['GET /api/parties/:id/receivables', 'finance_receivables'],
]);

export const isCheckModeKnown = (route: string): boolean => ONE.has(route) || ALL.has(route) || THIS_AND_ONE.has(route);
export const classifiedRoutes = (): string[] => [...ONE, ...ALL, ...THIS_AND_ONE.keys()];

/** O perfil alcança a rota? Rota que não decide por perfil: sim, quem decide é ela. Rota fora do inventário: não. */
export function profileReaches(route: string, decision: RouteAccessDecision | undefined, userId: string, access: EffectiveAccess): boolean {
  if (!decision) return false;
  if (decision.kind !== 'profile') return true;
  const can = ([resource, action]: RouteAccessCheck): boolean => decideAccess(userId, access, { resource, action }).allowed;
  const { checks } = decision;
  if (ONE.has(route)) return checks.some(can);
  const fixed = THIS_AND_ONE.get(route);
  if (fixed === undefined) return checks.every(can);
  return checks.filter(([resource]) => resource === fixed).every(can) && checks.some((check) => check[0] !== fixed && can(check));
}

/**
 * O perfil alcança QUALQUER registro da rota? Só com todas as permissões dela, nenhuma "só os seus" e sem recorte de conta ou de centro de custo.
 * Quando a resposta é não, `profileReaches` não basta para um registro certo: quem sabe é a rota.
 */
export function profileReachesEveryRecord(decision: RouteAccessDecision | undefined, userId: string, access: EffectiveAccess): boolean {
  if (!decision) return false;
  // Um registro sem dono, sem conta e sem centro de custo: só passa quem não tem recorte nenhum.
  const record: AccessTarget['record'] = {};
  return decision.kind !== 'profile' || decision.checks.every(([resource, action]) => decideAccess(userId, access, { resource, action, record }).allowed);
}
