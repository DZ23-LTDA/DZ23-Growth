/**
 * F4-E2: dublês SINTETICOS da carta de correção (sem rede, sem banco). O provedor falso faz o papel da AUTORIDADE: guarda as
 * cartas por referência, numera (nSeqEvento 1–20), é idempotente pela chave do evento e devolve a prova do evento com os
 * dígitos do modelo (protocolo do evento começa por 8; o de autorização por 9). Os dublês da D4/E1 ficam intactos: o
 * `FakeFiscalProvider` é estendido por instância (`Object.assign`), nunca editado.
 */
import { createHash } from 'node:crypto';

import { FISCAL_MODEL_INFO } from '../../shared/src/fiscal-document-models.js';
import { FakeFiscalProvider } from './fiscal-issuance-fakes.js';

import type {
  DocumentKind,
  ProviderCapabilities,
  ProviderContext,
  ProviderEventKind,
  ProviderEventOutcome,
} from '../../api/src/fiscal/providers/index.js';

export const SINTETICO_CCE_AT = '2026-12-10T16:30:00.000Z';

/** Protocolo do evento com os dígitos do modelo; o primeiro dígito é 8 e o resto carrega a sequência. */
export function cceProtocol(type: DocumentKind, seq = 1): string {
  const digits = FISCAL_MODEL_INFO[type].protocolDigits ?? 15;
  return `8${String(seq).padStart(digits - 1, '0')}`;
}

/** Evento de CC-e registrado com a prova do modelo (tpEvento 110110, cStat 135, nProt do modelo, dhRegEvento). */
export function cceRegistered(type: DocumentKind, seq = 1, overrides: Partial<ProviderEventOutcome> = {}): ProviderEventOutcome {
  const protocol = cceProtocol(type, seq);
  return {
    status: 'registrado', protocol, sequence: seq, registeredAt: SINTETICO_CCE_AT,
    raw: { estado: 'registrado', prova: { tpEvento: '110110', nProt: protocol, cStat: '135', nSeqEvento: seq, dhRegEvento: SINTETICO_CCE_AT }, marca: 'SINTETICO' },
    ...overrides,
  };
}

/** 2xx do emissor SEM o protocolo do evento: não é prova. */
export function cceWithoutProtocol(): ProviderEventOutcome {
  return { status: 'registrado', raw: { estado: 'registrado', marca: 'SINTETICO' } };
}

export function cceProcessing(): ProviderEventOutcome {
  return { status: 'processando', raw: { estado: 'processando', marca: 'SINTETICO' } };
}

export function cceRejected(code = '594', message = 'Rejeição SINTETICO: O número de sequencia do evento informado é maior que o permitido'): ProviderEventOutcome {
  return { status: 'rejeitado', rejection: { code, message }, raw: { estado: 'rejeitado', marca: 'SINTETICO' } };
}

const model = (events: ProviderEventKind[]) => ({ events, voidNumbers: { available: false, until: null }, received: false, contingency: [] as Array<'svc' | 'epec' | 'offline'>, pdf: true });

export function cceCapabilities(declareCce = true): ProviderCapabilities {
  const withCce: ProviderEventKind[] = declareCce ? ['cancelamento', 'carta_correcao'] : ['cancelamento'];
  return {
    documentTypes: ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'],
    cancel: true, correctionLetter: declareCce, voidNumbers: false, manifest: false, receivedDistribution: false, contingency: 'automatica_do_provedor', webhook: true,
    byModel: {
      nfe: model(withCce), nfce: model(['cancelamento']), cte: model(withCce), cteos: model(withCce), cte_simplificado: model(withCce), mdfe: model(['cancelamento', 'encerramento']),
      dce: model(['cancelamento']), nfcom: model(['cancelamento']), nfgas: model(['cancelamento']), nfse: model(['cancelamento']), nfse_nacional: model(['cancelamento']),
    },
  };
}

export interface CceCall {
  via: 'correctionLetter' | 'registerEvent';
  type: DocumentKind;
  reference: string;
  text?: string;
  kind?: ProviderEventKind;
  idempotencyKey?: string;
  data?: Readonly<Record<string, unknown>>;
}

type Script = (call: CceCall, letterNumber: number) => ProviderEventOutcome | Error | undefined;

