/**
 * F3-I2 — textos, dinheiro, datas e a lista de bancos das telas de contas bancárias.
 *
 * Dinheiro é sempre centavos inteiros (`*Cents`); aqui só se converte de e para o texto que a
 * pessoa vê ou digita. Nenhuma conta com ponto flutuante: reais viram centavos por leitura do
 * texto, não por multiplicação.
 */
import { MAX_MONEY_CENTS } from "../../../backend/shared/src/money";

export const BANK_ACCOUNT_KINDS = ["corrente", "poupanca", "caixa", "cartao_credito", "aplicacao", "pagamento"] as const;
export type BankAccountKind = (typeof BANK_ACCOUNT_KINDS)[number];

export const ACCOUNT_KIND_LABELS: Readonly<Record<BankAccountKind, string>> = {
  corrente: "Conta corrente",
  poupanca: "Poupança",
  caixa: "Caixa (dinheiro)",
  cartao_credito: "Cartão de crédito",
  aplicacao: "Aplicação",
  pagamento: "Conta de pagamento",
};

/** Tipos que não têm banco, agência nem número. */
export function kindHasBankData(kind: BankAccountKind): boolean {
  return kind !== "caixa";
}

/* ------------------------------------------------------------------------------------------------
 * Dinheiro
 * ---------------------------------------------------------------------------------------------- */

function groupThousands(whole: number): string {
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/gu, ".");
}

