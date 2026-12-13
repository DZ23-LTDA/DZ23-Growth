/**
 * F4-M2 (REQ-F4-108): onde e como a prestação de transporte é tributada — sem relógio, sem banco, sem ano.
 *
 * ICMS (LC 87/1996, redação vigente — `evidencias/F04/K2/fontes/planalto-lc-87-1996-kandir/lcp87.htm`, SHA-256
 * c49877ca801979b32f06d3e6243bdc2ce52841b922d7b39607e43f3261f1df27):
 * - art. 11, II, "a": o local da prestação de transporte, para a cobrança e para definir o estabelecimento responsável, é
 *   ONDE TENHA INÍCIO a prestação → a UF de início decide a quem o ICMS é devido, mesmo com o tomador em outra UF;
 * - art. 12, V: o fato gerador é o início da prestação de transporte INTERESTADUAL e INTERMUNICIPAL → prestação que começa e
 *   termina no mesmo município não é fato gerador do ICMS (é serviço municipal, LC 116/2003, item 16);
 * - art. 13, III: a base é o PREÇO DO SERVIÇO (vTPrest);
 * - interna × interestadual: UF de início = UF de fim → alíquota interna (configuração da empresa validada pelo contador);
 *   diferentes → alíquota interestadual da Resolução do Senado 22/1989 (regras `nacional.icms.interestadual.*`), com a UF
 *   de início como origem e a de fim como destino (CF, art. 155, § 2º, IV e VII; MOC CT-e 4.00 Anexo I: CFOP 5xxx × 6xxx
 *   pela UF de início e de fim, regras G049–G052).
 * - UF de início diferente da UF do emitente → o ICMS é devido à UF de início e vai no grupo `ICMSOutraUF` ("ICMS devido à
 *   UF de origem da prestação, quando diferente da UF do emitente", MOC CT-e 4.00 Anexo I, campo 225).
 *
 * IBS/CBS (LC 214/2025, compilada — `referencia/.../planalto-lc-214-2025/lcp214.htm`, SHA-256 47186cb3…22d7fbd5), art. 11:
 * - VI: transporte de PASSAGEIROS → local de início do transporte;
 * - VII: transporte de CARGA → local da entrega ou disponibilização do bem ao destinatário constante no documento fiscal.
 * Transporte de valores (CT-e OS tpServ 7) segue o inciso VII [decisão DZ23: valor transportado é bem entregue ao
 * destinatário; o contador confirma — aviso na prévia].
 */

import type { TransportGap } from './transport-cst.js';

export const LC87_ART11_II_A = 'LC 87/1996, art. 11, II, "a" (local da prestação = onde tenha início)';
export const LC87_ART12_V = 'LC 87/1996, art. 12, V (fato gerador = início da prestação interestadual e intermunicipal)';
export const LC87_ART13_III = 'LC 87/1996, art. 13, III (base = preço do serviço)';
export const LC214_ART11_VI = 'Lei Complementar 214, art. 11, VI (transporte de passageiros: local de início)';
export const LC214_ART11_VII = 'Lei Complementar 214, art. 11, VII (transporte de carga: local da entrega ao destinatário)';

export type TransportKind = 'carga' | 'carga_simplificado' | 'pessoas_valores';
export type TransportOsKind = 'transporte_pessoas' | 'transporte_valores' | 'excesso_bagagem' | null;

export interface TransportRoute {
  startUf: string;
  startCityIbge: string;
  endUf: string;
  endCityIbge: string;
}

export interface TransportIcmsPlace {
  /** UF a quem o ICMS é devido (a de início). */
  icmsUf: string;
  /** Interna (início e fim na mesma UF) ou interestadual. */
  scope: 'interna' | 'interestadual';
  /** Início fora da UF do emitente → grupo ICMSOutraUF. */
  otherUf: boolean;
  basis: string[];
}

const UF = /^[A-Z]{2}$/u;
const IBGE = /^[0-9]{7}$/u;

/**
 * Local e alcance do ICMS da prestação. Devolve `null` e a lacuna quando o ICMS não cabe no cálculo (exterior, mesmo
 * município, dado de percurso inválido).
 */
export function transportIcmsPlace(route: TransportRoute, emitterUf: string, gaps: TransportGap[]): TransportIcmsPlace | null {
  if (!UF.test(route.startUf) || route.startUf === 'EX' || !IBGE.test(route.startCityIbge) || !UF.test(route.endUf) || !IBGE.test(route.endCityIbge)) {
    gaps.push({ code: 'TAX_SETUP_MISSING', taxKind: 'icms', message: 'Percurso da prestação incompleto: informe UF e município (IBGE) de início e de fim.' });
    return null;
  }
  if (route.endUf === 'EX') {
    gaps.push({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'icms',
      message: 'Prestação com fim no exterior: o tratamento do ICMS (não incidência ou isenção da exportação) depende do caso e o DZ23 ainda '
        + 'não calcula. Fale com o contador.' });
    return null;
  }
  if (route.startCityIbge === route.endCityIbge) {
    gaps.push({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'icms',
      message: `A prestação começa e termina no mesmo município (${route.startCityIbge}): não é fato gerador do ICMS (${LC87_ART12_V}); `
        + 'transporte dentro do município é serviço municipal (ISS, LC 116/2003, item 16). Emita NFS-e ou fale com o contador.' });
    return null;
  }
  return {
    icmsUf: route.startUf,
    scope: route.startUf === route.endUf ? 'interna' : 'interestadual',
    otherUf: route.startUf !== emitterUf,
    basis: [LC87_ART11_II_A, LC87_ART12_V, LC87_ART13_III],
  };
}

/** Local do IBS (LC 214/2025, art. 11, VI e VII) — passageiros no início; carga (e valores) na entrega. */
export function transportIbsPlace(kind: TransportKind, osService: TransportOsKind, start: { uf: string; cityIbge: string },
  delivery: { uf: string; cityIbge: string }): { uf: string; cityIbge: string; basis: string; assumed: boolean } {
  if (kind === 'pessoas_valores' && (osService === 'transporte_pessoas' || osService === 'excesso_bagagem')) {
    // Excesso de bagagem acompanha a viagem do passageiro [decisão DZ23: inciso VI; o contador confirma].
    return { ...start, basis: LC214_ART11_VI, assumed: osService === 'excesso_bagagem' };
  }
  return { ...delivery, basis: LC214_ART11_VII, assumed: kind === 'pessoas_valores' };
}