export type CceFakeProvider = FakeFiscalProvider & {
  readonly cceCalls: CceCall[];
  readonly xmlCalls: Array<{ reference: string; event?: { kind: string; sequence: number } }>;
  /** Cartas que a "autoridade" registrou por referência (nSeqEvento = posição). */
  readonly authorityLetters: Map<string, string[]>;
  /** Roteiro: devolve o que o emissor responde; `undefined` = a autoridade registra normalmente. */
  cceScript: Script;
  xmlScript: (reference: string, event?: { kind: string; sequence: number }) => Uint8Array | Error;
  declareCce: boolean;
};

/** O `FakeFiscalProvider` da D4 com `correctionLetter`, `registerEvent` e `downloadXml` de uma "autoridade" simulada. */
export function cceFakeProvider(): CceFakeProvider {
  const base = new FakeFiscalProvider() as unknown as CceFakeProvider;
  const authorityLetters = new Map<string, string[]>();
  const answered = new Map<string, ProviderEventOutcome>();
  const handle = (call: CceCall, idempotency: string): ProviderEventOutcome => {
    const previous = answered.get(`${call.reference}:${idempotency}`);
    if (previous) return previous; // idempotente pela chave do evento (ONB-040)
    const letters = authorityLetters.get(call.reference) ?? [];
    const scripted = base.cceScript(call, letters.length + 1);
    if (scripted instanceof Error) throw scripted;
    let outcome = scripted;
    if (!outcome) {
      letters.push(call.text ?? JSON.stringify(call.data ?? {}));
      authorityLetters.set(call.reference, letters);
      outcome = cceRegistered(call.type, letters.length);
    } else if (outcome.status === 'registrado' && outcome.protocol !== undefined) {
      const stored = authorityLetters.get(call.reference) ?? [];
      stored.push(call.text ?? JSON.stringify(call.data ?? {}));
      authorityLetters.set(call.reference, stored);
    }
    // Só o resultado conclusivo fica guardado: "processando" e "sem protocolo" são respondidos de novo na repetição.
    if ((outcome.status === 'registrado' && outcome.protocol !== undefined) || outcome.status === 'rejeitado') answered.set(`${call.reference}:${idempotency}`, outcome);
    return outcome;
  };
  const textKey = (reference: string, text: string) => createHash('sha256').update(`${reference}\u0000${text}`).digest('hex').slice(0, 32);
  Object.assign(base, {
    cceCalls: [] as CceCall[],
    xmlCalls: [] as Array<{ reference: string; event?: { kind: string; sequence: number } }>,
    authorityLetters,
    cceScript: (() => undefined) as Script,
    xmlScript: (() => new Uint8Array(Buffer.from('<procEventoNFe>SINTETICO</procEventoNFe>'))) as CceFakeProvider['xmlScript'],
    declareCce: true,
    capabilities(this: CceFakeProvider): ProviderCapabilities {
      return cceCapabilities(this.declareCce);
    },
    async correctionLetter(this: CceFakeProvider, _ctx: ProviderContext, req: { reference: string; text: string }): Promise<ProviderEventOutcome> {
      const call: CceCall = { via: 'correctionLetter', type: 'nfe', reference: req.reference, text: req.text };
      this.cceCalls.push(call);
      return handle(call, textKey(req.reference, req.text));
    },
    async registerEvent(this: CceFakeProvider, _ctx: ProviderContext, req: { type: DocumentKind; reference: string; kind: ProviderEventKind; idempotencyKey: string; data: Readonly<Record<string, unknown>> }): Promise<ProviderEventOutcome> {
      const call: CceCall = { via: 'registerEvent', type: req.type, reference: req.reference, kind: req.kind, idempotencyKey: req.idempotencyKey, data: req.data };
      this.cceCalls.push(call);
      return handle(call, req.idempotencyKey);
    },
    async downloadXml(this: CceFakeProvider, _ctx: ProviderContext, req: { reference: string; event?: { kind: string; sequence: number } }): Promise<Uint8Array> {
      this.xmlCalls.push({ reference: req.reference, ...(req.event ? { event: req.event } : {}) });
      const value = this.xmlScript(req.reference, req.event);
      if (value instanceof Error) throw value;
      return value;
    },
  });
  return base;
}
