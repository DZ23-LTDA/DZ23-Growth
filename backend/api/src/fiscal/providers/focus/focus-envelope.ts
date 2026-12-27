/**
 * F4-FOCUS-PONTE: leitor do envelope do contrato v2 (`{ calculo, dhEmi, emitente, documento }`, o MESMO corpo que os
 * compositores do DZ23 montam para o `open_notas_br` — M1 CT-e, M3 MDF-e, M4 DC-e...) para os tradutores da Focus NFe
 * (`focus/models/*`). É o lado da Focus da junção "trocar de emissor é só configuração": o compositor não muda, o
 * adaptador traduz.
 *
 * Regras:
 *  - lista FECHADA: todo campo do envelope tem de ser lido (ou descartado com motivo, `skip`) pelo tradutor; sobrou campo
 *    → `FOCUS_PAYLOAD_UNMAPPED` com o caminho (nada é enviado com dado do DZ23 caindo calado);
 *  - unidades do contrato (ONB-011): `*_cents` inteiro → decimal com ponto e 2 casas (`centsToDecimalString`, o ÚNICO
 *    ponto de conversão); `*_ppm` → percentual com 4 casas; `*_dec` → o texto decimal como veio;
 *  - `calculo` (id do snapshot do DZ23), `substitui_referencia` (a Focus não tem o conceito; cada referência é uma nota) e
 *    `conferencia_dz23` (nunca vai a provedor) não seguem para a Focus.
 * Função pura: sem relógio, sem rede.
 */
import { centsToDecimalString, ppmToPercentString } from '../../../../../shared/src/fiscal-math.js';
import { assertSafeCents } from '../../../../../shared/src/money.js';
import { FocusPayloadError } from './focus-payload.mapper.js';

import type { DocumentKind, ProviderDocument } from '../fiscal-provider.port.js';

/** O que o tradutor pode pedir além do envelope (fontes do servidor, nunca do navegador). */
export interface FocusTranslationContext {
  /** Nome oficial do município pelo código IBGE (tabela oficial do DZ23); `null` = fora da tabela. */
  cityName(cityIbge: string): Promise<string | null>;
  /** RNTRC do emitente guardado (cifrado) na conexão da Focus da empresa; `null` = não cadastrado. */
  rntrc: string | null;
}

/** Envelope → corpo JSON da Focus para o modelo. Lança `FocusPayloadError` (nunca envia corpo incompleto). */
export type FocusEnvelopeTranslator = (envelope: FocusEnvelope, ctx: FocusTranslationContext) => Promise<Record<string, unknown>>;

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['calculo', 'dhEmi', 'emitente', 'documento', 'substitui_referencia', 'conferencia_dz23']);
/** Campos do envelope que não vão à Focus (ver cabeçalho). */
const NOT_SENT: readonly string[] = ['calculo', 'substitui_referencia', 'conferencia_dz23'];
const DECIMAL_TEXT = /^\d{1,15}(?:\.\d{1,10})?$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** O documento é um envelope do contrato v2 (e não o formato próprio da Focus, `FocusDocumentInput`)? */
export function isContractEnvelope(doc: unknown): doc is ProviderDocument {
  return isRecord(doc) && isRecord(doc.documento) && isRecord(doc.emitente) && typeof doc.dhEmi === 'string';
}

function fail(field: string, message: string): never {
  throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `${message} (campo ${field}).`, field);
}

function split(path: string): string[] {
  return path === '' ? [] : path.split('.');
}

/** Leitor posicionado num ponto do envelope; marca o que foi lido para a conferência final (`finish`). */
export class FocusEnvelopeReader {
  constructor(
    private readonly root: Record<string, unknown>,
    private readonly base: readonly string[],
    private readonly consumed: Set<string>,
  ) {}

  /** Caminho absoluto deste leitor (ex.: `documento.det.0`). */
  get path(): string {
    return this.base.join('.');
  }

  private absolute(path: string): string[] {
    return [...this.base, ...split(path)];
  }

  private resolve(segments: readonly string[]): unknown {
    let current: unknown = this.root;
    for (const segment of segments) {
      if (Array.isArray(current) && /^\d+$/u.test(segment)) current = current[Number(segment)];
      else if (isRecord(current)) current = current[segment];
      else return undefined;
    }
    return current;
  }

