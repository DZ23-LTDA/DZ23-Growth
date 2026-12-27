/**
 * F7-ON-AUTO: quanto da rodada o preparo do emissor pode tomar, e quando parar.
 *
 *   - no máximo `budgetMs` por rodada falando com o emissor; o resto fica para a rodada seguinte, que continua da fila gravada no banco;
 *   - depois de `COMPANY_MS` com a mesma empresa, o que falta dela fica para a próxima: a parada do programa nunca espera mais que isso e uma chamada;
 *   - no máximo `maxChecks` empresas prontas conferidas por rodada: a cota do emissor é a mesma da emissão de notas, e metade fica livre;
 *   - criação que falha em 2 empresas seguidas: as mais novas são tentadas no lugar das mais antigas, para o problema de umas não prender as outras;
 *     se a próxima também falha, ninguém mais é criado nesta rodada, e as conferências seguem;
 *   - o emissor inteiro não responde (a consulta mais simples falhou em 2 empresas seguidas) ou pediu para esperar: ninguém é chamado por `pauseMs`.
 *
 * Enquanto houver empresa esperando, cada nova só cria a conta e recebe a chave; o aviso e a leitura da produção vêm depois, pela conferência.
 *
 * Quem ficou de fora não perde tentativa nem muda de situação.
 */
const CREATE_FAILURES = 3;
const BLOCKED_FAILURES = 2;
const ANSWER_FAILURES = 2;
const COMPANY_MS = 15_000;
/** Uma rodada por minuto, com folga para o relógio do laço. */
const WINDOW_MS = 55_000;

export class IssuerRound {
  readonly maxChecks: number;
  /** Há mais empresa sem emissor esperando: aviso e leitura da produção ficam para depois. */
  crowded = false;
  private readonly budgetMs: number;
  private readonly pauseMs: number;
  private readonly clock: () => number;
  private windowStart = Number.NEGATIVE_INFINITY;
  private spent = 0;
  private checks = 0;
  private createFailures = 0;
  private answerFailures = 0;
  private startedAt: number | null = null;
  private companyAt = Number.NEGATIVE_INFINITY;
  private pausedUntil = Number.NEGATIVE_INFINITY;

  /** `unlimited`: comando à mão (`--force`), sem orçamento; a parada com o emissor fora continua valendo. */
  constructor(options: { budgetMs?: number; pauseMs?: number; maxChecks?: number; unlimited?: boolean; clock?: () => number } = {}) {
    this.budgetMs = options.unlimited ? Number.POSITIVE_INFINITY : options.budgetMs ?? 40_000;
    this.maxChecks = options.unlimited ? Number.POSITIVE_INFINITY : options.maxChecks ?? 8;
    this.pauseMs = options.pauseMs ?? 45_000;
    this.clock = options.clock ?? (() => performance.now());
  }

  /** Rodada nova. O orçamento só recomeça aqui, nunca no meio dela. */
  begin(): void {
    const now = this.clock();
    if (now - this.windowStart < WINDOW_MS) return;
    this.windowStart = now;
    this.spent = 0;
    this.checks = 0;
    this.createFailures = 0;
    this.answerFailures = 0;
  }

  closed(work: 'criar' | 'conferir' = 'conferir'): boolean {
    const now = this.clock();
    return now < this.pausedUntil || this.spent + (this.startedAt === null ? 0 : now - this.startedAt) >= this.budgetMs
      || (work === 'criar' && this.createFailures >= CREATE_FAILURES);
  }

  /** As da frente estão falhando: a prova de que o emissor responde vem de outra. */
  frontBlocked(): boolean {
    return this.createFailures >= BLOCKED_FAILURES;
  }

  /** Empresa nova na vez. */
  company(): void {
    this.companyAt = this.clock();
  }

  /** A rodada acabou, ou esta empresa já tomou o tempo dela: nada mais é chamado para ela agora (`worker-stop.ts`). */
  companyClosed(): boolean {
    return this.closed() || this.clock() - this.companyAt >= COMPANY_MS;
  }

  /** Reserva a vez de conferir uma empresa pronta. */
  takeCheck(): boolean {
    if (this.checks >= this.maxChecks) return false;
    this.checks += 1;
    return true;
  }

  /** O emissor respondeu, mesmo que recusando: não está fora. */
  answered(): void {
    this.createFailures = 0;
    this.answerFailures = 0;
  }

  /** O emissor não respondeu a ESTA empresa. A próxima segue; só a falha seguida para. */
  failed(work: 'criar' | 'conferir'): void {
    if (work === 'criar') this.createFailures += 1;
    else {
      this.answerFailures += 1;
      if (this.answerFailures >= ANSWER_FAILURES) this.stop();
    }
  }

  stop(): void {
    this.pausedUntil = this.clock() + this.pauseMs;
    this.answerFailures = 0;
  }

  async measure<T>(work: () => Promise<T>): Promise<T> {
    this.startedAt = this.clock();
    try {
      return await work();
    } finally {
      this.spent += this.clock() - this.startedAt;
      this.startedAt = null;
    }
  }
}
