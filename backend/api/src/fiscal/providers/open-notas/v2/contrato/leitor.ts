/**
 * R27-B0 (R-27-20): leitor do envelope do DZ23 (tags do leiaute + `_cents`/`_ppm`/`_dec`) para montar o corpo que o `open_notas_br`
 * publica. Regra única: NENHUM dado do DZ23 some calado. Todo campo do envelope tem de ser
 *  - lido (foi para o corpo),
 *  - declarado `derivado` (o emissor o preenche igual; onde dá para conferir, confere-se antes), ou
 *  - declarado `semLugar` (o contrato não tem onde pôr: vira aviso no resultado da emissão).
 * Sobrou campo, faltou o que o contrato exige ou o valor não cabe → `PEDIDO_INVALIDO` com a lista inteira, sem enviar nada.
 *
 * Dinheiro é centavo inteiro até aqui; vira texto decimal só na fronteira (`centsToDecimalString`), nunca ponto flutuante.
 */
import { centsToDecimalString } from '../../../../../../../shared/src/fiscal-math.js';
import { invalid, isRecord } from '../models/spec.js';
import tabela from './municipios-ibge.json' with { type: 'json' };

import type { OpenNotasV2ErrorDetail } from '../errors-v2.js';

export type Json = Record<string, unknown>;

/** Dado do DZ23 sem lugar no contrato do emissor (a nota sai sem ele; o aviso diz qual). */
export interface AvisoDeContrato { campo: string; motivo: string }

const MUNICIPIOS = tabela.nomes as Readonly<Record<string, string>>;
export const MUNICIPIO_EXTERIOR = '9999999';

/** Nome oficial do município (IBGE), que o contrato exige ao lado do código. */
export function nomeDoMunicipio(codigo: string): string | undefined {
  return codigo === MUNICIPIO_EXTERIOR ? 'EXTERIOR' : MUNICIPIOS[codigo];
}

