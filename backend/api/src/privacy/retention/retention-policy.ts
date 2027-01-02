/**
 * F3-GUARDA: matriz de guarda por classe documental (docs/security/matriz-de-guarda.md §3, classes 1–9) — o ÚNICO
 * lugar do prazo no TypeScript. O espelho no banco é a tabela `public.privacy_retention_policies` semeada pela migração
 * 20261203001800_f3_guarda_por_classe.sql, e a conta é `dz23_private.privacy_retention_until(...)`; os testes
 * `f3-guarda-migration.test.ts` (texto da semente = este catálogo) e `f3-guarda.integration.test.ts` (tabela e função no
 * Postgres = este catálogo e esta conta) provam que os dois lados são iguais. A classe 19 v1 vem da 20261213000360; a 19 v2
 * e a 20 (exportação de relatório), da 20261222000600_f6_guarda_classes_19_20.sql (FIX-GUARDA-19).
 *
 * O catálogo guarda o HISTÓRICO, como a tabela: versão nova = item novo, a antiga fica. Vigente = a maior versão da classe.
 * As rotinas de limpeza leem o prazo daqui (`retentionTermOf`): `expurgo-midia-os` (classe 19) e `limpeza-exportacoes` (20).
 *
 * Os prazos são valores TÉCNICOS: nenhum foi validado por contador ou advogado (PEND-07). Onde a matriz diz "a validar",
 * vale o MÍNIMO legal citado nela e a origem fica marcada (`valueOrigin`): `minimo_legal`, `proposta_tecnica` (classe 4,
 * 180 dias) ou `vinculo` (classes 7 e 8 seguem o registro ligado). Toda política nasce com `aValidar = true`.
 *
 * Guarda estendida (legal hold): enquanto houver título em aberto, cobrança viva, parcelamento em aberto, pagamento sem
 * título pendente ou processo/fiscalização ligado, o prazo NÃO corre (`until = null`). Só nas classes com
 * `extendedHold`; nas outras (aviso do provedor, log técnico) a trava não muda o prazo.
 */

/** Versão da matriz semeada: a maior entre as classes (nova versão = linha nova na tabela, nunca edição). */
export const RETENTION_POLICY_VERSION = 2;

export const RETENTION_POLICY_CLASSES = [
  'titulo', 'razao', 'extrato', 'aviso_provedor', 'nota_fiscal', 'contrato', 'cadastro', 'auditoria', 'log_tecnico',
  // Junção F5 onda 1 (F5-E1, PEND-85): classe 19 da matriz, semeada pela 20261213000360_f5_guarda_ordem_servico.sql.
  'ordem_servico',
  // FIX-GUARDA-19 (F6): classe 20, semeada pela 20261222000600_f6_guarda_classes_19_20.sql.
  'exportacao_relatorio',
  // SEG-13: classe 21, semeada pela 20261229000610_seg_guarda_registro_excluido.sql.
  'registro_excluido',
  // Classe 22, semeada pela 20261229000760_seg_origem_do_aceite.sql.
  'aceite_termos',
] as const;
export type RetentionPolicyClass = (typeof RETENTION_POLICY_CLASSES)[number];

/**
 * - `fim_do_ano`: 31/12 do ano do fato + `amount` anos (CTN art. 173, I: conta do 1º dia do exercício seguinte);
 * - `dias` / `meses`: data do fato + `amount` dias / meses (mês curto: último dia, 31/01 + 1 mês = 28/02 ou 29/02);
 * - `maior_ligado`: o maior prazo entre os registros ligados. F3-FIX9 (item 13): sem nenhum ligado o prazo é NULO (não
 *   vence; falha fechada) até existir o prazo de inatividade da classe 7 (PEND-07) — antes vencia no dia seguinte ao fato.
 * - `indeterminado` (junção F5 onda 1): prazo ainda a validar com contador e advogado (PEND-85) — NÃO vence (`null`),
 *   com ou sem registro ligado, até a validação entrar como versão nova da classe. Hoje só a v1 da classe 19 (histórico).
 */
