import type { AmountDue, CategoryOption, OpenTitle, ReconciliationKind, ReconciliationRule, ReconciliationSummaryData, SuggestedInstallment, Suggestion } from "./api";
import { existingSettlementHeadline, existingSettlementInfo, formatCents, formatDayMonth } from "./format";

/**
 * F3-I3 — os textos em português simples da conciliação, separados dos componentes: explicação da sugestão, conta da baixa escolhida
 * à mão, o que "Desfazer" vai fazer, por que há diferença no resumo e quem fez o quê.
 */

/** O que a tela sabe para explicar a sugestão com nomes (pode faltar: a sugestão continua com o texto do servidor). */
export interface SuggestionLookups {
  installments: ReadonlyMap<string, OpenTitle>;
  rules: ReadonlyMap<string, ReconciliationRule>;
  categories: ReadonlyMap<string, CategoryOption>;
}

export interface SuggestionDescription {
  title: string;
  detail: string | null;
  /** Parcelas com a conta de multa, juros e desconto (só baixa nova ou várias). */
  breakdown: Array<{ key: string; label: string; installment: SuggestedInstallment }>;
  /** Frases do servidor sobre o porquê (sem a repetida no título). */
  reasons: string[];
  providerFee: boolean;
}

export function installmentLabel(title: OpenTitle | undefined): string {
  if (!title) return "Parcela em aberto";
  const who = title.partyName ? `${title.partyName} — ` : "";
  return `${who}${title.description} (parcela ${title.number} de ${title.installmentsCount}, vence em ${formatDayMonth(title.dueDate)})`;
}

export function describeSuggestion(suggestion: Suggestion, lookups: SuggestionLookups): SuggestionDescription {
  const base = { breakdown: [] as SuggestionDescription["breakdown"], providerFee: false };
  switch (suggestion.kind) {
    case "baixa_existente": {
      const info = existingSettlementInfo(suggestion.reasons, suggestion.origin);
      return {
        ...base,
        title: existingSettlementHeadline(info),
        detail: info ? (info.providerFee ? "Lançada junto com a cobrança paga; falta só ligar à linha do extrato." : info.description || null) : null,
        reasons: suggestion.reasons.slice(1),
        providerFee: info?.providerFee ?? false,
      };
    }
    case "baixa_nova":
    case "baixa_multipla": {
      const installments = suggestion.installments ?? [];
      const breakdown = installments.map((installment) => ({
        key: installment.installmentId,
        label: installmentLabel(lookups.installments.get(installment.installmentId)),
        installment,
      }));
      const title = suggestion.kind === "baixa_multipla"
        ? `Dar baixa em ${installments.length} parcelas de uma vez`
        : installments.length === 1 && lookups.installments.has(installments[0]!.installmentId)
          ? `Dar baixa em “${lookups.installments.get(installments[0]!.installmentId)!.description}”`
          : "Dar baixa na parcela em aberto";
      return { ...base, title, detail: null, breakdown, reasons: suggestion.reasons };
    }
    case "transferencia":
      return { ...base, title: "É uma transferência entre contas da empresa", detail: null, reasons: suggestion.reasons };
    case "titulo_novo_por_regra": {
      const document = suggestion.proposedDocument;
      const rule = suggestion.ruleId ? lookups.rules.get(suggestion.ruleId) : undefined;
      const category = document ? lookups.categories.get(document.categoryId) : undefined;
      const noun = document?.direction === "receber" ? "uma receita" : "uma despesa";
      return {
        ...base,
        title: `Criar ${noun} pela regra aprendida${rule ? ` “${rule.matchText}”` : ""}`,
        detail: category ? `Categoria: ${category.name}` : null,
        reasons: suggestion.reasons,
      };
    }
    case "duplicata":
      return { ...base, title: "É a mesma transação de outra linha já conciliada", detail: "Veio do arquivo e do banco conectado. Ignore esta como duplicata.", reasons: [] };
  }
}

type Plan = { ok: true; installment: SuggestedInstallment; partial: boolean } | { ok: false; reason: string };