/** Centavos → "1.234,56" (campo de digitação, com sinal quando negativo). */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${groupThousands(Math.trunc(abs / 100))},${String(abs % 100).padStart(2, "0")}`;
}

/** Centavos → "R$ 1.234,56" ("-R$ 10,00" quando negativo). */
export function formatCents(cents: number): string {
  const text = centsToInput(Math.abs(cents));
  return `${cents < 0 ? "-" : ""}R$ ${text}`;
}

export interface MoneyInputOptions {
  /** Aceita sinal de menos (saldo inicial de conta no vermelho). */
  allowNegative?: boolean;
  /** Campo vazio vale zero (em vez de pedir o valor). */
  allowEmpty?: boolean;
  /** O valor tem de ser maior que zero (transferência). */
  positive?: boolean;
}

export type MoneyParse = { cents: number } | { error: string };

/** "1.058,27", "R$ 10,5", "350", "-250,00" → centavos inteiros, ou a mensagem do problema. */
export function parseMoneyInput(text: string, options: MoneyInputOptions = {}): MoneyParse {
  const raw = text.replace(/R\$/giu, "").replace(/\s/gu, "");
  if (raw === "") return options.allowEmpty ? { cents: 0 } : { error: "Digite o valor." };
  const negative = raw.startsWith("-");
  const body = negative ? raw.slice(1) : raw;
  const match = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d*))?$/u.exec(body) ?? /^(\d+)\.(\d+)$/u.exec(body);
  if (!match) return { error: "Digite o valor em reais (ex.: 1.250,00)." };
  const whole = match[1]!.replace(/\./gu, "");
  const fraction = match[2] ?? "";
  if (fraction.length > 2) return { error: "Use no máximo 2 casas depois da vírgula." };
  if (negative && !options.allowNegative) return { error: "O valor não pode ser negativo." };
  const magnitude = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(magnitude) || magnitude > MAX_MONEY_CENTS) return { error: "Valor acima do limite permitido." };
  if (options.positive && magnitude === 0) return { error: "O valor precisa ser maior que zero." };
  return { cents: negative && magnitude !== 0 ? -magnitude : magnitude };
}

/* ------------------------------------------------------------------------------------------------
 * Datas e tempo
 * ---------------------------------------------------------------------------------------------- */

const BR_DATE = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });

/** "2026-12-03" → "03/12/2026" (data pura, sem fuso); data e hora ISO → dia de Brasília. */
export function formatDateBR(value: string | null | undefined): string {
  if (!value) return "—";
  const pure = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (pure) return `${pure[3]}/${pure[2]}/${pure[1]}`;
  const time = Date.parse(value);
  return Number.isNaN(time) ? "—" : BR_DATE.format(new Date(time));
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "agora há pouco", "há 5 minutos", "há 2 horas", "há 3 dias"; passado de 30 dias vira "em dd/mm/aaaa". */
export function timeAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "nunca";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "nunca";
  const seconds = Math.max(0, Math.floor((now.getTime() - time) / 1000));
  if (seconds < 60) return "agora há pouco";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `há ${plural(minutes, "minuto", "minutos")}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${plural(hours, "hora", "horas")}`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `há ${plural(days, "dia", "dias")}`;
  return `em ${formatDateBR(iso)}`;
}

/* ------------------------------------------------------------------------------------------------
 * Bancos (código do Banco Central com busca por nome)
 * ---------------------------------------------------------------------------------------------- */

export interface Bank {
  code: string;
  name: string;
}

export const BANKS: readonly Bank[] = [
  { code: "001", name: "Banco do Brasil" },
  { code: "237", name: "Bradesco" },
  { code: "341", name: "Itaú Unibanco" },
  { code: "104", name: "Caixa Econômica Federal" },
  { code: "033", name: "Santander" },
  { code: "260", name: "Nubank" },
  { code: "077", name: "Inter" },
  { code: "756", name: "Sicoob" },
  { code: "748", name: "Sicredi" },
  { code: "336", name: "C6 Bank" },
  { code: "290", name: "PagBank" },
  { code: "380", name: "PicPay" },
  { code: "197", name: "Stone" },
  { code: "403", name: "Cora" },
  { code: "212", name: "Banco Original" },
  { code: "208", name: "BTG Pactual" },
  { code: "422", name: "Safra" },
  { code: "655", name: "Votorantim (BV)" },
  { code: "623", name: "Banco Pan" },
  { code: "735", name: "Neon" },
  { code: "364", name: "Efí (Gerencianet)" },
  { code: "136", name: "Unicred" },
  { code: "133", name: "Cresol" },
  { code: "085", name: "Ailos" },
  { code: "041", name: "Banrisul" },
  { code: "070", name: "BRB" },
  { code: "004", name: "Banco do Nordeste" },
  { code: "003", name: "Banco da Amazônia" },
  { code: "037", name: "Banpará" },
  { code: "121", name: "Agibank" },
  { code: "218", name: "BS2" },
  { code: "633", name: "Rendimento" },
  { code: "637", name: "Sofisa" },
  { code: "654", name: "Digimais" },
  { code: "389", name: "Mercantil do Brasil" },
  { code: "745", name: "Citibank" },
  { code: "332", name: "Acesso Soluções de Pagamento" },
];

const BY_CODE = new Map(BANKS.map((bank) => [bank.code, bank]));
const MOST_USED = ["001", "237", "341", "104", "033", "260", "077", "756"];
const MAX_SUGGESTIONS = 8;

function plain(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/gu, "").toLowerCase();
}

export function bankName(code: string | null | undefined): string | null {
  if (!code) return null;
  return BY_CODE.get(code)?.name ?? null;
}

/** "341 · Itaú Unibanco"; código fora da lista aparece só como o código. */
export function bankLabel(code: string | null | undefined): string {
  if (!code) return "";
  const name = bankName(code);
  return name ? `${code} · ${name}` : code;
}

/** Sugestões do campo Banco: pelo nome (sem acento nem caixa) ou pelo começo do código. */
export function searchBanks(query: string): Bank[] {
  const text = plain(query.trim());
  if (!text) return MOST_USED.map((code) => BY_CODE.get(code)!).slice(0, MAX_SUGGESTIONS);
  const byCode = BANKS.filter((bank) => bank.code.startsWith(text));
  const byName = BANKS.filter((bank) => !bank.code.startsWith(text) && plain(bank.name).includes(text));
  return [...byCode, ...byName].slice(0, MAX_SUGGESTIONS);
}
