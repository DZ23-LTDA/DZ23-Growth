/**
 * F4-E3: dublês SINTETICOS da inutilização de numeração (sem rede, sem banco). O provedor falso faz o papel da AUTORIDADE:
 * guarda as inutilizações por faixa, é idempotente pela faixa (como o `open_notas_br`, que manda a chave `inut-<hash da faixa>`),
 * devolve a prova da inutilização (cStat 102, nProt de 15 dígitos começando por 8) e informa as lacunas da série. Os dublês da
 * D4/E1/E2 ficam intactos: o `FakeFiscalProvider` é estendido por instância (`Object.assign`), nunca editado.
 */
import { FakeFiscalProvider } from './fiscal-issuance-fakes.js';

import type {
  DocumentKind,
  ModelCapabilities,
  ProviderCapabilities,
  ProviderContext,
  ProviderEventOutcome,
} from '../../api/src/fiscal/providers/index.js';

export const SINTETICO_VOID_AT = '2026-12-10T16:30:00.000Z';

/** Protocolo da inutilização (15 dígitos; o primeiro é 8 e o resto carrega o número de ordem). */
export function voidProtocol(seq = 1): string {
  return `8${String(seq).padStart(14, '0')}`;
}

export function voidRegistered(seq = 1, overrides: Partial<ProviderEventOutcome> = {}): ProviderEventOutcome {
  const protocol = voidProtocol(seq);
  return {
    status: 'registrado', protocol, registeredAt: SINTETICO_VOID_AT,
    raw: { estado: 'registrado', prova: { cStat: '102', xMotivo: 'Inutilizacao de numero homologado (SINTETICO)', nProt: protocol, dhRecbto: SINTETICO_VOID_AT, tpAmb: '2' }, marca: 'SINTETICO' },
    ...overrides,
  };
}

/** 2xx do emissor SEM o protocolo: não é prova. */
export function voidWithoutProtocol(): ProviderEventOutcome {
  return { status: 'registrado', raw: { estado: 'registrado', marca: 'SINTETICO' } };
}

export function voidProcessing(): ProviderEventOutcome {
  return { status: 'processando', raw: { estado: 'processando', marca: 'SINTETICO' } };
}

export function voidRejected(code = '256', message = 'Rejeição SINTETICO: Numeração já inutilizada'): ProviderEventOutcome {
  return { status: 'rejeitado', rejection: { code, message }, raw: { estado: 'rejeitado', marca: 'SINTETICO' } };
}

/** Protocolo com cStat diferente de 102: não é inutilização homologada. */
export function voidWrongStatus(): ProviderEventOutcome {
  return voidRegistered(1, { raw: { estado: 'registrado', prova: { cStat: '563', nProt: voidProtocol(1), dhRecbto: SINTETICO_VOID_AT }, marca: 'SINTETICO' } });
}

type ModelVoid = { available: boolean; until: string | null };

const model = (voidNumbers: ModelVoid): ModelCapabilities => ({ events: ['cancelamento'], voidNumbers, received: false, contingency: [], pdf: true });

export interface VoidCapabilityOptions {
  nfe?: ModelVoid;
  nfce?: ModelVoid;
  /** Declara inutilização até em modelos sem o serviço (o DZ23 recusa mesmo assim). */
  everywhere?: boolean;
}

export function voidCapabilities(options: VoidCapabilityOptions = {}): ProviderCapabilities {
  const nfe = options.nfe ?? { available: true, until: null };
  const nfce = options.nfce ?? { available: true, until: null };
  const other = options.everywhere ? { available: true, until: null } : { available: false, until: null };
  return {
    documentTypes: ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'],
    cancel: true, correctionLetter: false, voidNumbers: nfe.available || nfce.available, manifest: false, receivedDistribution: false,
    contingency: 'automatica_do_provedor', webhook: true,
    byModel: {
      nfe: model(nfe), nfce: model(nfce), cte: model(other), cteos: model(other), cte_simplificado: model(other), mdfe: model(other),
      dce: model(other), nfcom: model(other), nfgas: model(other), nfse: model(other), nfse_nacional: model(other),
    },
  };
}

export interface VoidCall {
  model: '55' | '65';
  series: string;
  from: number;
  to: number;
  justification: string;
  environment: string;
}

type Script = (call: VoidCall, order: number) => ProviderEventOutcome | Error | undefined;

export type VoidFakeProvider = FakeFiscalProvider & {
  readonly voidCalls: VoidCall[];
  /** Inutilizações que a "autoridade" registrou (chave = modelo|série|início|fim). */
  readonly authorityVoids: Map<string, ProviderEventOutcome>;
  readonly seriesCalls: Array<{ type: DocumentKind; series: string }>;
  /** Roteiro: devolve o que o emissor responde; `undefined` = a autoridade registra normalmente. */
  voidScript: Script;
  capabilityOptions: VoidCapabilityOptions;
  /** Lacunas da série (números soltos) que o emissor informa; `null` = o cliente não tem o método. */
  gapNumbers: number[] | null;
};

/** O `FakeFiscalProvider` da D4 com `voidNumbers`, `series` e capacidades de inutilização de uma "autoridade" simulada. */
export function voidFakeProvider(): VoidFakeProvider {
  const base = new FakeFiscalProvider() as unknown as VoidFakeProvider;
  const authorityVoids = new Map<string, ProviderEventOutcome>();
  Object.assign(base, {
    voidCalls: [] as VoidCall[],
    authorityVoids,
    seriesCalls: [] as Array<{ type: DocumentKind; series: string }>,
    voidScript: (() => undefined) as Script,
    capabilityOptions: {} as VoidCapabilityOptions,
    gapNumbers: [] as number[] | null,
    capabilities(this: VoidFakeProvider): ProviderCapabilities {
      return voidCapabilities(this.capabilityOptions);
    },
    async voidNumbers(this: VoidFakeProvider, ctx: ProviderContext, req: { model: '55' | '65'; series: string; from: number; to: number; justification: string }): Promise<ProviderEventOutcome> {
      const call: VoidCall = { ...req, environment: ctx.environment };
      this.voidCalls.push(call);
      const key = `${req.model}|${req.series}|${req.from}|${req.to}`;
      const previous = authorityVoids.get(key);
      if (previous) return previous; // idempotente pela faixa (ONB-040)
      const scripted = this.voidScript(call, authorityVoids.size + 1);
      if (scripted instanceof Error) throw scripted;
      const outcome = scripted ?? voidRegistered(authorityVoids.size + 1);
      // Só o resultado conclusivo fica guardado (inutilização homologada de verdade ou recusa): "processando", "sem protocolo" e
      // protocolo malformado ou de outro cStat são respondidos de novo na repetição.
      const proof = (outcome.raw.prova ?? {}) as { cStat?: string };
      const homologated = outcome.status === 'registrado' && /^\d{15}$/u.test(outcome.protocol ?? '') && (proof.cStat === undefined || proof.cStat === '102');
      if (homologated || outcome.status === 'rejeitado') authorityVoids.set(key, outcome);
      return outcome;
    },
  });
  // O método só existe quando o emissor informa lacunas (o da Focus não tem).
  Object.defineProperty(base, 'series', {
    configurable: true,
    get(this: VoidFakeProvider) {
      if (this.gapNumbers === null) return undefined;
      return async (_ctx: ProviderContext, req: { type: DocumentKind; series: string }) => {
        this.seriesCalls.push(req);
        return { serie: req.series, proximo_numero: 100, reservados: [], lacunas: [...(this.gapNumbers ?? [])] };
      };
    },
  });
  return base;
}
