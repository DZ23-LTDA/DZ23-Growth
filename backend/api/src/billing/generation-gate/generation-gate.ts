/**
 * Rotina agendada não cria compromisso novo para empresa sem assinatura: venda de contrato recorrente, título de recorrência
 * e agendamento de Pix Automático. O que já existia continua valendo (receber, baixar, consultar no provedor).
 *
 * A pausa fica gravada. Quando a assinatura volta, o que deixou de ser gerado NÃO sai sozinho: fica retido até o dono confirmar,
 * item a item (GET e POST /api/billing/paused-generation), com um lembrete por mês. Um contrato retido espera inteiro: as
 * competências saem em ordem. Quem não quer gerar o atrasado suspende e retoma o contrato (ou a recorrência), como sempre.
 * Na tolerância e no teste grátis a empresa tem acesso, então nada para. Entre o fim do período e o aviso do pagamento (até 24 horas) a
 * rotina espera: não gera e não abre pausa, então o item do dia sai na rodada seguinte ao pagamento.
 */
export type GenerationScope = { tenantId: string; companyId: string };
export const GENERATION_KINDS = ['contrato', 'recorrencia', 'pix_automatico'] as const;
export type GenerationKind = (typeof GENERATION_KINDS)[number];

/** `id`: contrato, recorrência ou, no Pix Automático, o contrato do mandato. */
export type GenerationItem = {
  kind: GenerationKind;
  id: string;
  /** Dia (AAAA-MM-DD, no fuso da empresa) em que a rotina deveria gerar. */
  generationDate: string;
  /** O que nasceu depois da volta não ficou para trás. */
  createdAt?: string | undefined;
};

export type GenerationRun = {
  /** Há itens retidos (ou tudo parado): quem lista por lotes precisa olhar além do primeiro lote. */
  holding: boolean;
  blocks(item: GenerationItem): boolean;
};

export interface GenerationGate {
  begin(scope: GenerationScope, input: { now: Date; today: string }): Promise<GenerationRun>;
}

export type GenerationPause = {
  id: string;
  pausedAt: string;
  resumedAt: string | null;
  /** O dia da volta, no fuso da empresa. */
  resumedOn: string | null;
  /** `tipo:id` confirmados pelo dono depois da volta. */
  confirmedItems: string[];
};

/** `confirmBy`: último dia em que confirmar ainda vale (só no Pix Automático, que tem janela para ser agendado). */
export type RetainedItem = { kind: GenerationKind; id: string; label: string; dueDate: string; confirmBy?: string };
export type GenerationNotice = { kind: 'vai_parar' | 'parou' | 'voltou' | 'pendente' | 'pix_prazo'; key: string; message: string };

export interface GenerationPauseStore {
  latest(scope: GenerationScope): Promise<GenerationPause | undefined>;
  /** A empresa tem contrato, recorrência ou mandato ativo? Sem nada para gerar, não há pausa nem aviso. */
  hasSources(scope: GenerationScope): Promise<boolean>;
  open(scope: GenerationScope, now: Date): Promise<GenerationPause>;
  resume(scope: GenerationScope, id: string, input: { now: Date; today: string }): Promise<GenerationPause>;
  /** Um aviso por chave, na caixa de Tarefas do dono. */
  notify(scope: GenerationScope, notice: GenerationNotice, now: Date): Promise<void>;
  confirm(scope: GenerationScope, id: string, keys: readonly string[], actorId: string): Promise<void>;
  /** O que a rotina geraria até `until` e ainda não gerou; com `createdBefore`, só o que já existia. */
  overdue(scope: GenerationScope, input: { until: string; today: string; createdBefore?: string | undefined }): Promise<RetainedItem[]>;
}

/** O que a pausa precisa saber da assinatura (LicenseService.generationAccess). */
export type GenerationLicenses = {
  generationAccess(input: GenerationScope & { now: Date }): Promise<{ allowed: boolean; endsAt?: string; waitingUntil?: string }>;
};

const NOTICE_BEFORE_MS = 7 * 24 * 3_600_000;
/** O agendamento vai até 2 dias antes do vencimento, numa rodada por dia, de manhã: a confirmação precisa existir na véspera. */
export const PIX_CONFIRM_LEAD_DAYS = 3;
const PIX_NOTICE_DAYS = 3;
const WHAT = 'contratos recorrentes, lançamentos recorrentes e Pix Automático';

