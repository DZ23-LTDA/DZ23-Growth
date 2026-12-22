import { randomUUID } from 'node:crypto';

import type { CardTransaction, TefActorContext, TefScope } from '../../api/src/pos/tef/index.js';

/**
 * FIX-O12F: o que a pessoa do caixa faz quando o fechamento volta com 409 POS_SHIFT_HAS_OPEN_CARD_CHARGES (FIX-O10B, 1B-B-02)
 * nas corridas do caixa (`f5-juncao-o2`, `f5-pdv-venda`): desfaz na maquininha cada cobrança AVULSA (sem venda) do turno.
 *
 * Causa da intermitência (CI #50675961653, rodada simultânea): a guarda do fechamento enxerga também a cobrança `pendente`
 * cuja autorização ainda está NA MAQUININHA (gravada na transação 1 do `tef.start`, resposta ainda não gravada). Desfazer
 * essa cobrança é recusado de propósito pelo produto (409 POS_TEF_UNCERTAIN: sem a referência da maquininha não há o que
 * desfazer — mandar desfazer ali criaria uma cobrança órfã no cliente). O ajudante antigo tratava a recusa como erro e o
 * fechamento da rodada falhava. Aqui, como no caixa de verdade: a cobrança em voo é ESPERADA (a maquininha responde e a
 * transação 2 grava aprovada/negada), a incerta é reconsultada (`tef.check`) e só então a aprovada é desfeita. Nada é
 * forçado (`pos.approve` não entra): a trava continua valendo inteira.
 *
 * Termina quando não sobra cobrança avulsa aberta; passou o prazo → erro com o estado de cada uma (nunca fica preso).
 */
export interface LooseChargesTef {
  list(scope: TefScope, query: { shiftId?: string; ownerId: string | null; limit?: number }): Promise<CardTransaction[]>;
  get(scope: TefScope, id: string, ownerId: string | null): Promise<CardTransaction>;
  check(ctx: TefActorContext, id: string): Promise<unknown>;
  cancel(ctx: TefActorContext, id: string, input: { reason: string; idempotencyKey: string }): Promise<unknown>;
}

export interface UndoLooseChargesReport {
  /** Cobranças avulsas desfeitas na maquininha. */
  undone: number;
  /** Vezes em que uma cobrança ainda estava na maquininha (desfazer recusado com POS_TEF_UNCERTAIN) e foi esperada. */
  waitedInFlight: number;
}

const OPEN = new Set(['aprovada', 'pendente', 'incerta']);
const isLooseOpen = (charge: CardTransaction) => charge.saleId === null && OPEN.has(charge.status);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function undoLooseCardCharges(
  tef: LooseChargesTef, ctx: TefActorContext, shiftId: string,
  options: { keyPrefix: string; reason?: string; timeoutMs?: number; pollMs?: number },
): Promise<UndoLooseChargesReport> {
  const reason = options.reason ?? 'Cobrança avulsa da corrida SINTETICO';
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);
  const report: UndoLooseChargesReport = { undone: 0, waitedInFlight: 0 };
  for (;;) {
    const loose = (await tef.list(ctx.scope, { shiftId, ownerId: null, limit: 200 })).filter(isLooseOpen);
    if (loose.length === 0) return report;
    let waiting = false;
    for (const listed of loose) {
      // Incerta: reconsulta a maquininha (vira aprovada ou negada); a resposta é relida abaixo.
      if (listed.status === 'incerta') await tef.check(ctx, listed.id).catch(() => undefined);
      const charge = listed.status === 'incerta' ? await tef.get(ctx.scope, listed.id, null) : listed;
      if (!isLooseOpen(charge)) continue;
      if (charge.status === 'incerta') { waiting = true; continue; }
      try {
        await tef.cancel(ctx, charge.id, { reason, idempotencyKey: `${options.keyPrefix}-${charge.id}-${randomUUID()}` });
        report.undone += 1;
      } catch (error) {
        // Ainda na maquininha (pendente sem referência) ou um desfazer em andamento: espera a resposta e tenta de novo.
        if ((error as { code?: unknown }).code !== 'POS_TEF_UNCERTAIN') throw error;
        // Passada a janela da autorização, a consulta resolve a pendente parada (dentro dela, não grava nada).
        await tef.check(ctx, charge.id).catch(() => undefined);
        report.waitedInFlight += 1;
        waiting = true;
      }
    }
    if (!waiting) continue;
    if (Date.now() > deadline) {
      const left = (await tef.list(ctx.scope, { shiftId, ownerId: null, limit: 200 })).filter(isLooseOpen)
        .map((charge) => ({ id: charge.id, status: charge.status, pendingOperation: charge.pendingOperation }));
      throw new Error(`Cobranças avulsas ainda abertas na maquininha depois do prazo: ${JSON.stringify(left)}`);
    }
    await sleep(options.pollMs ?? 25);
  }
}