export type RetentionRule = 'fim_do_ano' | 'dias' | 'meses' | 'maior_ligado' | 'indeterminado';
export type RetentionAfterPeriod = 'anonimizar' | 'nao_apagar' | 'eliminar_arquivo' | 'eliminar_corpo' | 'a_definir' | 'eliminar';
export type RetentionValueOrigin = 'minimo_legal' | 'proposta_tecnica' | 'vinculo';

export interface RetentionPolicy {
  policyClass: RetentionPolicyClass;
  /** Número da classe na matriz (1–9 da F3; 19 = ordem de serviço, F5; 20 = exportação de relatório, F6). */
  classNumber: number;
  version: number;
  title: string;
  referenceFact: string;
  rule: RetentionRule;
  /** Anos (`fim_do_ano`), dias (`dias`) ou meses (`meses`) da regra; `null` em `maior_ligado` e em `indeterminado`. */
  amount: number | null;
  /** O prazo é o maior entre o da própria regra e o dos registros ligados (razão → título; extrato conciliado → título). */
  followsLinked: boolean;
  /** Guarda estendida: com trava (título aberto, cobrança, parcelamento, processo) o prazo não corre. */
  extendedHold: boolean;
  /** Base legal gravada em `privacy_retention_records.legal_basis` (até 300 caracteres). */
  legalBasis: string;
  afterPeriod: RetentionAfterPeriod;
  valueOrigin: RetentionValueOrigin;
  /** Valor ainda sem validação de contador/jurídico (PEND-07). */
  aValidar: boolean;
}