export const itemKey = (kind: GenerationKind, id: string) => `${kind}:${id.toLowerCase()}`;
const shiftDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 24 * 3_600_000).toISOString().slice(0, 10);
const day = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

/** Confirmar o contrato libera também o Pix Automático das parcelas dele. */
function confirmed(pause: GenerationPause, kind: GenerationKind, id: string): boolean {
  return pause.confirmedItems.includes(itemKey(kind, id)) || (kind === 'pix_automatico' && pause.confirmedItems.includes(itemKey('contrato', id)));
}

const STOPPED: GenerationRun = { holding: true, blocks: () => true };

function runAfter(pause: GenerationPause | undefined): GenerationRun {
  const { resumedAt, resumedOn } = pause ?? {};
  if (!pause || !resumedAt || !resumedOn) return { holding: false, blocks: () => false };
  return {
    holding: true,
    blocks: (item) => item.generationDate <= resumedOn
      && !(item.createdAt && Date.parse(item.createdAt) >= Date.parse(resumedAt))
      && !confirmed(pause, item.kind, item.id),
  };
}

export class BillingGenerationGate implements GenerationGate {
  constructor(private readonly deps: { licenses: GenerationLicenses; pauses: GenerationPauseStore }) {}

  /** Uma vez por empresa e rodada. Não conseguiu ler a assinatura: lança, nada é gerado e a próxima rodada tenta de novo. */
  async begin(scope: GenerationScope, input: { now: Date; today: string }): Promise<GenerationRun> {
    const { pauses, licenses } = this.deps;
    const access = await licenses.generationAccess({ tenantId: scope.tenantId, companyId: scope.companyId, now: input.now });
    let pause = await pauses.latest(scope);
    if (!access.allowed) {
      if (access.waitingUntil && (!pause || pause.resumedAt)) return STOPPED;
      if ((!pause || pause.resumedAt) && await pauses.hasSources(scope)) {
        pause = await pauses.open(scope, input.now);
        await pauses.notify(scope, { kind: 'parou', key: pause.id, message: `Sem assinatura em dia, o DZ23 parou de gerar ${WHAT}. O que já existia continua valendo e pode ser recebido e baixado. `
          + 'Regularize em Planos; na volta, você escolhe o que ainda deve ser gerado.' }, input.now);
      }
      if (pause) await this.warnPixDeadlines(scope, pause, input);
      return STOPPED;
    }
    if (pause && !pause.resumedAt) {
      pause = await pauses.resume(scope, pause.id, input);
      await pauses.notify(scope, { kind: 'voltou', key: pause.id, message: `A assinatura voltou e o DZ23 gera de novo ${WHAT}. O que deixou de ser gerado na pausa está em Planos e só é gerado `
        + 'com a sua confirmação.' }, input.now);
    }
    if (pause) await this.warnPixDeadlines(scope, pause, input);
    const month = input.today.slice(0, 7);
    if (pause?.resumedOn && month > pause.resumedOn.slice(0, 7) && (await this.list(scope, input.today)).items.length > 0) {
      await pauses.notify(scope, { kind: 'pendente', key: `${pause.id}:${month}`, message: 'Ainda há contrato, lançamento recorrente ou Pix Automático parado desde a pausa da assinatura. '
        + 'Em Planos, confirme o que deve ser gerado; para não gerar, suspenda e retome o contrato ou a recorrência.' }, input.now);
    }
    if (access.endsAt && Date.parse(access.endsAt) - input.now.getTime() <= NOTICE_BEFORE_MS && await pauses.hasSources(scope)) {
      await pauses.notify(scope, { kind: 'vai_parar', key: access.endsAt, message: `O acesso termina em ${day(access.endsAt)}. Sem assinatura em dia, o DZ23 para de gerar ${WHAT}. Regularize em Planos.` }, input.now);
    }
    return runAfter(pause);
  }

