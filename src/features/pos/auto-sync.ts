import { posService } from "@/services/pos.service";

import { retryDelayMs } from "./offline/sync-runner";

/**
 * J2-D16: a fila do aparelho sobe sozinha. Quem liga: a tela do caixa e, nas outras telas, o shell (`PosQueueSync`). Envia ao ligar com
 * internet e venda na fila (inclusive a que ficou "enviando"), quando o navegador volta a ter internet e, se parou por rede, na hora
 * que o executor marcar (`retryInMs`: 5 s, 15 s, 60 s, 5 min) até a fila esvaziar. Sessão vencida ou sem permissão não insiste.
 *
 * Só `navigator.onLine` falso impede a tentativa. A queda DETECTADA (`connection`) não impede: ela só some quando uma resposta chega, e
 * com a fila parada talvez nenhuma chegasse.
 */
type SyncRound = Awaited<ReturnType<typeof posService.syncOffline>>;

export interface AutoSyncEvents {
  onRound?: (round: SyncRound) => void;
  /** O envio falhou aqui no aparelho (não foi a rede, que vem em `onRound`). */
  onFailure?: () => void;
}

export interface AutoSync {
  /** Entrou venda na fila ou a conexão voltou. Com uma tentativa já marcada, vale a hora dela; parado por sessão ou permissão, não insiste. */
  wake(): void;
  stop(): void;
}

const RECHECK_MS = retryDelayMs(0);
const FAILURE_RETRY_MS = retryDelayMs(2);

export function startAutoSync(events: AutoSyncEvents = {}): AutoSync {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopped = false;
  /** Sessão vencida ou sem permissão: só a volta da internet (ou abrir a tela de novo) recomeça. */
  let refused = false;

  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const schedule = (ms: number) => {
    clear();
    if (!stopped) timer = setTimeout(() => { timer = null; void run(); }, ms);
  };
  const waiting = async () => (await posService.offline.summary()).pending > 0;
  /** Além das vendas, a via impressa sem internet de uma venda já aceita (vai para a trilha). */
  const somethingToSend = async () => await waiting()
    || (await posService.offline.list()).some((sale) => sale.state === "aceita" && (sale.receiptPrints ?? []).some((print) => !print.sent));

  async function run(): Promise<void> {
    if (stopped || running || navigator.onLine === false) return;
    clear();
    running = true;
    try {
      const found = await somethingToSend().catch(() => null);
      // Fila que não abriu agora (sessão ainda carregando): olha de novo depois, sem aviso.
      if (found === null) schedule(FAILURE_RETRY_MS);
      if (!found) return;
      if (stopped) return;
      const round = await posService.syncOffline();
      if (stopped) return;
      refused = round.stopped === "sessao" || round.stopped === "permissao" || round.stopped === "licenca";
      events.onRound?.(round);
      if (round.retryInMs !== null) schedule(round.retryInMs);
      // Venda que entrou na fila com a rodada já em curso.
      else if (round.stopped === null && (await waiting())) schedule(RECHECK_MS);
    } catch {
      if (stopped) return;
      events.onFailure?.();
      schedule(FAILURE_RETRY_MS);
    } finally {
      running = false;
    }
  }

  const onOnline = () => void run();
  window.addEventListener("online", onOnline);
  void run();
  return {
    wake: () => { if (timer === null && !refused) void run(); },
    stop: () => {
      stopped = true;
      clear();
      window.removeEventListener("online", onOnline);
    },
  };
}