export const RETENTION_POLICIES: readonly RetentionPolicy[] = Object.freeze([
  {
    policyClass: 'titulo', classNumber: 1, version: 1,
    title: 'Título financeiro (a pagar/receber) e parcelas',
    referenceFact: 'ultima_baixa_cancelamento_ou_renegociacao',
    rule: 'fim_do_ano', amount: 5, followsLinked: false, extendedHold: true,
    legalBasis: 'LGPD art. 16, I; CTN arts. 173, 174 e 195, parágrafo único; CC arts. 1.194 e 206, §5º, I — título financeiro: até 31/12 do 5º ano depois da última baixa, cancelamento ou renegociação, com guarda estendida (mínimo legal; máximo a validar)',
    afterPeriod: 'anonimizar', valueOrigin: 'minimo_legal', aValidar: true,
  },
  {
    policyClass: 'razao', classNumber: 2, version: 1,
    title: 'Baixas, estornos, razão e transferências',
    referenceFact: 'data_do_lancamento',
    rule: 'fim_do_ano', amount: 5, followsLinked: true, extendedHold: true,
    legalBasis: 'LGPD art. 16, I; CC art. 1.194; CTN art. 195, parágrafo único; Lei 8.218/1991 art. 11 (a validar) — razão e baixas: o maior entre 31/12 do 5º ano do fato e a guarda do título ligado; nunca se apaga linha isolada',
    afterPeriod: 'nao_apagar', valueOrigin: 'minimo_legal', aValidar: true,
  },
  {
    policyClass: 'extrato', classNumber: 3, version: 1,
    title: 'Extrato bancário (linhas e arquivo importado)',
    referenceFact: 'data_do_lancamento_no_extrato',
    rule: 'fim_do_ano', amount: 5, followsLinked: true, extendedHold: true,
    legalBasis: 'LGPD art. 16, I; CC art. 1.194; CTN art. 195, parágrafo único — extrato bancário: até 31/12 do 5º ano depois do lançamento; conciliado com título, segue a guarda do título (guarda estendida)',
    afterPeriod: 'eliminar_arquivo', valueOrigin: 'minimo_legal', aValidar: true,
  },
  {
    policyClass: 'aviso_provedor', classNumber: 4, version: 1,
    title: 'Corpo bruto do aviso do provedor de cobrança',
    referenceFact: 'recebimento_do_aviso',
    rule: 'dias', amount: 180, followsLinked: false, extendedHold: false,
    legalBasis: 'LGPD art. 16, I; CC art. 1.194 — corpo bruto do aviso do provedor: 180 dias depois do recebimento (proposta técnica, a validar); depois só o resumo e o hash. A cobrança emitida segue a classe 1',
    afterPeriod: 'eliminar_corpo', valueOrigin: 'proposta_tecnica', aValidar: true,
  },
  {
    policyClass: 'nota_fiscal', classNumber: 5, version: 1,
    title: 'Nota fiscal (F4)',
    referenceFact: 'autorizacao_da_nota',
    rule: 'fim_do_ano', amount: 5, followsLinked: false, extendedHold: true,
    legalBasis: 'LGPD art. 16, I; Ajuste SINIEF 07/05; CTN arts. 173 e 195 — nota fiscal: até 31/12 do 5º ano depois da autorização (mínimo legal; a validar com contador na F4)',
    afterPeriod: 'a_definir', valueOrigin: 'minimo_legal', aValidar: true,
  },
  {
    policyClass: 'contrato', classNumber: 6, version: 1,
    title: 'Contrato (venda recorrente) e mandato do Pix Automático',
    referenceFact: 'fim_do_contrato_ou_mandato',
    rule: 'fim_do_ano', amount: 5, followsLinked: false, extendedHold: true,
    legalBasis: 'LGPD art. 16, I; CC arts. 205 e 206, §5º, I; regulamento do Pix (a validar) — contrato e mandato Pix Automático: até 31/12 do 5º ano depois do fim (mínimo legal citado; prazo prescricional a validar com jurídico)',
    afterPeriod: 'anonimizar', valueOrigin: 'minimo_legal', aValidar: true,
  },
  {
    policyClass: 'cadastro', classNumber: 7, version: 1,
    title: 'Dado cadastral (pessoa e contato)',
    referenceFact: 'ultimo_vinculo',
    rule: 'maior_ligado', amount: null, followsLinked: true, extendedHold: true,
    legalBasis: 'LGPD arts. 15, 16 e 18 — dado cadastral: enquanto houver registro guardado das classes 1 a 6 que precise dele (o maior prazo ligado); prazo de inatividade a definir pela dona',
    afterPeriod: 'anonimizar', valueOrigin: 'vinculo', aValidar: true,
  },
  {
    policyClass: 'auditoria', classNumber: 8, version: 1,
    title: 'Trilha de auditoria (negócio)',
    referenceFact: 'data_do_evento',
    rule: 'maior_ligado', amount: null, followsLinked: true, extendedHold: true,
    legalBasis: 'LGPD art. 37; CC art. 1.194; Plano §18.16 — trilha de auditoria: o maior prazo entre os documentos auditados; hoje sem expurgo',
    afterPeriod: 'nao_apagar', valueOrigin: 'vinculo', aValidar: true,
  },
  {
    policyClass: 'log_tecnico', classNumber: 9, version: 1,
    title: 'Log técnico e de acesso',
    referenceFact: 'data_do_registro',
    rule: 'meses', amount: 6, followsLinked: false, extendedHold: false,
    legalBasis: 'Marco Civil da Internet (Lei 12.965/2014) art. 15 — log técnico e de acesso: 6 meses (mínimo legal); máximo a definir',
    afterPeriod: 'eliminar', valueOrigin: 'minimo_legal', aValidar: true,
  },
  {
    // Junção F5 onda 1 (F5-E1, PEND-85): anexos (fotos e traço), aceite, OS e linha do tempo. Enquanto a validar, não vence.
    // Histórico: a vigente é a v2, abaixo.
    policyClass: 'ordem_servico', classNumber: 19, version: 1,
    title: 'Ordem de serviço (fotos, traço e aceite do cliente)',
    referenceFact: 'conclusao_faturamento_ou_cancelamento_da_os',
    rule: 'indeterminado', amount: null, followsLinked: false, extendedHold: true,
    legalBasis: 'LGPD art. 16, I; CDC arts. 26 e 27; CC art. 206, §5º, I (a validar) — ordem de serviço, fotos, traço e aceite: prazo a validar com contador e advogado (PEND-85); enquanto a validar, não expira. Proposta técnica: 31/12 do 5º ano depois da conclusão',
    afterPeriod: 'a_definir', valueOrigin: 'proposta_tecnica', aValidar: true,
  },
  {
    // FIX-GUARDA-19 (PEND-85/PEND-88, decididas em 22/12/2026): 60 meses = 5 anos. Rotina `expurgo-midia-os`.
    policyClass: 'ordem_servico', classNumber: 19, version: 2,
    title: 'Ordem de serviço (fotos e traço da assinatura do cliente)',
    referenceFact: 'fechamento_da_os',
    rule: 'meses', amount: 60, followsLinked: false, extendedHold: true,
    legalBasis: 'LGPD arts. 7º, VI, e 16; CDC art. 27 — fotos e traço da assinatura da OS: 5 anos depois do fechamento, na data da empresa, mesmo com o aceite anonimizado (decisão da dona, PEND-85 e PEND-88; a validar com advogado); depois o arquivo é apagado. A OS, o aceite e a linha do tempo não expiram',
    afterPeriod: 'eliminar_arquivo', valueOrigin: 'proposta_tecnica', aValidar: true,
  },
  {
    // FIX-GUARDA-19 (PEND-94): arquivo transitório. Rotina `limpeza-exportacoes`.
    policyClass: 'exportacao_relatorio', classNumber: 20, version: 1,
    title: 'Exportação de relatório (arquivo transitório)',
    referenceFact: 'geracao_do_arquivo',
    rule: 'dias', amount: 7, followsLinked: false, extendedHold: false,
    legalBasis: 'LGPD arts. 6º, III, e 16 — arquivo de exportação de relatório: 7 dias depois de gerado (proposta técnica, PEND-94, a validar), sem obrigação própria de guarda; depois o arquivo é apagado e ficam só o pedido e a trilha, sem o conteúdo',
    afterPeriod: 'eliminar_arquivo', valueOrigin: 'proposta_tecnica', aValidar: true,
  },
  {
    // SEG-13: o que a pessoa exclui no dia a dia. A rotina `lgpd-expurgo-guarda` elimina só no modo real (deleted-records.ts).
    policyClass: 'registro_excluido', classNumber: 21, version: 1,
    title: 'Registro excluído sem obrigação de guarda (tarefa, conversa, artigo, agenda, automação)',
    referenceFact: 'data_da_exclusao',
    rule: 'dias', amount: 90, followsLinked: false, extendedHold: true,
    legalBasis: 'LGPD arts. 15, I, e 16 — registro excluído sem obrigação própria de guarda: 90 dias depois da exclusão (proposta técnica, a validar); nota, financeiro, contrato, compra, estoque, venda e trilha seguem as suas classes; processo aberto suspende o prazo',
    afterPeriod: 'eliminar', valueOrigin: 'proposta_tecnica', aValidar: true,
  },
  {
    // `billing_consent_origins`: a limpeza roda no banco (billing_consent_origins_purge), a cada contratação nova.
    policyClass: 'aceite_termos', classNumber: 22, version: 1,
    title: 'Origem do aceite dos Termos de Uso e da Política de Privacidade (contratação do DZ23)',
    referenceFact: 'fim_da_assinatura',
    rule: 'fim_do_ano', amount: 5, followsLinked: false, extendedHold: false,
    legalBasis: 'LGPD arts. 7º, V e VI, 8º, §2º, e 16, I; CC art. 206, §5º, I — origem do aceite (endereço só em HMAC, navegador resumido): enquanto a assinatura existir e até 31/12 do 5º ano depois do fim; contratação não concluída: 90 dias (proposta técnica, a validar)',
    afterPeriod: 'eliminar', valueOrigin: 'proposta_tecnica', aValidar: true,
  },
].map((policy) => Object.freeze(policy as RetentionPolicy)));

