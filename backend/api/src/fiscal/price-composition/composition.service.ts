/**
 * R27-B6 (C1): o serviço único de composição do preço. Orçamento, pedido, venda, caixa, contrato e OS perguntam aqui quanto o cliente paga;
 * a cobrança, os relatórios e a nota leem o que ficou gravado.
 *
 * - `prepare`: fora de transação. Lê empresa, regra e cliente, calcula e devolve os valores com o hash. Não grava.
 * - `commit`: na transação de quem grava a venda, sem abrir outra conexão. Confere que a venda travada agora é a mesma que foi preparada.
 * - A venda com produto e serviço tem uma nota de cada: os documentos são compostos separados e gravados juntos, numa composição só.
 */
import { createHash } from 'node:crypto';

import { sumCents } from '../../../../shared/src/money.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { FISCAL_ENGINE_VERSION } from '../tax-engine/calculation.types.js';
import { stalePrice } from './composition-input.js';
import { PriceCompositionError } from './composition.types.js';

import type { PriceTaxMode, SaleTaxSplit } from '../../../../shared/src/price-tax.js';
import type { FiscalPreviewRequest, FiscalPreviewScope, FiscalPreviewService } from '../tax-engine/preview.service.js';
import type { CompositionOrigin, CompositionOriginRef, PriceCompositionRepository, RecordedLine } from './composition.repository.js';
import type { NoEffectReason, PriceComposition } from './composition.types.js';

const HASH_INFO = 'dz23:price-composition:v1';

/** Um documento da venda (NF-e dos produtos, NFS-e dos serviços), com os valores combinados. */
export type CompositionDocument = Omit<FiscalPreviewRequest, 'price'>;

export interface CompositionRequest {
  mode: PriceTaxMode;
  /** De 1 a 2: a venda mista tem os dois. Mesmo estabelecimento e mesma data do fato. */
  documents: readonly CompositionDocument[];
}

export interface PreparedComposition {
  mode: PriceTaxMode;
  establishmentId: string;
  factDate: string;
  knownAt: Date;
  engineVersion: string;
  rules: Array<{ id: string; version: number }>;
  lines: RecordedLine[];
  netCents: number;
  cbsCents: number;
  ibsCents: number;
  otherOnTopCents: number;
  payableCents: number;
  unadjustedCents: number;
  /** O que entrou na conta, sem nome, documento nem descrição. */
  input: Record<string, unknown>;
  /** Muda quando muda qualquer valor, regra ou dado que entrou na conta. É o que a tela devolve ao confirmar. */
  compositionHash: string;
}

export type PreparedPrice = { kind: 'sem_efeito'; reason: NoEffectReason } | { kind: 'composta'; value: PreparedComposition };

const invalid = () => new PriceCompositionError('PRICE_COMPOSITION_DOCUMENTS_INVALID');

/** O que a pessoa combinou, no formato que vai para o banco. Descrição de item é texto livre: fica de fora. */
function agreedInput(request: CompositionRequest): Record<string, unknown> {
  return { mode: request.mode, documents: request.documents.map(({ model, purpose, factDate, establishmentId, draft }) => ({
    model, purpose, factDate, establishmentId: establishmentId.toLowerCase(),
    draft: { operationRuleId: draft.operationRuleId, recipient: draft.recipient, header: draft.header, items: draft.items.map(({ description: _description, ...item }) => item) },
  })) };
}

export class PriceCompositionService<Tx> {
  constructor(private readonly deps: { preview: Pick<FiscalPreviewService, 'composePrice'>; repository: PriceCompositionRepository<Tx> }) {}

