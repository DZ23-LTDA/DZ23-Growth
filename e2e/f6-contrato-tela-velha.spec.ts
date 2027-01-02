import { expect } from "@playwright/test";

import { test } from "./helpers/jornada";
import type { WorkerResult } from "./helpers/f5-aceite";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, api, closePeople, control, dbSelect, expectOnlyPanelNotice, newCompany, openPerson, openRoute, plain, record, seed, setServerClock, shot, type Person,
} from "./helpers/f6-aceite";

/** F6-J2 — contrato aberto numa tela velha: o reajuste mudou (outra janela) ou já foi aplicado (rotina agendada real) antes de salvar. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

test("contrato: salvar com a tela velha avisa, não perde o que foi digitado e não desfaz o reajuste", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-reaj", info);
  const { contrato } = await seed<{ contrato: string }>(probe, company, "reajuste");
  const billing = async (now: string) => {
    const result = await control<WorkerResult>(probe, "/worker", { company: company.key, script: "worker:contratos", now });
    expect(result.code, result.tail.join(" | ").slice(0, 800)).toBe(0);
  };
  const stored = async () => (await dbSelect<{ status: string; percent: string; after: number; price: number }>(probe, company, `SELECT a.status, a.accumulated_percent::numeric(9,2)::text AS percent,
      round(a.after_amount * 100)::int AS after, round(i.unit_price * 100)::int AS price FROM public.sales_contract_adjustments a JOIN public.sales_contract_items i ON i.contract_id = a.contract_id`));
  await billing(PLAN_NOW);
  expect(await stored()).toEqual([{ status: "proposto", percent: "10.00", after: 27_500, price: 25_000 }]);

  const open = async (person: Person) => {
    await openRoute(person.page, `/dashboard/vendas?contrato=${contrato}`);
    const panel = person.page.getByRole("dialog", { name: /^Contrato nº/u });
    await expect(panel).toContainText(/Reajuste proposto/u);
    return panel;
  };
  const type = async (panel: Awaited<ReturnType<typeof open>>, percent: string) => {
    await panel.getByRole("button", { name: "Editar percentual" }).click();
    await panel.getByLabel("Novo percentual (%)").fill(percent);
  };
  const dono = await openPerson(browser, info, company, "dono");
  const other = await openPerson(browser, info, company, "dono");
  const panel = await open(dono);
  const seen: Record<string, string> = {};

  await test.step("outra janela mudou o percentual: aviso com o valor atual ao lado do digitado; gravar por cima é decisão da pessoa", async () => {
    await type(panel, "3,5");
    const second = await open(other);
    await type(second, "9");
    await second.getByRole("button", { name: "Salvar percentual" }).click();
    await expect(second.getByLabel("Novo percentual (%)")).toHaveCount(0);

    await panel.getByRole("button", { name: "Salvar percentual" }).click();
    const alert = panel.getByRole("alert");
    // 250,00 × 1,09 = 272,50.
    await expect(alert).toContainText(/Agora: R\$\s250,00 → R\$\s272,50 \(9,00\s%\)/u);
    await expect(alert).toContainText(/Você digitou: 3,5\s%/u);
    await expect(panel.getByLabel("Novo percentual (%)")).toHaveValue("3,5");
    expect(await stored()).toEqual([{ status: "proposto", percent: "9.00", after: 27_250, price: 25_000 }]);
    await expectOnlyPanelNotice(dono.page);
    await alert.scrollIntoViewIfNeeded();
    await shot(dono, info, "contrato-tela-velha-mudou", true);
    seen.mudou = await plain(alert);

    await panel.getByRole("button", { name: "Salvar com o meu percentual" }).click();
    await expect(panel.getByLabel("Novo percentual (%)")).toHaveCount(0);
    // 250,00 × 1,035 = 258,75.
    expect(await stored()).toEqual([{ status: "proposto", percent: "3.50", after: 25_875, price: 25_000 }]);
  });

  await test.step("a rotina aplicou o reajuste: a tela diz que já valeu, mostra o digitado e o preço novo fica", async () => {
    await type(panel, "4");
    await billing("2027-01-05T15:00:00.000Z");
    const applied = [{ status: "aplicado", percent: "3.50", after: 25_875, price: 25_875 }];
    expect(await stored()).toEqual(applied);
    await panel.getByRole("button", { name: "Salvar percentual" }).click();
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("já foi aplicado");
    await expect(alert).toContainText(/Agora cada cobrança vale R\$\s258,75/u);
    await expect(alert).toContainText(/Você digitou 4\s%: não foi gravado/u);
    expect(await stored()).toEqual(applied);
    await expectOnlyPanelNotice(dono.page);
    await alert.scrollIntoViewIfNeeded();
    await shot(dono, info, "contrato-tela-velha-aplicado", true);
    seen.aplicado = await plain(alert);
    await panel.getByRole("button", { name: "Entendi" }).click();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    const detail = await api<{ amountCents: number }>(dono.page, "GET", `/api/sales/contracts/${contrato}`);
    expect(detail.data.amountCents).toBe(25_875);
  });
  record(info, "contrato-tela-velha", seen);
  // As duas recusas são o próprio aviso: o servidor não grava por cima do que mudou.
  await closePeople([dono, other], info, company, [/^409 \/api\/sales\/contracts\/[0-9a-f-]+\/adjustments\/[0-9a-f-]+\/edit$/u]);
});

const SHORT_NOTICE = "O aviso do reajuste saiu com menos de 15 dias. O reajuste fica para a próxima cobrança; esta segue com o valor atual.";

test("contrato: a rotina adiou o reajuste durante a edição; o digitado aparece como não gravado e o preço não muda", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-adia", info);
  const { contrato } = await seed<{ contrato: string }>(probe, company, "reajuste");
  const billing = async (now: string) => {
    const result = await control<WorkerResult>(probe, "/worker", { company: company.key, script: "worker:contratos", now });
    expect(result.code, result.tail.join(" | ").slice(0, 800)).toBe(0);
  };
  const stored = async () => (await dbSelect<{ status: string; note: string; price: number }>(probe, company, `SELECT a.status, a.note, round(i.unit_price * 100)::int AS price
      FROM public.sales_contract_adjustments a JOIN public.sales_contract_items i ON i.contract_id = a.contract_id WHERE a.competence = '2027-01'`));
  // Proposto só 8 dias antes da geração (05/01): sem os 15 dias de aviso, a rotina adia em vez de aplicar.
  await billing("2026-12-28T15:00:00.000Z");
  expect(await stored()).toEqual([{ status: "proposto", note: "Percentual fixo do contrato", price: 25_000 }]);

  const dono = await openPerson(browser, info, company, "dono");
  await openRoute(dono.page, `/dashboard/vendas?contrato=${contrato}`);
  const panel = dono.page.getByRole("dialog", { name: /^Contrato nº/u });
  await panel.getByRole("button", { name: "Editar percentual" }).click();
  await panel.getByLabel("Novo percentual (%)").fill("4");
  await billing("2027-01-05T15:00:00.000Z");
  const deferred = await stored();
  expect(deferred).toMatchObject([{ status: "adiado", price: 25_000 }]);
  await panel.getByRole("button", { name: "Salvar percentual" }).click();
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("O reajuste de janeiro de 2027 já foi adiado");
  // J2-D18: percentual fixo não depende de índice; o motivo é o prazo do aviso, no aviso e no cartão.
  await expect(alert).toContainText(SHORT_NOTICE);
  await expect(alert).not.toContainText(/índice/iu);
  await expect(alert).toContainText(/Agora cada cobrança vale R\$\s250,00/u);
  await expect(alert).toContainText(/Você digitou 4\s%: não foi gravado/u);
  await expectOnlyPanelNotice(dono.page);
  await alert.scrollIntoViewIfNeeded();
  await shot(dono, info, "contrato-reajuste-adiado", true);
  const text = await plain(alert);
  await panel.getByRole("button", { name: "Entendi" }).click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  const card = panel.getByText("Reajuste de janeiro de 2027 adiado").locator("..");
  await expect(card).toContainText(SHORT_NOTICE);
  await expect(card).not.toContainText(/índice/iu);
  expect(await stored()).toEqual(deferred);
  record(info, "contrato-reajuste-adiado", { aviso: text, motivoGravado: deferred[0]!.note, cartao: await plain(card) });
  await closePeople([dono], info, company, [/^409 \/api\/sales\/contracts\/[0-9a-f-]+\/adjustments\/[0-9a-f-]+\/edit$/u]);
});

test("J2-D18: reajuste adiado porque o índice não saiu diz isso, e não fala em prazo de aviso", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-indice", info);
  const { contrato } = await seed<{ contrato: string }>(probe, company, "reajuste");
  await control(probe, "/semear", { company: company.key, statements: [["UPDATE public.sales_contracts SET adjustment_mode = 'indice', adjustment_index = 'ipca', adjustment_percent_bp = NULL WHERE id = $1", [contrato]]] });
  // A pilha não alcança o provedor de índices: para a rotina real, o índice do período ainda não saiu.
  const result = await control<WorkerResult>(probe, "/worker", { company: company.key, script: "worker:contratos", now: "2027-01-05T15:00:00.000Z" });
  expect(result.code, result.tail.join(" | ").slice(0, 800)).toBe(0);
  const [stored] = await dbSelect<{ status: string; note: string }>(probe, company, "SELECT status, note FROM public.sales_contract_adjustments WHERE competence = '2027-01'");
  expect(stored).toMatchObject({ status: "adiado", note: expect.stringMatching(/^Reajuste adiado: índice de .+ ainda não publicado\.$/u) });

  const dono = await openPerson(browser, info, company, "dono");
  await openRoute(dono.page, `/dashboard/vendas?contrato=${contrato}`);
  const card = dono.page.getByRole("dialog", { name: /^Contrato nº/u }).getByText("Reajuste de janeiro de 2027 adiado").locator("..");
  await expect(card).toContainText("O índice do período ainda não saiu. A cobrança segue com o valor atual até ele sair; nada é aplicado como zero.");
  await expect(card).not.toContainText("15 dias");
  await card.scrollIntoViewIfNeeded();
  await shot(dono, info, "contrato-indice-nao-publicado");
  record(info, "contrato-indice-nao-publicado", { motivoGravado: stored!.note, cartao: await plain(card) });
  await closePeople([dono], info, company);
});
