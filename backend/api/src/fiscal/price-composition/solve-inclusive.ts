/**
 * R27-A2 (plano, seções 4.1 a 4.3): do valor combinado ao valor sem imposto e ao que o cliente paga.
 *
 * - "sem": valor sem imposto = combinado; paga = combinado + tributos por fora. Fecha sempre.
 * - "inclui": procura o valor sem imposto cujo total com os tributos dá o combinado. Dividir o preço por um fator erra o
 *   centavo (ICMS, ISS e redução mudam o divisor): a pergunta é sempre feita ao motor, na linha, nunca no total da venda.
 *
 * O TOTAL NEM SEMPRE CRESCE com o valor sem imposto. Com UM imposto fora da base (ICMS ou ISS), cresce. Com dois ou mais
 * (ICMS + FCP, DIFAL), os dois podem subir no mesmo centavo: a base desce, e a CBS e os dois IBS descem junto. Exemplo real:
 * ICMS 7 % + DIFAL 13,5 % + FCP 2 %, de 167,74 para 167,75 sem imposto o total cai de 181,40 para 181,39. Por isso a busca
 * binária acha UM ponto de virada e os vizinhos dele são conferidos (`NEIGHBOURS`).
 *
 * Puro: sem banco, sem relógio, sem ano. Quem decide se há efeito é a regra vigente na data do fato.
 */

import { PPM } from '../../../../shared/src/fiscal-math.js';
import { calculateTaxes, RULE_EFFECT_TAGS } from '../tax-engine/index.js';
import { ADJUSTABLE_TAXES, OTHER_ON_TOP_TAXES, PriceCompositionError } from './composition.types.js';
import { splitNet } from './split-components.js';

import type { FiscalProfileVersion } from '../profile/fiscal-profile.types.js';
import type { FiscalCodeStatus, TaxCalculationInput, TaxCalculationItemResult, TaxEngineDependencies } from '../tax-engine/index.js';
import type { ResolveOutcome, TaxRule } from '../tax-rules/tax-rule.types.js';
import type { AdjustableTax, ComposedAmounts, ComposedLine, EvaluateLine, EvaluateLines, LineTaxes, NoEffectReason, OtherOnTopTax, PriceComposition, PriceTaxMode, ResiduePolicy, SolvedLine, TaxPiece } from './composition.types.js';

const PPM_BIG = BigInt(PPM);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Vizinhos conferidos de cada lado do ponto de virada. O total só desce por arredondamento: cada tributo por fora perde no
 * máximo 1 centavo e a base perde no máximo 1 por imposto excluído, enquanto o valor sem imposto sobe 1 por passo. Com os
 * três tributos da Reforma e até seis impostos fora da base, a queda acumulada fica abaixo de 6; 8 dá folga para IPI e ST.
 */
const NEIGHBOURS = 8n;

const fail = (code: ConstructorParameters<typeof PriceCompositionError>[0], detail?: string) => new PriceCompositionError(code, detail);

function safeCents(value: number): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw fail('PRICE_COMPOSITION_AMOUNT_INVALID');
  return BigInt(value);
}

function toCents(value: bigint): number {
  if (value < 0n || value > MAX_SAFE) throw fail('PRICE_COMPOSITION_AMOUNT_INVALID');
  return Number(value);
}

/* ------------------------------------------------------------------------------------------------
 * Uma linha
 * ---------------------------------------------------------------------------------------------- */

const NO_TAX: TaxPiece = { baseCents: 0, ratePpm: 0, amountCents: 0 };
const noTaxes = (): LineTaxes => ({ cbs: { ...NO_TAX }, ibs_uf: { ...NO_TAX }, ibs_mun: { ...NO_TAX } });

/** Quanto falta (+) ou sobra (−) no tributo arredondado em relação a base × alíquota, em milionésimos de centavo. */
const shortfall = (piece: TaxPiece) => BigInt(piece.baseCents) * BigInt(piece.ratePpm) - BigInt(piece.amountCents) * PPM_BIG;

