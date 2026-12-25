/**
 * F7-FIX-SEG-K3 (SEG-K3-4, PEND-191): de onde veio a mudança, quando quem chamou a rota foi uma IA conectada e não a pessoa na tela.
 *
 * O despacho interno abre `runWithAuditOrigin` em volta da rota e só preenche a origem depois que o bilhete foi aceito. Toda gravação da trilha
 * feita ali dentro a lê sozinha (colunas `via_*`), sem a rota saber. Quando a rota termina, a origem some: trabalho que ficou para trás não a leva.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

import type { RecordGuard } from '../database/record-guard.js';

export interface AuditOrigin {
  /** A autorização do aplicativo ou a chave de API. */
  connectionId: string;
  clientName: string;
  functionKey: string;
  /** Vazio em consulta. */
  operationId: string | null;
}

interface Holder { origin: AuditOrigin | null; guard: RecordGuard | undefined }
export type MarkOrigin = (origin: AuditOrigin, guard?: RecordGuard) => void;
const current = new AsyncLocalStorage<Holder>();

/** Trabalho do servidor que um pedido só acordou (a fila de envio): não é obra da conexão. */
export function withoutAuditOrigin<T>(work: () => T): T {
  return current.exit(work);
}

export function currentAuditOrigin(): AuditOrigin | null {
  return current.getStore()?.origin ?? null;
}

/** F7-FIX-K4: os registros que esta ação conferiu; as transações dela só gravam se eles continuam iguais (`database/record-guard.ts`). */
export function currentRecordGuard(): RecordGuard | undefined {
  return current.getStore()?.guard;
}

/** O pedido de rede é criado no contexto de quem o fez, em qualquer biblioteca HTTP do servidor: a testemunha não depende de a rota passar por uma porta. */
const NETWORK = ['undici:request:create', 'http.client.request.created', 'http.client.request.start', 'http2.client.stream.created', 'http2.client.stream.start'];
let watching = false;
function watchNetwork(): void {
  if (watching) return;
  watching = true;
  // Aqui só se anota: um erro neste ponto derrubaria o processo, e o pedido já existe. Quem impede é a porta (`security/leaving-port.ts`).
  for (const channel of NETWORK) subscribe(channel, () => { current.getStore()?.guard?.wentOut('rede'); });
}

/** `work` recebe a função que marca a origem. Antes dela, e depois de `work` terminar, não há origem. */
export async function runWithAuditOrigin<T>(work: (mark: MarkOrigin) => Promise<T>): Promise<T> {
  const holder: Holder = { origin: null, guard: undefined };
  return current.run(holder, async () => {
    try {
      return await work((origin, guard) => { if (guard) watchNetwork(); holder.origin = Object.freeze({ ...origin }); holder.guard = guard; });
    } finally {
      holder.origin = null;
      holder.guard = undefined;
    }
  });
}