  private mark(segments: readonly string[]): void {
    this.consumed.add(segments.join('.'));
  }

  /** Valor cru no caminho (não marca como lido). */
  peek(path = ''): unknown {
    return this.resolve(this.absolute(path));
  }

  has(path: string): boolean {
    const value = this.peek(path);
    return value !== undefined && value !== null && value !== '';
  }

  /** Sub-objeto (`null` se ausente). */
  child(path: string): FocusEnvelopeReader | null {
    const segments = this.absolute(path);
    const value = this.resolve(segments);
    if (value === undefined || value === null) return null;
    if (!isRecord(value)) fail(segments.join('.'), 'Grupo do documento fora do formato (esperado um objeto)');
    return new FocusEnvelopeReader(this.root, segments, this.consumed);
  }

  /** Lista de objetos (um objeto sozinho vale como lista de um). Ausente → []. */
  items(path: string): FocusEnvelopeReader[] {
    const segments = this.absolute(path);
    const value = this.resolve(segments);
    if (value === undefined || value === null) return [];
    if (isRecord(value)) return [new FocusEnvelopeReader(this.root, segments, this.consumed)];
    if (!Array.isArray(value)) fail(segments.join('.'), 'Lista do documento fora do formato');
    return value.map((item, index) => {
      if (!isRecord(item)) fail(`${segments.join('.')}.${index}`, 'Item da lista fora do formato (esperado um objeto)');
      return new FocusEnvelopeReader(this.root, [...segments, String(index)], this.consumed);
    });
  }

  /** Lista de textos (ex.: `nAver`). Ausente → []. */
  texts(path: string): string[] {
    const segments = this.absolute(path);
    const value = this.resolve(segments);
    if (value === undefined || value === null) return [];
    const list = Array.isArray(value) ? value : [value];
    const out = list.map((item, index) => {
      if (typeof item !== 'string' || item.trim() === '') fail(`${segments.join('.')}.${index}`, 'Texto obrigatório ausente');
      return item.trim();
    });
    this.mark(segments);
    return out;
  }

  /** Texto (número inteiro também vira texto). `required` falta → erro com o campo. */
  text(path: string, options: { required?: boolean; max?: number } = {}): string | undefined {
    const segments = this.absolute(path);
    const value = this.resolve(segments);
    const field = segments.join('.');
    if (value === undefined || value === null || value === '') {
      if (options.required) fail(field, 'Campo obrigatório ausente');
      if (value === '') this.mark(segments);
      return undefined;
    }
    let out: string;
    if (typeof value === 'string') out = value.trim();
    else if (typeof value === 'number' && Number.isSafeInteger(value)) out = String(value);
    else return fail(field, 'Texto fora do formato');
    if (out === '') {
      if (options.required) fail(field, 'Campo obrigatório ausente');
      this.mark(segments);
      return undefined;
    }
    if (options.max !== undefined && out.length > options.max) fail(field, `Texto maior que ${options.max} caracteres`);
    this.mark(segments);
    return out;
  }

  /** `*_cents` (inteiro ≥ 0) → "1234.56". */
  cents(path: string, options: { required?: boolean } = {}): string | undefined {
    const segments = this.absolute(path);
    const field = segments.join('.');
    if (!field.endsWith('_cents')) fail(field, 'Valor em dinheiro sem o sufixo _cents');
    const value = this.resolve(segments);
    if (value === undefined || value === null) {
      if (options.required) fail(field, 'Valor obrigatório ausente');
      return undefined;
    }
    try {
      assertSafeCents(value as number, field);
    } catch {
      fail(field, 'Valor em centavos inválido');
    }
    if ((value as number) < 0) fail(field, 'Valor negativo não vai para a nota');
    this.mark(segments);
    return centsToDecimalString(value as number);
  }

  /** `*_ppm` (0..1.000.000; MVA até 10.000.000) → "18.0000". */
  ppm(path: string, options: { required?: boolean } = {}): string | undefined {
    const segments = this.absolute(path);
    const field = segments.join('.');
    if (!field.endsWith('_ppm')) fail(field, 'Alíquota sem o sufixo _ppm');
    const value = this.resolve(segments);
    if (value === undefined || value === null) {
      if (options.required) fail(field, 'Alíquota obrigatória ausente');
      return undefined;
    }
    let out: string;
    try {
      out = ppmToPercentString(value as number);
    } catch {
      return fail(field, 'Alíquota em ppm inválida');
    }
    this.mark(segments);
    return out;
  }