/** CBS e IBS da linha, conferindo a resposta do motor. É o que o preço "inclui" tem dentro. */
function reformOf(taxes: LineTaxes): bigint {
  let total = 0n;
  for (const kind of ADJUSTABLE_TAXES) {
    const piece = taxes[kind];
    const ok = [piece.baseCents, piece.ratePpm, piece.amountCents].every((value) => Number.isSafeInteger(value) && value >= 0) && piece.ratePpm <= PPM;
    if (!ok) throw fail('PRICE_COMPOSITION_ENGINE_INVALID', kind);
    const difference = shortfall(piece) * 2n;
    if (difference > PPM_BIG || difference < -PPM_BIG) throw fail('PRICE_COMPOSITION_ENGINE_INVALID', kind);
    total += BigInt(piece.amountCents);
  }
  return total;
}

/** IPI e ICMS-ST: somam por cima do combinado nos dois modos. */
function othersOf(taxes: LineTaxes): bigint {
  let total = 0n;
  for (const piece of taxes.otherOnTop ?? []) {
    if (!Number.isSafeInteger(piece.amountCents) || piece.amountCents < 0) throw fail('PRICE_COMPOSITION_ENGINE_INVALID', piece.taxKind);
    total += BigInt(piece.amountCents);
  }
  return total;
}

/** Quem faz as perguntas ao motor: devolve o valor sem imposto a avaliar e recebe os tributos. */
type LineSolver = Generator<number, SolvedLine, LineTaxes>;

const zeroLine = (): SolvedLine => ({ agreedCents: 0, netCents: 0, taxes: noTaxes(), adjusted: [], payableCents: 0, unadjustedCents: 0 });

function* onTopSolver(agreedCents: number): LineSolver {
  const agreed = safeCents(agreedCents);
  if (agreed === 0n) return zeroLine();
  const taxes = yield agreedCents;
  return { agreedCents, netCents: agreedCents, taxes, adjusted: [], payableCents: toCents(agreed + reformOf(taxes) + othersOf(taxes)), unadjustedCents: 0 };
}

function* inclusiveSolver(agreedCents: number, residue: ResiduePolicy): LineSolver {
  const agreed = safeCents(agreedCents);
  if (agreed === 0n) return zeroLine();

  const asked = new Map<bigint, { taxes: LineTaxes; total: bigint }>([[0n, { taxes: noTaxes(), total: 0n }]]);
  function* totalAt(net: bigint): Generator<number, bigint, LineTaxes> {
    let known = asked.get(net);
    if (!known) {
      const taxes = yield Number(net);
      known = { taxes, total: net + reformOf(taxes) };
      asked.set(net, known);
    }
    return known.total;
  }

  // Ponto de virada: total(low) ≤ combinado < total(low + 1). O total nunca é menor que o valor sem imposto, então
  // `agreed + 1` passa sempre. O primeiro palpite é proporcional; dali o passo dobra até cercar, e depois é bissecção.
  let low = 0n;
  let high = agreed + 1n;
  let step = 1n;
  let probe = agreed;
  let first = true;
  while (high - low > 1n) {
    const total = yield* totalAt(probe);
    if (total === agreed) {
      low = probe;
      break;
    }
    if (total < agreed) low = probe;
    else high = probe;
    if (first) {
      first = false;
      probe = agreed * agreed / total;
    } else {
      probe = high - low <= 2n * step ? low + (high - low) / 2n : total < agreed ? low + step : high - step;
      step *= 2n;
    }
    if (probe <= low || probe >= high) probe = low + (high - low) / 2n;
  }

  // Menor sobra; no empate, o maior valor sem imposto. Para jogar o centavo nos tributos, só conta quem é ponto de virada
  // (ou fecha exato): é o que garante que ele cabe sem passar de 1 centavo do valor exato.
  let best = low;
  const exact = (yield* totalAt(low)) === agreed;
  const from = exact ? low : low > NEIGHBOURS ? low - NEIGHBOURS : 0n;
  const to = low + NEIGHBOURS + 1n < agreed ? low + NEIGHBOURS + 1n : agreed;
  for (let net = from; net <= to; net += 1n) {
    const total = yield* totalAt(net);
    if (total > agreed || total < asked.get(best)!.total) continue;
    if (total === agreed || residue === 'desconta' || net === agreed || (yield* totalAt(net + 1n)) > agreed) best = net;
  }
  return close(agreedCents, best, asked.get(best)!, residue);
}