/** De onde vem cada registro de guarda (`privacy_retention_records.source`) → classe. O banco confere o mesmo par. */
export const RETENTION_SOURCE_CLASS = Object.freeze({
  sales_document: 'titulo',
  receivable: 'titulo',
  sales_contract: 'contrato',
  fin_document: 'titulo',
  fin_bank_transaction: 'extrato',
  fin_pix_mandate: 'contrato',
  fin_dda_boleto: 'titulo',
} as const satisfies Record<string, RetentionPolicyClass>);
export type RetentionRecordSource = keyof typeof RETENTION_SOURCE_CLASS;

/** Motivos da guarda estendida (os mesmos textos que o banco devolve). */
export const RETENTION_HOLD_REASONS = ['titulo_aberto', 'cobranca_viva', 'parcelamento_aberto', 'pagamento_sem_titulo', 'contrato_vivo', 'processo'] as const;
export type RetentionHoldReason = (typeof RETENTION_HOLD_REASONS)[number];

export interface RetentionInput {
  /** AAAA-MM-DD do fato de referência da classe. */
  factDate: string;
  /** Prazos dos registros ligados (AAAA-MM-DD); `null` = o ligado está em guarda estendida (o prazo não corre). */
  linkedUntil?: ReadonlyArray<string | null>;
  /** Travas da guarda estendida deste registro. */
  holds?: readonly RetentionHoldReason[];
}