  /** Pix Automático retido que vai perder a janela: um aviso por prazo, nos últimos dias. */
  private async warnPixDeadlines(scope: GenerationScope, pause: GenerationPause, input: { now: Date; today: string }): Promise<void> {
    // Só fica retido o que venceria até 10 dias depois da volta: passado isso, não há o que procurar.
    if (pause.resumedOn && input.today > shiftDays(pause.resumedOn, 10)) return;
    const limit = shiftDays(input.today, PIX_NOTICE_DAYS);
    const near = (await this.list(scope, input.today)).items.filter((item) => item.confirmBy && item.confirmBy <= limit);
    for (const date of new Set(near.map((item) => item.confirmBy!))) {
      const items = near.filter((item) => item.confirmBy === date);
      await this.deps.pauses.notify(scope, { kind: 'pix_prazo', key: `${pause.id}:${date}`, message: `Confirme em Planos até ${day(date)}${pause.resumedAt ? '' : ', com a assinatura em dia'}: `
        + `${items.slice(0, 10).map((item) => item.label).join('; ')}${items.length > 10 ? ` e mais ${items.length - 10}` : ''}. Depois desse dia, gere Pix ou boleto para a parcela.` }, input.now);
    }
  }

  /** O que está retido agora (ou, com a empresa ainda parada, o que já deixou de ser gerado). */
  async list(scope: GenerationScope, today: string): Promise<{ paused: boolean; pausedAt: string | null; resumedAt: string | null; items: RetainedItem[] }> {
    const pause = await this.deps.pauses.latest(scope);
    if (!pause) return { paused: false, pausedAt: null, resumedAt: null, items: [] };
    const items = await this.deps.pauses.overdue(scope, { until: pause.resumedOn ?? today, today, createdBefore: pause.resumedAt ?? undefined });
    return { paused: !pause.resumedAt, pausedAt: pause.pausedAt, resumedAt: pause.resumedAt, items: items.filter((item) => !confirmed(pause, item.kind, item.id))
      .map((item) => (item.kind === 'pix_automatico' ? { ...item, confirmBy: shiftDays(item.dueDate, -PIX_CONFIRM_LEAD_DAYS) } : item)) };
  }

  /** O dono confirma: a próxima rodada gera. Só entra o que está na lista; o resto do pedido é ignorado. */
  async confirm(scope: GenerationScope, input: { now: Date; today: string; actorId: string; items: ReadonlyArray<{ kind: GenerationKind; id: string }> }) {
    if ((await this.begin(scope, input)) === STOPPED) return undefined;
    const pause = await this.deps.pauses.latest(scope);
    const retained = (await this.list(scope, input.today)).items;
    const keys = input.items.map((item) => itemKey(item.kind, item.id)).filter((key) => retained.some((item) => itemKey(item.kind, item.id) === key));
    if (pause && keys.length > 0) await this.deps.pauses.confirm(scope, pause.id, [...new Set(keys)], input.actorId);
    return { confirmed: retained.filter((item) => keys.includes(itemKey(item.kind, item.id))), ...await this.list(scope, input.today) };
  }
}

/** Memória (testes): as fontes e o que está vencido são o que o teste disser. */
export class InMemoryGenerationPauses implements GenerationPauseStore {
  readonly notices: GenerationNotice[] = [];
  readonly pauses: GenerationPause[] = [];
  sources = true;
  items: Array<RetainedItem & { generationDate: string }> = [];

  async latest() { return this.pauses.at(-1); }
  async hasSources() { return this.sources; }

  async open(_scope: GenerationScope, now: Date) {
    const pause: GenerationPause = { id: crypto.randomUUID(), pausedAt: now.toISOString(), resumedAt: null, resumedOn: null, confirmedItems: [] };
    this.pauses.push(pause);
    return pause;
  }

  async resume(_scope: GenerationScope, id: string, input: { now: Date; today: string }) {
    const pause = this.pauses.find((item) => item.id === id)!;
    Object.assign(pause, { resumedAt: input.now.toISOString(), resumedOn: input.today });
    return pause;
  }

  async notify(_scope: GenerationScope, notice: GenerationNotice) {
    if (!this.notices.some((item) => item.kind === notice.kind && item.key === notice.key)) this.notices.push(notice);
  }

  async confirm(_scope: GenerationScope, id: string, keys: readonly string[]) {
    this.pauses.find((item) => item.id === id)!.confirmedItems.push(...keys);
  }

  async overdue(_scope: GenerationScope, input: { until: string }) {
    return this.items.filter((item) => item.generationDate <= input.until).map(({ generationDate: _day, ...item }) => item);
  }
}