  /** `*_dec` (texto decimal com ponto) → o mesmo texto. */
  dec(path: string, options: { required?: boolean } = {}): string | undefined {
    const segments = this.absolute(path);
    const field = segments.join('.');
    if (!field.endsWith('_dec')) fail(field, 'Quantidade sem o sufixo _dec');
    const value = this.resolve(segments);
    if (value === undefined || value === null) {
      if (options.required) fail(field, 'Quantidade obrigatória ausente');
      return undefined;
    }
    if (typeof value !== 'string' || !DECIMAL_TEXT.test(value)) fail(field, 'Quantidade decimal fora do formato (ponto, sem milhar)');
    this.mark(segments);
    return value;
  }

  /**
   * Descarta, de propósito, um campo ou grupo que a Focus preenche sozinha ou que não tem campo na Focus — SEMPRE com o
   * motivo (fica no código, para a revisão). Ausente: nada a fazer.
   */
  skip(path: string, reason: string): void {
    if (reason.trim().length < 10) throw new Error('FOCUS_ENVELOPE_SKIP_REASON_REQUIRED');
    this.mark(this.absolute(path));
  }
}

/** Envelope aberto para um tradutor. */
export interface FocusEnvelope {
  model: DocumentKind;
  /** `dhEmi` com fuso (ONB-011). */
  dhEmi: string;
  emitente: FocusEnvelopeReader;
  documento: FocusEnvelopeReader;
  /** Confere a lista fechada: algum campo não lido → `FOCUS_PAYLOAD_UNMAPPED` com os caminhos. */
  finish(): void;
}

function leaves(value: unknown, path: string[], out: string[][]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => leaves(item, [...path, String(index)], out));
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) leaves(item, [...path, key], out);
    return;
  }
  if (value === undefined || value === null) return;
  out.push(path);
}

export function openFocusEnvelope(doc: ProviderDocument, model: DocumentKind): FocusEnvelope {
  if (!isContractEnvelope(doc)) fail('documento', 'Documento fora do envelope do contrato (calculo, dhEmi, emitente, documento)');
  const root = doc as Record<string, unknown>;
  for (const key of Object.keys(root)) if (!ENVELOPE_KEYS.has(key)) fail(key, 'Campo fora do envelope do contrato');
  const consumed = new Set<string>(NOT_SENT);
  const top = new FocusEnvelopeReader(root, [], consumed);
  const dhEmi = top.text('dhEmi', { required: true })!;
  return {
    model,
    dhEmi,
    emitente: new FocusEnvelopeReader(root, ['emitente'], consumed),
    documento: new FocusEnvelopeReader(root, ['documento'], consumed),
    finish() {
      const all: string[][] = [];
      leaves(root, [], all);
      const left = all.filter((segments) => !segments.some((_, index) => consumed.has(segments.slice(0, index + 1).join('.'))))
        .map((segments) => segments.join('.'));
      if (left.length > 0) {
        throw new FocusPayloadError(
          'FOCUS_PAYLOAD_UNMAPPED',
          `O documento tem campo sem correspondente na Focus NFe (${left.slice(0, 5).join(', ')}${left.length > 5 ? `, e mais ${left.length - 5}` : ''}); nada foi enviado. Emita este documento pelo emissor do DZ23.`,
          left[0],
        );
      }
    },
  };
}

/** Grava `value` em `out[key]` só quando há valor. */
export function put(out: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined || value === null || value === '') return;
  if (Array.isArray(value) && value.length === 0) return;
  out[key] = value;
}

/** Nome oficial do município (tabela IBGE do DZ23) ou erro claro com o código (nada é enviado). */
export async function requireCityName(ctx: FocusTranslationContext, cityIbge: string | undefined, field: string): Promise<string | undefined> {
  if (cityIbge === undefined) return undefined;
  if (!/^\d{7}$/u.test(cityIbge)) fail(field, 'Código IBGE do município com 7 dígitos');
  const name = await ctx.cityName(cityIbge);
  if (name === null || name.trim() === '') fail(field, `Município ${cityIbge} fora da tabela oficial do IBGE carregada no DZ23`);
  return name.trim().slice(0, 60);
}