/** Fecha o centavo que falta: nos tributos (no máximo 1 em cada, começando por quem mais perdeu no arredondamento) ou fora. */
function close(agreedCents: number, net: bigint, found: { taxes: LineTaxes; total: bigint }, residue: ResiduePolicy): SolvedLine {
  const missing = Number(BigInt(agreedCents) - found.total);
  const others = othersOf(found.taxes);
  const line = { agreedCents, netCents: Number(net), taxes: found.taxes };
  if (residue === 'desconta') {
    if (missing > ADJUSTABLE_TAXES.length) throw fail('PRICE_COMPOSITION_NOT_CLOSABLE');
    return { ...line, adjusted: [], payableCents: toCents(found.total + others), unadjustedCents: missing };
  }
  const payableCents = toCents(BigInt(agreedCents) + others);
  if (missing === 0) return { ...line, adjusted: [], payableCents, unadjustedCents: 0 };
  // `sort` é estável: no empate fica a ordem CBS, IBS da UF, IBS do município.
  const candidates = ADJUSTABLE_TAXES.map((kind) => ({ kind, short: shortfall(found.taxes[kind]) }))
    .filter(({ kind, short }) => found.taxes[kind].ratePpm > 0 && short >= 0n)
    .sort((a, b) => (a.short === b.short ? 0 : a.short > b.short ? -1 : 1));
  if (candidates.length < missing) throw fail('PRICE_COMPOSITION_NOT_CLOSABLE');
  const chosen = new Set<AdjustableTax>(candidates.slice(0, missing).map(({ kind }) => kind));
  const adjusted = ADJUSTABLE_TAXES.filter((kind) => chosen.has(kind));
  const taxes = { ...found.taxes };
  for (const kind of adjusted) taxes[kind] = { ...taxes[kind], amountCents: taxes[kind].amountCents + 1 };
  return { ...line, taxes, adjusted, payableCents, unadjustedCents: 0 };
}

function run(solver: LineSolver, evaluate: EvaluateLine): SolvedLine {
  let state = solver.next();
  while (!state.done) state = solver.next(evaluate(state.value));
  return state.value;
}

/** Preço com CBS e IBS dentro: o cliente paga `agreedCents` (ou até 3 centavos a menos, com `desconta`) mais IPI e ICMS-ST, se houver. */
export function solveInclusive(agreedCents: number, evaluate: EvaluateLine, residue: ResiduePolicy): SolvedLine {
  return run(inclusiveSolver(agreedCents, residue), evaluate);
}

/** Preço sem imposto: os tributos somam por cima do combinado. */
export function solveOnTop(agreedCents: number, evaluate: EvaluateLine): SolvedLine {
  return run(onTopSolver(agreedCents), evaluate);
}