export interface RetentionDecision {
  policyClass: RetentionPolicyClass;
  policyVersion: number;
  legalBasis: string;
  /** AAAA-MM-DD do fim da guarda; `null` = em guarda estendida (o prazo não corre). */
  until: string | null;
  held: boolean;
  holds: RetentionHoldReason[];
}

export class RetentionPolicyError extends Error {
  constructor(readonly code: 'PRIVACY_RETENTION_DATE_INVALID' | 'PRIVACY_RETENTION_CLASS_UNKNOWN' | 'PRIVACY_RETENTION_RULE_MISMATCH') {
    super(code);
    this.name = 'RetentionPolicyError';
  }
}

/** Vigente = a maior versão da classe (a mesma escolha de `privacy_retention_until`: ORDER BY version DESC LIMIT 1). */
const POLICY_BY_CLASS: ReadonlyMap<RetentionPolicyClass, RetentionPolicy> = new Map(
  [...RETENTION_POLICIES].sort((a, b) => a.version - b.version).map((policy) => [policy.policyClass, policy]),
);

/** A política vigente da classe. */
export function retentionPolicy(policyClass: RetentionPolicyClass): RetentionPolicy {
  const policy = POLICY_BY_CLASS.get(policyClass);
  if (!policy) throw new RetentionPolicyError('PRIVACY_RETENTION_CLASS_UNKNOWN');
  return policy;
}

/**
 * O prazo vigente da classe (dias, meses ou anos), para a rotina que apaga usar o MESMO valor do catálogo. A rotina diz a regra
 * que sabe aplicar; se a classe mudar de regra, falha ao carregar em vez de apagar com o prazo errado.
 */
export function retentionTermOf(policyClass: RetentionPolicyClass, rule: 'dias' | 'meses' | 'fim_do_ano'): number {
  const policy = retentionPolicy(policyClass);
  if (policy.rule !== rule || policy.amount === null) throw new RetentionPolicyError('PRIVACY_RETENTION_RULE_MISMATCH');
  return policy.amount;
}

