/**
 * Ramo da empresa e sugestão pelo CNAE, compartilhado pelo frontend e pelo backend (F1-A2).
 *
 * O ramo muda ordem, destaque, termos, cards, missões e quais itens vão ao menu principal
 * (DEC-63, revista pela decisão da dona de 08/12/2026); o resto fica em "Mais": nada é
 * bloqueado por ramo. Por isso a sugestão é só sugestão — quando o CNAE não
 * permite sugerir com segurança, `suggestBranchFromCnae` devolve `null` e o dono
 * escolhe na mão.
 */
import { findCnaeBranchRule, type CnaeBranchRule } from './cnae-branch-table.js';

export const BUSINESS_BRANCHES = ['comercio', 'servicos', 'industria', 'misto'] as const;
export type BusinessBranch = (typeof BUSINESS_BRANCHES)[number];

export const BUSINESS_SUBTYPES = [
  // comercio
  'varejo',
  'atacado',
  'alimentacao_varejo',
  'loja_virtual',
  // servicos
  'servicos_profissionais',
  'assistencia_tecnica',
  'obras_instalacoes',
  'servicos_gerais',
  // servicos, subtipos fiscais (F4-M7): decidem quais modelos de nota ficam à vista; não criam item de menu
  'transporte_carga',
  'transporte_passageiros',
  'telecom',
  // industria
  'fabricacao_leve',
  // industria, subtipo fiscal (F4-M7)
  'gas_canalizado',
] as const;
export type BusinessSubtype = (typeof BUSINESS_SUBTYPES)[number];

/**
 * Subtipos de cada ramo (F1-A4; F1-FIX3 item 8: fonte única, aqui). `misto` não tem subtipo.
 * Usada pela validação do backend (company-settings.validation) e pelo cadastro no navegador
 * (OnboardingPage). A CHECK `company_settings_business_subtype_check` repete esta tabela: a migração
 * 20261201100000 a criou com os subtipos da F1 e a 20261210000615 (F4-M7) a trocou pela lista de hoje;
 * os testes company-branch.test.ts e f4-subtipos-de-ramo-migration.test.ts conferem que as duas batem.
 */
export const BRANCH_SUBTYPES: Readonly<Record<BusinessBranch, readonly BusinessSubtype[]>> = Object.freeze({
  comercio: Object.freeze(['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual'] as const),
  servicos: Object.freeze([
    'servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais',
    'transporte_carga', 'transporte_passageiros', 'telecom',
  ] as const),
  industria: Object.freeze(['fabricacao_leve', 'gas_canalizado'] as const),
  misto: Object.freeze([] as const),
});

export interface BranchSuggestion {
  branch: BusinessBranch;
  subtype: BusinessSubtype | null;
  confidence: 'alta' | 'media';
  /** Motivo mostrado ao dono, ex.: "CNAE 4712-1/00 — comércio varejista de alimentos". */
  reason: string;
}

export function isBusinessBranch(value: unknown): value is BusinessBranch {
  return typeof value === 'string' && (BUSINESS_BRANCHES as readonly string[]).includes(value);
}

export function isBusinessSubtype(value: unknown): value is BusinessSubtype {
  return typeof value === 'string' && (BUSINESS_SUBTYPES as readonly string[]).includes(value);
}

/**
 * Aceita a subclasse (7 dígitos, "4712-1/00" ou "4712100") ou a classe
 * (5 dígitos, "4712-1"). Qualquer outra coisa é inválida.
 */
function normalizeCnaeDigits(code: string): string | null {
  if (typeof code !== 'string') return null;
  const trimmed = code.trim();
  if (!/^[0-9.\-/\s]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  return digits.length === 7 || digits.length === 5 ? digits : null;
}

function formatCnae(digits: string): string {
  const klass = `${digits.slice(0, 4)}-${digits.slice(4, 5)}`;
  return digits.length === 7 ? `${klass}/${digits.slice(5, 7)}` : klass;
}

interface ClassifiedCnae {
  readonly formatted: string;
  readonly rule: CnaeBranchRule;
}

function classify(code: string): ClassifiedCnae | null {
  const digits = normalizeCnaeDigits(code);
  if (!digits) return null;
  const rule = findCnaeBranchRule(digits);
  return rule ? { formatted: formatCnae(digits), rule } : null;
}

function describe(item: ClassifiedCnae): string {
  return `CNAE ${item.formatted} — ${item.rule.label}`;
}

function isGoodsSide(branch: BusinessBranch): boolean {
  return branch === 'comercio' || branch === 'industria';
}

/**
 * Sugere o ramo pelo CNAE principal. Se o principal é de comércio ou indústria e
 * algum secundário é de serviço (ou o contrário), a empresa faz as duas coisas:
 * o resultado vira `misto`, com confiança média e o motivo citando os dois CNAEs.
 */
export function suggestBranchFromCnae(primary: string, secondary?: readonly string[]): BranchSuggestion | null {
  const main = classify(primary);
  if (!main) return null;

  const mainBranch = main.rule.branch;
  if (mainBranch !== 'misto' && secondary && secondary.length > 0) {
    for (const code of secondary) {
      const other = classify(code);
      if (!other || other.rule.branch === 'misto') continue;
      const crosses =
        (isGoodsSide(mainBranch) && other.rule.branch === 'servicos') ||
        (mainBranch === 'servicos' && isGoodsSide(other.rule.branch));
      if (crosses) {
        return {
          branch: 'misto',
          subtype: null,
          confidence: 'media',
          reason: `${describe(main)} e secundário ${describe(other)}`,
        };
      }
    }
  }

  return {
    branch: mainBranch,
    subtype: main.rule.subtype,
    confidence: 'alta',
    reason: describe(main),
  };
}