/** Várias linhas em lote: cada chamada ao motor leva só as linhas que ainda têm pergunta. Mesmo resultado que uma a uma. */
export async function solveLines(agreedCents: readonly number[], evaluate: EvaluateLines, options: { mode: PriceTaxMode; residue: ResiduePolicy }): Promise<SolvedLine[]> {
  const solvers = agreedCents.map((value) => (options.mode === 'sem' ? onTopSolver(value) : inclusiveSolver(value, options.residue)));
  const solved: SolvedLine[] = [];
  let open: Array<{ index: number; netCents: number }> = [];
  const advance = (index: number, state: IteratorResult<number, SolvedLine>, next: typeof open) => {
    if (state.done) solved[index] = state.value;
    else next.push({ index, netCents: state.value });
  };
  solvers.forEach((solver, index) => advance(index, solver.next(), open));
  while (open.length > 0) {
    const answers = await evaluate(open);
    if (answers.length !== open.length) throw fail('PRICE_COMPOSITION_ENGINE_INVALID');
    const next: typeof open = [];
    open.forEach(({ index }, position) => advance(index, solvers[index]!.next(answers[position]!), next));
    open = next;
  }
  return solved;
}

/* ------------------------------------------------------------------------------------------------
 * O motor
 * ---------------------------------------------------------------------------------------------- */

const REFORM_KINDS: ReadonlySet<string> = new Set(ADJUSTABLE_TAXES);

const KNOWN_EFFECT_TAGS: ReadonlySet<string> = new Set(Object.values(RULE_EFFECT_TAGS));

/**
 * A regra vigente na data do fato cobra CBS ou IBS nesta venda? Decide pela regra (alíquota e etiqueta `efeito:*`), nunca
 * pela data. Todas sem alíquota → apurado fora da nota (guia única ou MEI). Todas só destaque → informativa. Na dúvida, recusa.
 * Quem é do Simples e paga por fora consulta a regra da guia única e depois a geral (`reform-extension.ts`): vale a geral.
 */
export function compositionEffect(profile: Pick<FiscalProfileVersion, 'regime' | 'ibsCbsRegime'>,
  seen: ReadonlyArray<Pick<TaxRule, 'id' | 'version' | 'taxKind' | 'ratePpm' | 'scenarios' | 'source'>>): { kind: 'com_efeito' } | { kind: 'sem_efeito'; reason: NoEffectReason } {
  const unknown = (detail: string) => fail('PRICE_COMPOSITION_EFFECT_UNKNOWN', detail);
  const general = profile.ibsCbsRegime === 'simples_hibrido' ? seen.filter((rule) => !rule.scenarios.includes(RULE_EFFECT_TAGS.singleGuide)) : seen;
  const rules = general.length > 0 ? general : seen;
  if (rules.length === 0) throw unknown('nenhuma regra de CBS ou IBS consultada');
  for (const rule of rules) {
    const label = `${rule.id}@v${rule.version}`;
    if (rule.source.status === 'pendente_fonte') throw unknown(`regra ${label} sem fonte oficial`);
    if (rule.scenarios.some((tag) => tag.startsWith('efeito:') && !KNOWN_EFFECT_TAGS.has(tag))) throw unknown(`regra ${label} com efeito desconhecido`);
    if (rule.scenarios.includes(RULE_EFFECT_TAGS.singleGuide) && profile.ibsCbsRegime === 'simples_hibrido') {
      throw unknown(`regra ${label} é da guia única, mas a empresa optou por CBS e IBS por fora`);
    }
  }
  const withRate = rules.filter((rule) => rule.ratePpm !== null);
  if (withRate.some((rule) => !rule.scenarios.includes(RULE_EFFECT_TAGS.informative))) return { kind: 'com_efeito' };
  if (withRate.length > 0) return { kind: 'sem_efeito', reason: 'regra_so_informativa' };
  if (profile.regime === 'mei') return { kind: 'sem_efeito', reason: 'mei' };
  if (profile.regime === 'simples_nacional' || profile.regime === 'simples_excesso_sublimite') return { kind: 'sem_efeito', reason: 'guia_unica' };
  throw unknown(`regra sem alíquota no regime ${profile.regime}`);
}

/**
 * As mesmas dependências do motor, lembrando cada regra e cada código já buscado (a busca do preço repete a pergunta) e
 * guardando as regras de CBS e IBS que valeram. Não muda resposta nenhuma.
 */
