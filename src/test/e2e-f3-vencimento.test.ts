import { describe, expect, it } from "vitest";

import { planDreMonth } from "../../e2e/helpers/f3-vencimento";
import { isBankingDay, nextBankingDay } from "../../backend/shared/src/banking-calendar";
import { DEFAULT_CHARGE_TERMS, computeAmountDue } from "../../backend/shared/src/finance";

/**
 * FIX-J3A: o roteiro e2e "DRE, fluxo e saldo" (`e2e/f3-dre-fluxo-saldo.spec.ts`) escolhia o 1º vencimento em "hoje − 2 dias". Quando
 * isso caía em sábado/domingo (hoje = segunda ou domingo), a regra de produto (`computeAmountDue`) empurra o vencimento para o próximo dia
 * útil e a tela não mostra "Atrasada há 2 dias" (o teste falhava, 21/12/2026, uma segunda). `planDreMonth` escolhe um vencimento que é dia
 * útil, com a baixa 2 dias depois: este teste varre TODOS os dias de 2026 e 2027 e prova, pela própria regra de produto, que o atraso
 * é de 2 dias e o total é R$ 408,27 em qualquer dia da semana. Dados SINTÉTICOS.
 */
function allDays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += 86_400_000) {
    days.push(new Date(time).toISOString().slice(0, 10));
  }
  return days;
}
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();
const DAYS = allDays("2026-01-01", "2027-12-31");

describe("e2e f3: datas do roteiro DRE, fluxo e saldo", () => {
  it("o plano antigo (vencimento = hoje − 2) falha justamente quando cai em dia sem expediente: reproduz o defeito", () => {
    const broken = DAYS.filter((today) => {
      const due = addDays(today, -2);
      return computeAmountDue({ openCents: 40_000, dueDate: due, payDate: today, terms: DEFAULT_CHARGE_TERMS }).lateDays === 0;
    });
    expect(broken.length).toBeGreaterThan(100);
    expect(broken).toContain("2026-12-21"); // segunda-feira: hoje − 2 = sábado 19/12 (a falha de 21/12/2026)
    expect(weekday("2026-12-21")).toBe(1);
  });

  it("com o plano novo, em todo dia do plano o título está atrasado 2 dias e o total é R$ 408,27", () => {
    let planned = 0;
    for (const today of DAYS) {
      const plan = planDreMonth(today);
      if (!plan.ok) {
        expect(plan.motivo).toEqual(expect.any(String));
        continue;
      }
      planned += 1;
      expect(isBankingDay(plan.firstDue), `${today}: vencimento ${plan.firstDue} é dia útil`).toBe(true);
      expect(plan.payDate <= today, `${today}: a baixa (${plan.payDate}) não é no futuro`).toBe(true);
      expect(plan.firstDue.slice(0, 7)).toBe(plan.month);
      expect(plan.payDate.slice(0, 7)).toBe(plan.month);
      const due = computeAmountDue({ openCents: 40_000, dueDate: plan.firstDue, payDate: plan.payDate, terms: DEFAULT_CHARGE_TERMS });
      expect(due, `${today}`).toMatchObject({ lateDays: 2, fineCents: 800, interestCents: 27, totalCents: 40_827 });
      // Parcelas 2 e 3: a cada `gap` dias, depois de hoje (previstas) e dentro do mês, mesmo indo ao próximo dia útil.
      for (const n of [1, 2]) {
        const installment = addDays(plan.firstDue, plan.gap * n);
        expect(installment > today, `${today}: parcela ${n + 1} (${installment}) vence depois de hoje`).toBe(true);
        expect(nextBankingDay(installment).slice(0, 7)).toBe(plan.month);
      }
    }
    expect(planned).toBeGreaterThan(DAYS.length * 0.7);
  });

  it("cada dia da semana tem dias em que o roteiro roda (nenhum dia da semana fica sempre pulado), em todos os meses", () => {
    for (let day = 0; day <= 6; day += 1) {
      const running = DAYS.filter((today) => weekday(today) === day && planDreMonth(today).ok);
      expect(running.length, `dia da semana ${day}`).toBeGreaterThan(50);
    }
    const months = new Set(DAYS.filter((today) => planDreMonth(today).ok).map((today) => today.slice(0, 7)));
    expect(months.size).toBe(24);
  });

  it("segunda-feira 21/12/2026: vencimento na sexta 18/12, baixa no domingo 20/12, parcelas 24/12.. no mês", () => {
    expect(planDreMonth("2026-12-21")).toMatchObject({ ok: true, firstDue: "2026-12-18", payDate: "2026-12-20", month: "2026-12" });
    expect(planDreMonth("2026-12-21").gap).toBeGreaterThanOrEqual(4);
  });

  it("feriado nacional nunca é o vencimento: 23/04/2026 (hoje − 2 = 21/04, Tiradentes) usa a segunda 20/04", () => {
    expect(planDreMonth("2026-04-23")).toMatchObject({ ok: true, firstDue: "2026-04-20", payDate: "2026-04-22" });
  });

  it("nos primeiros dias do mês, em que o vencimento útil cairia no mês anterior, o roteiro se declara pulado com o motivo", () => {
    expect(planDreMonth("2026-12-02")).toMatchObject({ ok: false, motivo: expect.stringContaining("mês anterior") });
  });
});