/** Só o que tem valor (o contrato recusa texto vazio). */
export function semVazio(valor: Json): Json {
  return Object.fromEntries(Object.entries(valor).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}

const vazio = (valor: unknown): boolean => valor === undefined || valor === null || valor === '' || (Array.isArray(valor) && valor.length === 0);

/** ppm → percentual em texto com `casas`; `null` quando não cabe sem arredondar (1 % = 10.000 ppm). */
export function percentualDe(ppm: number, casas: 2 | 4): string | null {
  if (!Number.isSafeInteger(ppm) || ppm < 0) return null;
  const passo = casas === 2 ? 100 : 1;
  if (ppm % passo !== 0) return null;
  return `${Math.trunc(ppm / 10_000)}.${String((ppm % 10_000) / passo).padStart(casas, '0')}`;
}

export class Conferencia {
  readonly avisos: AvisoDeContrato[] = [];
  private readonly problemas: OpenNotasV2ErrorDetail[] = [];
  private readonly leitores: Leitor[] = [];

  abrir(dados: unknown, caminho: string): Leitor {
    const leitor = new Leitor(isRecord(dados) ? dados : {}, caminho, this);
    this.leitores.push(leitor);
    return leitor;
  }

  problema(campo: string, problema: string): void {
    this.problemas.push({ campo, problema });
  }

  aviso(campo: string, motivo: string): void {
    if (!this.avisos.some((item) => item.campo === campo)) this.avisos.push({ campo, motivo });
  }

  /** Fim da tradução: campo que ninguém leu é problema; com problema, nada sai. `antes`: o que a pessoa faz, na frente do motivo. */
  fechar(antes = ''): void {
    for (const leitor of this.leitores) for (const campo of leitor.sobras()) this.problema(campo, 'o emissor open_notas_br não tem lugar para este dado');
    if (this.problemas.length > 0) {
      const resumo = this.problemas.slice(0, 3).map((item) => `${String(item.campo)}: ${String(item.problema)}`).join('; ');
      throw invalid(`${antes}${resumo}${this.problemas.length > 3 ? ` (e mais ${this.problemas.length - 3})` : ''}.`, this.problemas);
    }
  }
}

export class Leitor {
  private readonly lidos = new Set<string>();

  constructor(private readonly dados: Json, readonly caminho: string, readonly conferencia: Conferencia) {}

  private onde(tag: string): string {
    return this.caminho ? `${this.caminho}.${tag}` : tag;
  }

  tem(tag: string): boolean {
    return !vazio(this.dados[tag]);
  }

  /** O valor como veio (grupo com os mesmos nomes dos dois lados; o contrato fechado do emissor recusa o que não conhece). */
  cru(tag: string): unknown {
    this.lidos.add(tag);
    return vazio(this.dados[tag]) ? undefined : this.dados[tag];
  }

  /** O grupo inteiro; com `ler`, todos os campos contam como lidos (mesmos nomes no contrato, que é fechado e recusa o que não conhece). */
  cruInteiro(ler = false): Json {
    if (ler) for (const tag of Object.keys(this.dados)) this.lidos.add(tag);
    return this.dados;
  }

  /** Vários campos de mesmo nome dos dois lados. */
  copiar(...tags: string[]): Json {
    return semVazio(Object.fromEntries(tags.map((tag) => [tag, this.cru(tag)])));
  }

  texto(tag: string): string | undefined {
    const valor = this.cru(tag);
    if (valor === undefined) return undefined;
    if (typeof valor === 'string') return valor;
    this.conferencia.problema(this.onde(tag), 'deve ser texto');
    return undefined;
  }

  /** Texto que o contrato exige; `rotulo` explica à pessoa o que falta. */
  exigir(tag: string, rotulo?: string): string | undefined {
    const valor = this.texto(tag);
    if (valor === undefined) this.conferencia.problema(this.onde(tag), rotulo ?? 'obrigatório no contrato do emissor');
    return valor;
  }

  /** Texto com limite do contrato: passou do limite é problema (nunca se corta calado). */
  textoAte(tag: string, max: number, min = 1): string | undefined {
    const valor = this.texto(tag);
    if (valor !== undefined && (valor.length > max || valor.length < min)) this.conferencia.problema(this.onde(tag), `o emissor aceita de ${min} a ${max} caracteres`);
    return valor;
  }

  inteiro(tag: string): number | undefined {
    const valor = this.cru(tag);
    if (valor === undefined) return undefined;
    if (typeof valor === 'number' && Number.isSafeInteger(valor)) return valor;
    this.conferencia.problema(this.onde(tag), 'deve ser número inteiro');
    return undefined;
  }

  /** `_cents` → texto decimal com 2 casas (a única conversão de dinheiro, exata). */
  dinheiro(tag: string): string | undefined {
    const centavos = this.inteiro(tag);
    return centavos === undefined ? undefined : centsToDecimalString(centavos);
  }

  exigirDinheiro(tag: string): string | undefined {
    const valor = this.dinheiro(tag);
    if (valor === undefined && !this.tem(tag)) this.conferencia.problema(this.onde(tag), 'valor obrigatório no contrato do emissor');
    return valor;
  }

  /** `_ppm` → percentual em texto; não coube sem arredondar é problema. */
  percentual(tag: string, casas: 2 | 4): string | undefined {
    const ppm = this.inteiro(tag);
    if (ppm === undefined) return undefined;
    const valor = percentualDe(ppm, casas);
    if (valor === null) this.conferencia.problema(this.onde(tag), `alíquota com mais de ${casas} casas: o emissor não aceita e o DZ23 não arredonda`);
    return valor ?? undefined;
  }

  grupo(tag: string): Leitor | undefined {
    const valor = this.cru(tag);
    if (valor === undefined) return undefined;
    if (!isRecord(valor)) {
      this.conferencia.problema(this.onde(tag), 'deve ser um grupo');
      return undefined;
    }
    return this.conferencia.abrir(valor, this.onde(tag));
  }

  lista(tag: string): Leitor[] {
    const valor = this.cru(tag);
    if (valor === undefined) return [];
    return (Array.isArray(valor) ? valor : [valor]).map((item, indice) => this.conferencia.abrir(item, `${this.onde(tag)}[${indice}]`));
  }

  /** O grupo de escolha do leiaute (`ICMS00`, `PISAliq`...): um filho só. */
  escolha(tag: string): { nome: string; grupo: Leitor } | undefined {
    const valor = this.cru(tag);
    if (valor === undefined) return undefined;
    const nomes = isRecord(valor) ? Object.keys(valor) : [];
    if (nomes.length !== 1 || !isRecord(valor)) {
      this.conferencia.problema(this.onde(tag), 'deve ter exatamente um grupo');
      return undefined;
    }
    return { nome: nomes[0]!, grupo: this.conferencia.abrir(valor[nomes[0]!], `${this.onde(tag)}.${nomes[0]!}`) };
  }

  /** Campos que o emissor preenche sozinho (código da UF, versão, contagem...): nada a mandar. */
  derivado(...tags: string[]): void {
    for (const tag of tags) this.lidos.add(tag);
  }

  /** Campo que o emissor fixa: só segue se o DZ23 pede o mesmo valor; outro valor é problema, não troca calada. */
  fixo(tag: string, valor: string | number, explicacao: string): void {
    const recebido = this.cru(tag);
    if (recebido !== undefined && recebido !== valor) this.conferencia.problema(this.onde(tag), explicacao);
  }

  /** Dado sem lugar no contrato: a nota sai sem ele e o resultado leva o aviso. */
  semLugar(tag: string, motivo: string): void {
    if (this.cru(tag) !== undefined) this.conferencia.aviso(this.onde(tag), motivo);
  }

  problema(tag: string, texto: string): void {
    this.conferencia.problema(this.onde(tag), texto);
  }

  sobras(): string[] {
    return Object.keys(this.dados).filter((tag) => !this.lidos.has(tag) && !vazio(this.dados[tag])).map((tag) => this.onde(tag));
  }
}

/** Município do endereço: o nome que o DZ23 mandou ou o da tabela do IBGE. */
export function municipioDe(endereco: Leitor, codigo: string | undefined, tagNome = 'xMun', tagCodigo = 'cMun'): string | undefined {
  const nome = endereco.texto(tagNome) ?? (codigo === undefined ? undefined : nomeDoMunicipio(codigo));
  if (codigo !== undefined && nome === undefined) endereco.problema(tagCodigo, `município ${codigo} fora da tabela do IBGE: o emissor exige o nome do município`);
  return nome;
}

/** Série do documento em número; sem série, a do emissor (1, o padrão do contrato). */
export function serieDe(ide: Leitor): number {
  const serie = ide.cru('serie') ?? '1';
  const numero = typeof serie === 'number' ? serie : typeof serie === 'string' && /^\d{1,3}$/u.test(serie) ? Number(serie) : Number.NaN;
  if (!Number.isSafeInteger(numero)) ide.problema('serie', 'série de 1 a 3 dígitos');
  return numero;
}