/** A classe do registro de guarda pela fonte. */
export function retentionClassOfSource(source: RetentionRecordSource): RetentionPolicyClass {
  const policyClass = (RETENTION_SOURCE_CLASS as Record<string, RetentionPolicyClass | undefined>)[source];
  if (!policyClass) throw new RetentionPolicyError('PRIVACY_RETENTION_CLASS_UNKNOWN');
  return policyClass;
}

/** AAAA-MM-DD (ou o começo de um ISO) com um dia que existe, entre 1900 e 9000. */
export function retentionDate(value: string): string {
  const date = typeof value === 'string' ? value.slice(0, 10) : '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!match) throw new RetentionPolicyError('PRIVACY_RETENTION_DATE_INVALID');
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1900 || year > 9000 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RetentionPolicyError('PRIVACY_RETENTION_DATE_INVALID');
  }
  return date;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoOf(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(year, month - 1, day) + days * 86_400_000);
  return isoOf(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const index = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(index / 12);
  const targetMonth = index - targetYear * 12 + 1;
  return isoOf(targetYear, targetMonth, Math.min(day, daysInMonth(targetYear, targetMonth)));
}

function latest(dates: readonly string[]): string | null {
  return dates.reduce<string | null>((max, date) => (max === null || date > max ? date : max), null);
}

/**
 * Até quando a classe guarda o registro (a mesma conta de `dz23_private.privacy_retention_until`):
 * regra da classe → o maior com os ligados (`followsLinked`/`maior_ligado`) → `null` se há trava (classe com guarda
 * estendida) ou se um ligado está em guarda estendida.
 */
export function retentionUntil(policyClass: RetentionPolicyClass, input: RetentionInput): RetentionDecision {
  return retentionUntilOf(retentionPolicy(policyClass), input);
}

/** A mesma conta para uma versão específica (a que estava vigente quando o registro foi gravado). */
export function retentionUntilOf(policy: RetentionPolicy, input: RetentionInput): RetentionDecision {
  const linked = input.linkedUntil ?? [];
  const holds = policy.extendedHold ? [...new Set(input.holds ?? [])] : [];
  const decision = (until: string | null): RetentionDecision => ({
    policyClass: policy.policyClass, policyVersion: policy.version, legalBasis: policy.legalBasis, until, held: until === null, holds,
  });
  // Junção F5 onda 1 (PEND-85): prazo a validar — não vence, com ou sem ligado (o mesmo ramo da função do banco).
  // FIX-F5-O1: decide ANTES de validar a data do fato (OS ainda sem conclusão), na mesma ordem da função do banco.
  if (policy.rule === 'indeterminado') return decision(null);
  const fact = retentionDate(input.factDate);
  const linkedHeld = (policy.followsLinked || policy.rule === 'maior_ligado') && policy.extendedHold && linked.some((date) => date === null);
  if (holds.length > 0 || linkedHeld) return decision(null);
  const linkedDates = linked.filter((date): date is string => date !== null).map(retentionDate);
  const amount = policy.amount ?? 0;
  let until: string;
  switch (policy.rule) {
    case 'fim_do_ano': until = isoOf(Number(fact.slice(0, 4)) + amount, 12, 31); break;
    case 'dias': until = addDays(fact, amount); break;
    case 'meses': until = addMonths(fact, amount); break;
    case 'maior_ligado':
      if (linkedDates.length === 0) return decision(null);
      until = latest([fact, ...linkedDates])!;
      break;
  }
  if (policy.followsLinked) until = latest([until, ...linkedDates])!;
  return decision(until);
}

/** Venceu: tem prazo (não está em guarda estendida) e o prazo já passou (`today` = AAAA-MM-DD da data de negócio). */
export function isRetentionExpired(decision: Pick<RetentionDecision, 'until'>, today: string): boolean {
  return decision.until !== null && decision.until < retentionDate(today);
}