export function observeRules(dependencies: TaxEngineDependencies): { dependencies: TaxEngineDependencies; onTopRules: () => TaxRule[] } {
  const rules = new Map<string, Promise<ResolveOutcome>>();
  const codes = new Map<string, Promise<FiscalCodeStatus>>();
  const seen = new Map<string, TaxRule>();
  const remember = <T>(memory: Map<string, Promise<T>>, key: string, load: () => Promise<T> | T): Promise<T> => {
    let value = memory.get(key);
    if (!value) {
      value = (async () => load())();
      memory.set(key, value);
    }
    return value;
  };
  return {
    dependencies: {
      ...dependencies,
      resolve: async (query) => {
        const outcome = await remember(rules, JSON.stringify([query.taxKind, query.factDate, query.knownAt.getTime(), query.match, query.jurisdiction ?? null]), () => dependencies.resolve(query));
        if (outcome.ok && REFORM_KINDS.has(outcome.rule.taxKind)) seen.set(`${outcome.rule.id}@${outcome.rule.version}`, outcome.rule);
        return outcome;
      },
      codes: (type, code, factDate) => remember(codes, `${type}|${code}|${factDate}`, () => dependencies.codes(type, code, factDate)),
    },
    onTopRules: () => [...seen.values()],
  };
}

/** Tributos por fora do item como o motor calculou. Linha informativa é só destaque: não soma. */
function lineTaxesOf(item: TaxCalculationItemResult, otherOnTop: 'recusa' | 'soma'): LineTaxes {
  const taxes = noTaxes();
  const others: Array<{ taxKind: OtherOnTopTax; amountCents: number }> = [];
  for (const line of item.taxes) {
    if (line.informative) continue;
    if (REFORM_KINDS.has(line.taxKind)) {
      taxes[line.taxKind as AdjustableTax] = { baseCents: line.baseCents, ratePpm: line.ratePpm, amountCents: line.amountCents };
    } else if (line.amountCents === 0) continue;
    else if (line.taxKind === 'is') throw fail('PRICE_COMPOSITION_SELECTIVE_TAX_UNSUPPORTED', `item ${item.itemId}`);
    else if ((OTHER_ON_TOP_TAXES as readonly string[]).includes(line.taxKind)) {
      if (otherOnTop === 'recusa') throw fail('PRICE_COMPOSITION_OTHER_ON_TOP_NOT_ENABLED', `item ${item.itemId}`);
      others.push({ taxKind: line.taxKind as OtherOnTopTax, amountCents: line.amountCents });
    }
  }
  return others.length > 0 ? { ...taxes, otherOnTop: others } : taxes;
}

/** NFS-e: a SEFIN calcula os tributos e não aceita o centavo; nos outros modelos ele vai para o tributo (plano, 4.3). */
export const residueFor = (documentType: TaxCalculationInput['documentType']): ResiduePolicy => (documentType === 'nfse' ? 'desconta' : 'tributo');

export interface ComposePriceOptions {
  mode: PriceTaxMode;
  /**
   * R-27-06: somar também IPI e ICMS-ST no que o cliente paga, por cima do combinado nos dois modos. O serviço (`composition.service.ts`)
   * soma sempre; a conta pura, sem o pedido, recusa em vez de esconder.
   */
  otherOnTop?: 'recusa' | 'soma';
  /** Responde com valores mesmo sem tributo por fora (a outra nota da mesma venda tem). */
  always?: boolean;
}

/**
 * Compõe o preço de uma venda. `input` é o insumo de sempre do motor, com os valores COMBINADOS (preço, desconto, frete).
 * A primeira conta é a de hoje, sem mudar nada; se a regra vigente não cobra tributo por fora, a resposta é `sem_efeito`.
 */