/** Monta a baixa de uma parcela escolhida à mão: o devido na data do extrato, ou o pagamento parcial do valor da linha. */
export function planManualPick(amountCents: number, title: Pick<OpenTitle, "installmentId" | "openCents">, due: AmountDue): Plan {
  if (due.totalCents === amountCents) {
    return {
      ok: true,
      partial: false,
      installment: { installmentId: title.installmentId, principalCents: due.principalCents, fineCents: due.fineCents, interestCents: due.interestCents, discountCents: due.discountCents },
    };
  }
  if (amountCents > 0 && amountCents <= title.openCents) {
    return { ok: true, partial: true, installment: { installmentId: title.installmentId, principalCents: amountCents, fineCents: 0, interestCents: 0, discountCents: 0 } };
  }
  return {
    ok: false,
    reason: `O valor do extrato (${formatCents(amountCents)}) é maior que o devido nesta parcela (${formatCents(due.totalCents)}). Escolha outra parcela ou crie um lançamento.`,
  };
}

/** O que desfazer vai fazer, em português simples, ANTES de a pessoa confirmar. */
export function undoEffects(kind: ReconciliationKind, itemCount: number): string[] {
  const back = "A linha do extrato volta para “A conciliar”.";
  switch (kind) {
    case "baixa_nova":
      return [`${itemCount > 1 ? `As ${itemCount} baixas feitas` : "A baixa feita"} nas parcelas ${itemCount > 1 ? "serão estornadas" : "será estornada"} (as parcelas voltam a ficar em aberto).`, back];
    case "titulo_novo":
      return ["A baixa será estornada e o título criado por esta conciliação será cancelado.", back];
    case "baixa_existente":
      return ["A baixa que já existia continua como está: só o vínculo com esta linha do extrato é desfeito.", back];
    case "transferencia":
      return ["A transferência entre contas será estornada, e as duas linhas do extrato (saída e entrada) voltam para “A conciliar”."];
    case "ignorada":
      return ["Nada é estornado: a linha deixa de ser ignorada.", back];
  }
}

/** Explica a diferença com as linhas que ainda não foram conciliadas (o razão não tem essas linhas). */
export function explainDifference(summary: ReconciliationSummaryData): { tone: "ok" | "pendencias" | "atencao"; text: string } | null {
  const difference = summary.differenceCents;
  if (difference === null) return null;
  if (difference === 0) return { tone: "ok", text: "O saldo do banco e o do DZ23 estão iguais." };
  const pendingNet = summary.pendingInCents - summary.pendingOutCents;
  if (summary.pendingCount > 0 && difference === pendingNet) {
    return {
      tone: "pendencias",
      text: `A diferença vem das ${summary.pendingCount} linhas ainda sem conciliar (entradas ${formatCents(summary.pendingInCents)}, saídas ${formatCents(summary.pendingOutCents)}). Quando todas forem conciliadas, ela some.`,
    };
  }
  return {
    tone: "atencao",
    text: `Só ${formatCents(pendingNet)} da diferença vem das linhas sem conciliar. Confira lançamentos feitos à mão, o saldo inicial da conta ou linhas ignoradas.`,
  };
}

/**
 * Quem fez: o nome de exibição que o servidor manda (`byName`); sem nome, "o DZ23, sozinho" nas automáticas
 * (`auto` ou id "sistema:…") e, para pessoa sem nome cadastrado, o começo do id.
 */
export function whoLabel(by: string, byName?: string | null, auto = false): string {
  const name = byName?.trim();
  if (name) return name;
  if (auto || by.startsWith("sistema")) return "o DZ23, sozinho";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/iu.test(by)) return `usuário ${by.slice(0, 8)}`;
  return by;
}

export const KIND_LABEL: Record<ReconciliationKind, string> = {
  baixa_nova: "Baixa feita nas parcelas",
  baixa_existente: "Ligada à baixa que já existia",
  titulo_novo: "Lançamento criado a partir da linha",
  transferencia: "Transferência entre contas",
  ignorada: "Ignorada",
};

