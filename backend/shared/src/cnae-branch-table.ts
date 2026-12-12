/**
 * Tabela CNAE → ramo (F1-A2). Lida em ordem: a primeira regra cujo prefixo casa
 * com o código vence. Por isso as exceções por classe (4 dígitos) vêm antes das
 * regras por divisão (2 dígitos).
 *
 * Divisões sem regra (01–09 agro e extração, 35–39 energia, água e resíduos, e
 * códigos que não existem na CNAE 2.3) não sugerem ramo: o dono escolhe na mão.
 * Exceção da F4-M7: a classe 3520 (gás por redes urbanas) sugere indústria/gás canalizado.
 */
import type { BusinessBranch, BusinessSubtype } from './business-branch.js';

export interface CnaeBranchRule {
  /** Prefixos de dígitos do CNAE: 4 dígitos para classe, 2 para divisão. */
  readonly prefixes: readonly string[];
  readonly branch: BusinessBranch;
  readonly subtype: BusinessSubtype | null;
  /** Trecho do motivo mostrado ao dono, ex.: "comércio varejista". */
  readonly label: string;
}

function divisions(from: number, to: number): string[] {
  const list: string[] = [];
  for (let division = from; division <= to; division += 1) {
    list.push(String(division).padStart(2, '0'));
  }
  return list;
}

export const CNAE_BRANCH_RULES: readonly CnaeBranchRule[] = [
  // Subtipos fiscais (F4-M7, PEND-56). Cada prefixo foi conferido na tabela oficial do IBGE/CONCLA (CNAE 2.3, serviço de
  // dados do IBGE; recorte e sha256 em evidencias/F04/M7/fontes e em tests/fixtures/cnae-ibge-recorte-m7.json). Ficam
  // antes das regras gerais (a primeira que casa vence). Só classes que emitem o documento do subtipo: as divisões 50,
  // 51 e 52 inteiras trazem também passageiros, armazenagem, estacionamento e agenciamento, que não emitem CT-e.
  { prefixes: ['4930'], branch: 'servicos', subtype: 'transporte_carga', label: 'transporte rodoviário de carga' },
  { prefixes: ['4911', '4940'], branch: 'servicos', subtype: 'transporte_carga', label: 'transporte ferroviário e dutoviário de carga' },
  { prefixes: ['5011', '5012', '5021'], branch: 'servicos', subtype: 'transporte_carga', label: 'transporte aquaviário (marítimo e navegação interior)' },
  { prefixes: ['5120'], branch: 'servicos', subtype: 'transporte_carga', label: 'transporte aéreo de carga' },
  { prefixes: ['5250'], branch: 'servicos', subtype: 'transporte_carga', label: 'organização do transporte de carga' },
  {
    prefixes: ['4921', '4922', '4929'],
    branch: 'servicos',
    subtype: 'transporte_passageiros',
    label: 'transporte rodoviário coletivo de passageiros',
  },
  { prefixes: ['61'], branch: 'servicos', subtype: 'telecom', label: 'telecomunicações' },
  {
    prefixes: ['3520'],
    branch: 'industria',
    subtype: 'gas_canalizado',
    label: 'produção e distribuição de gás por redes urbanas',
  },
  // Exceções por classe
  { prefixes: ['4520'], branch: 'servicos', subtype: 'assistencia_tecnica', label: 'manutenção e reparação de veículos' },
  {
    prefixes: ['4712', '4721', '4722', '4723', '4724'],
    branch: 'comercio',
    subtype: 'alimentacao_varejo',
    label: 'comércio varejista de alimentos',
  },
  { prefixes: ['4791', '4799'], branch: 'comercio', subtype: 'loja_virtual', label: 'comércio varejista pela internet e fora de loja' },
  { prefixes: ['95'], branch: 'servicos', subtype: 'assistencia_tecnica', label: 'reparação e manutenção' },
  { prefixes: ['5611', '5612', '5620'], branch: 'misto', subtype: null, label: 'alimentação (produz e vende)' },
  // Regras por divisão
  { prefixes: divisions(10, 33), branch: 'industria', subtype: 'fabricacao_leve', label: 'indústria de transformação' },
  { prefixes: ['45', '47'], branch: 'comercio', subtype: 'varejo', label: 'comércio varejista' },
  { prefixes: ['46'], branch: 'comercio', subtype: 'atacado', label: 'comércio atacadista' },
  { prefixes: ['41', '42', '43'], branch: 'servicos', subtype: 'obras_instalacoes', label: 'construção, obras e instalações' },
  {
    prefixes: ['62', '63', '69', '70', '71', '72', '73', '74'],
    branch: 'servicos',
    subtype: 'servicos_profissionais',
    label: 'serviços profissionais',
  },
  { prefixes: divisions(49, 99), branch: 'servicos', subtype: 'servicos_gerais', label: 'serviços' },
];

/** Regra aplicável a um CNAE só com dígitos (5 ou 7), ou `null` se não há sugestão. */
export function findCnaeBranchRule(cnaeDigits: string): CnaeBranchRule | null {
  for (const rule of CNAE_BRANCH_RULES) {
    if (rule.prefixes.some((prefix) => cnaeDigits.startsWith(prefix))) return rule;
  }
  return null;
}