  /** `expectedHash`: o hash que a pessoa viu na tela. Diferente do de agora → 409 com os dois valores. */
  async prepare(scope: FiscalPreviewScope, request: CompositionRequest, expected?: { hash: string; payableCents: number }): Promise<PreparedPrice> {
    const [first] = request.documents;
    if (!first || request.documents.length > 2 || request.documents.some((document) => document.purpose !== 'normal' || document.factDate !== first.factDate
      || document.establishmentId.toLowerCase() !== first.establishmentId.toLowerCase())) throw invalid();
    // O instante das regras é o da primeira conta e vale para a venda inteira.
    const { price, knownAt } = await this.deps.preview.composePrice(scope, first, { mode: request.mode });
    const compose = async (document: CompositionDocument, always: boolean) => (await this.deps.preview.composePrice(scope, document, { mode: request.mode, knownAt, always })).price;
    let composed: PriceComposition[] = [price, ...(await Promise.all(request.documents.slice(1).map((document) => compose(document, false))))];
    const charged = composed.find((entry) => entry.kind === 'composta');
    if (!charged) return this.unchanged(composed[0] as Extract<PriceComposition, { kind: 'sem_efeito' }>, request, expected);
    // Uma nota da venda cobra por fora e a outra não: a composição leva as duas, para o total ser o da venda inteira.
    composed = await Promise.all(composed.map((entry, index) => (entry.kind === 'composta' ? entry : compose(request.documents[index]!, true))));
    const values = composed.map((entry) => (entry as Extract<PriceComposition, { kind: 'composta' }>).value);
    const lines = values.flatMap((value, index) => value.lines.map((line) => ({
      ...line, itemId: request.documents[index]!.draft.items[line.lineIndex]!.itemId, documentModel: request.documents[index]!.model,
    }))).map((line, lineIndex): RecordedLine => ({ ...line, lineIndex }));
    const rules = new Map(values.flatMap((value) => value.rules).map(({ id, version }) => [`${id}@${version}`, { id, version }] as const));
    const total = (pick: (value: (typeof values)[number]) => number) => sumCents(values.map(pick));
    const mode = charged.value.mode;
    const input = agreedInput(request);
    const value: Omit<PreparedComposition, 'compositionHash'> = {
      mode, establishmentId: first.establishmentId.toLowerCase(), factDate: first.factDate, knownAt,
      engineVersion: values.find((entry) => entry.engineVersion !== FISCAL_ENGINE_VERSION)?.engineVersion ?? FISCAL_ENGINE_VERSION,
      rules: [...rules.values()], lines, input,
      netCents: total((entry) => entry.netCents), cbsCents: total((entry) => entry.cbsCents), ibsCents: total((entry) => entry.ibsCents),
      otherOnTopCents: total((entry) => entry.otherOnTopCents ?? 0), payableCents: total((entry) => entry.payableCents), unadjustedCents: total((entry) => entry.unadjustedCents),
    };
    const { knownAt: _knownAt, ...hashed } = value;
    const compositionHash = createHash('sha256').update(canonicalJson({ info: HASH_INFO, ...hashed }), 'utf8').digest('hex');
    if (expected && expected.hash !== compositionHash) throw stalePrice(expected.payableCents, value.payableCents);
    return { kind: 'composta', value: { ...value, compositionHash } };
  }

  /**
   * Grava na transação de quem confirma. `current` é o pedido montado com a venda já travada: se ele não é o que foi preparado, a venda mudou no
   * meio do caminho e nada é gravado.
   */
  async commit(tx: Tx, scope: FiscalPreviewScope, prepared: PreparedComposition, origin: CompositionOrigin, current: CompositionRequest, createdBy: string): Promise<SaleTaxSplit> {
    if (canonicalJson(agreedInput(current)) !== canonicalJson(prepared.input)) throw new PriceCompositionError('PRICE_COMPOSITION_STALE', 'a venda mudou depois da conta');
    const { mode, factDate, knownAt, establishmentId, compositionHash, engineVersion, rules, input, lines } = prepared;
    return (await this.deps.repository.record(tx, scope, origin, { mode, factDate, knownAt, establishmentId, compositionHash, engineVersion, rules, input, lines, createdBy })).split;
  }

  /** Composição gravada da origem; `null` = nada é cobrado por fora naquela operação. */
  find(tx: Tx, scope: FiscalPreviewScope, origin: CompositionOriginRef): Promise<SaleTaxSplit | null> {
    return this.deps.repository.find(tx, scope, origin);
  }

  private unchanged(entry: Extract<PriceComposition, { kind: 'sem_efeito' }>, request: CompositionRequest, expected?: { hash: string; payableCents: number }): PreparedPrice {
    // A tela mostrou imposto por fora e agora não há: a pessoa confere de novo, mesmo que seja para pagar menos.
    if (expected) throw new PriceCompositionError('PRICE_COMPOSITION_STALE', `a regra de ${request.documents[0]!.factDate.split('-').reverse().join('/')} não cobra mais imposto por fora`);
    return entry;
  }
}
