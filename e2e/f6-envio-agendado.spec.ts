import { expect } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, closePeople, control, dbNumber, dbSelect, newCompany, openPerson, record, rowWith, runReportsWorker, seed, setServerClock, shot,
} from "./helpers/f6-aceite";

/**
 * F6-J2, passo 4 — "Envio agendado com autorização e auditoria". O provedor de e-mail é o simulador local (contrato), nunca um real:
 * a prova com provedor de verdade é BLOCKED_BY_EXTERNAL_DEPENDENCY (PEND-91).
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

type Email = { to: string | string[]; subject: string; text: string };

test("passo 4: agenda, autoriza, envia uma vez só o link e pula quem não tem acesso", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-envio", info, ["financeiro", "vendedor"]);
  await seed(probe, company, "principal");
  const users = company.users;
  const mine = async () => (await control<{ emails: Email[] }>(probe, "/emails")).emails.filter((mail) => Object.values(users).some((user) => String(mail.to).includes(user.email)));
  const name = "Compras da semana SINTETICO";
  const financeiro = await openPerson(browser, info, company, "financeiro");
  let reader = financeiro;

  await test.step("financeiro agenda toda segunda às 09:00 e fica aguardando autorização", async () => {
    const { page } = financeiro;
    await page.goto(`${REPORTS}?aba=envios`);
    await page.getByRole("button", { name: "Novo envio" }).click();
    const panel = page.getByRole("dialog", { name: "Novo envio agendado" });
    await panel.getByLabel("Nome do envio").fill(name);
    await panel.getByLabel("Relatório", { exact: true }).selectOption("compras");
    await panel.getByLabel("Formato").selectOption("csv");
    await panel.getByLabel("Frequência").selectOption({ label: "Toda semana" }).catch(() => panel.getByLabel("Frequência").selectOption("semanal"));
    await panel.getByLabel("Dia da semana").selectOption("1");
    await panel.getByLabel("Horário").fill("09:00");
    for (const key of ["dono", "financeiro", "vendedor"] as const) await panel.getByRole("checkbox", { name: new RegExp(users[key]!.name, "u") }).check();
    await shot(financeiro, info, "envio-novo");
    await panel.getByRole("button", { name: "Salvar envio" }).click();
    await expect(rowWith(page, "Envios agendados", name)).toContainText("Aguardando autorização");
    // R-F6-01: quem cria não autoriza (nem vê o botão).
    await expect(page.getByRole("button", { name: `Autorizar ${name}` })).toHaveCount(0);
    await shot(financeiro, info, "envio-aguardando", true);
  });
  await test.step("sem autorização, a rotina não manda nada", async () => {
    await runReportsWorker(probe, company, "envio-agendado-relatorios", "2026-12-21T12:05:00.000Z");
    expect(await mine()).toEqual([]);
    expect(await dbNumber(probe, company, "SELECT count(*)::text AS n FROM public.report_deliveries")).toBe(0);
  });

  const dono = await openPerson(browser, info, company, "dono");
  await test.step("dono confere a prévia e autoriza", async () => {
    const { page } = dono;
    await page.goto(`${REPORTS}?aba=envios`);
    await page.getByRole("button", { name: `Autorizar ${name}` }).click();
    const dialog = page.getByRole("dialog", { name: "Autorizar envio agendado" });
    await expect(dialog.getByRole("list", { name: "Próximos envios" })).toContainText("21/12/2026 09:00");
    const receivers = dialog.getByRole("list", { name: "Quem recebe" }).getByRole("listitem");
    await expect(receivers).toHaveCount(3);
    // R-F6-01: quem autoriza vê ANTES quem ficará de fora (a entrega dela sai pulada, mais abaixo).
    await expect(receivers.filter({ hasText: "não vai receber" })).toHaveText([`${users.vendedor!.name} — sem acesso a este relatório, não vai receber`]);
    await shot(dono, info, "envio-autorizar", true);
    await dialog.getByRole("button", { name: "Autorizar envio" }).click();
    await expect(rowWith(page, "Envios agendados", name)).toContainText("Ativo");
  });

  await test.step("na hora marcada saem 2 e-mails, só com o link; rodar de novo não manda outro", async () => {
    await runReportsWorker(probe, company, "envio-agendado-relatorios", "2026-12-21T12:05:00.000Z");
    const sent = await mine();
    record(info, "envio-emails", sent);
    expect(sent.map((mail) => String(mail.to)).sort()).toEqual([users.dono!.email, users.financeiro!.email].sort());
    for (const mail of sent) {
      expect(mail.subject).toContain(name);
      expect(mail.text).toMatch(/\/dashboard\/relatorios\?aba=exportacoes&id=[0-9a-f-]{36}/u);
      expect(mail.text, "nenhum número do relatório no corpo do e-mail").not.toMatch(/R\$|\d,\d{2}\b/u);
      expect(Object.keys(mail)).not.toContain("attachments");
    }
    await runReportsWorker(probe, company, "envio-agendado-relatorios", "2026-12-21T12:10:00.000Z");
    expect(await mine()).toHaveLength(2);
  });

  await test.step("a tela mostra as entregas: duas enviadas e a de quem não vê compras pulada", async () => {
    const { page } = dono;
    await page.reload();
    await page.getByRole("button", { name: `Entregas de ${name}` }).click();
    await expect(rowWith(page, "Entregas", "Enviada")).toHaveCount(2);
    await expect(rowWith(page, "Entregas", users.vendedor!.name)).toContainText("Pulada — sem acesso");
    await shot(dono, info, "envio-entregas", true);
  });
  await test.step("o link do e-mail abre o arquivo para quem recebeu", async () => {
    const link = /\/dashboard\/relatorios\?aba=exportacoes&id=[0-9a-f-]{36}/u.exec((await mine()).find((mail) => String(mail.to).includes(users.financeiro!.email))!.text)![0];
    // O link do arquivo vale 5 minutos no relógio REAL do armazenamento: a API passa a usar o real neste último passo.
    await closePeople([financeiro, dono], info, company);
    await setServerClock(probe, null);
    reader = await openPerson(browser, info, company, "financeiro", { now: null });
    await reader.page.goto(link);
    const box = reader.page.getByRole("region", { name: "Arquivo do link que você abriu" });
    await expect(box).toContainText("Compras");
    const [file] = await Promise.all([reader.page.waitForEvent("download"), box.getByRole("button", { name: "Baixar Compras em CSV" }).click()]);
    expect(await file.failure()).toBeNull();
    await shot(reader, info, "envio-link-aberto");
  });
  await test.step("trilha completa, na ordem", async () => {
    const trail = await dbSelect<{ action: string }>(probe, company, "SELECT action, summary FROM public.audit_trail WHERE action LIKE 'reports.schedule.%' OR action LIKE 'reports.delivery.%' ORDER BY occurred_at, id");
    record(info, "envio-trilha", trail);
    const count = (action: string) => trail.filter((item) => item.action === action).length;
    expect({ criado: count("reports.schedule.created"), autorizado: count("reports.schedule.authorized"), reservada: count("reports.delivery.reserved"), enviada: count("reports.delivery.sent"), pulada: count("reports.delivery.skipped") })
      .toEqual({ criado: 1, autorizado: 1, reservada: 2, enviada: 2, pulada: 1 });
  });
  await closePeople([reader], info, company);
});