export async function composePrice(input: TaxCalculationInput, dependencies: TaxEngineDependencies, options: ComposePriceOptions): Promise<PriceComposition> {
  const { otherOnTop = 'recusa' } = options;
  const residue = residueFor(input.documentType);
  const engine = observeRules(dependencies);
  const today = await calculateTaxes(input, engine.dependencies);

  const effect = compositionEffect(input.emitter.profile, engine.onTopRules());
  const hasOthers = otherOnTop === 'soma' && OTHER_ON_TOP_TAXES.some((kind) => today.items.some((item) => item.taxes.some((line) => line.taxKind === kind && !line.informative && line.amountCents > 0)));
  if (effect.kind === 'sem_efeito' && !hasOthers && !options.always) return effect;
  // O modo é sobre CBS e IBS. Sem eles, IPI e ICMS-ST somam por cima do combinado, como na nota de sempre.
  const mode = effect.kind === 'sem_efeito' ? 'sem' : options.mode;

  // Valor combinado de cada linha, com o rateio que o motor já fez.
  const parts = today.items.map((item, index) => ({
    productCents: item.grossCents,
    discountCents: input.items[index]!.discountCents + item.allocated.discountCents,
    freightCents: item.allocated.freightCents,
    insuranceCents: item.allocated.insuranceCents,
    otherCents: item.allocated.otherCents,
  }));
  const agreed = parts.map((part) => toCents(BigInt(part.productCents) - BigInt(part.discountCents) + BigInt(part.freightCents) + BigInt(part.insuranceCents) + BigInt(part.otherCents)));

  // O motor com outro valor na linha: a linha inteira vira um item só, sem rateio. Base de ICMS, ISS, IPI, CBS e IBS usa a
  // soma das partes, então dá o mesmo imposto que a nota com as partes separadas. A retenção não entra no preço.
  const { serviceCityIbge } = input.header;
  const header = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...(serviceCityIbge !== undefined ? { serviceCityIbge } : {}) };
  const evaluate: EvaluateLines = async (requests) => {
    if (requests.every(({ index, netCents }) => netCents === agreed[index])) return requests.map(({ index }) => lineTaxesOf(today.items[index]!, otherOnTop));
    const items = requests.map(({ index, netCents }) => ({ ...input.items[index]!, quantity: '1', unitCents: netCents, discountCents: 0 }));
    return (await calculateTaxes({ ...input, header, items }, engine.dependencies)).items.map((item) => lineTaxesOf(item, otherOnTop));
  };
  const solved = await solveLines(agreed, evaluate, { mode, residue });

  const lines = solved.map((line, lineIndex): ComposedLine => ({
    lineIndex,
    agreedCents: line.agreedCents,
    net: splitNet({ netCents: line.netCents, agreedCents: line.agreedCents, ...parts[lineIndex]! }),
    taxes: { cbsCents: line.taxes.cbs.amountCents, ibsUfCents: line.taxes.ibs_uf.amountCents, ibsMunCents: line.taxes.ibs_mun.amountCents },
    adjusted: line.adjusted,
    payableCents: line.payableCents,
    unadjustedCents: line.unadjustedCents,
    ...(line.taxes.otherOnTop ? { otherOnTop: line.taxes.otherOnTop } : {}),
  }));
  const total = (pick: (line: ComposedLine) => number) => toCents(lines.reduce((sum, line) => sum + BigInt(pick(line)), 0n));
  const othersOf = (line: ComposedLine) => (line.otherOnTop ?? []).reduce((sum, piece) => sum + piece.amountCents, 0);
  const value: ComposedAmounts = {
    mode, residue, lines,
    payableCents: total((line) => line.payableCents),
    netCents: total((line) => line.net.totalCents),
    cbsCents: total((line) => line.taxes.cbsCents),
    ibsCents: total((line) => line.taxes.ibsUfCents + line.taxes.ibsMunCents),
    unadjustedCents: total((line) => line.unadjustedCents),
    ...(lines.some((line) => line.otherOnTop) ? { otherOnTopCents: total(othersOf) } : {}),
    rules: today.rules,
    engineVersion: today.engineVersion,
  };
  return { kind: 'composta', value };
}
