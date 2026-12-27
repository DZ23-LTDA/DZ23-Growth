import { expect, test } from "@playwright/test";

import {
  F3_ENABLED,
  F3_SKIP_REASON,
  blockExternalNetwork,
  companyFor,
  control,
  createBankAccount,
  createPersonCustomer,
  createSimpleTitle,
  dbSelect,
  expectCleanRun,
  isoDay,
  login,
  openRoute,
  saveEvidence,
  watchScreenErrors,
} from "./helpers/f3-aceite";

/**
 * F7-FILA-EXTERNA — a cobrança que ficou sem resposta do banco, em 1280 e 390 px, sobre a pilha local da F3 (servidor e banco de verdade, banco parceiro
 * simulado):
 *   - pedido em conferência: a tela diz a hora da próxima, atualizar só confere, e quando o pedido chega a cobrança fica pronta;
 *   - uma segunda cobrança da mesma parcela: aparece com o aviso, e "Cancelar a que sobrou" cancela só ela;
 *   - as duas pagas: uma dá baixa e a outra aparece em "Pagamentos sem título", uma vez.
 */
const PEOPLE = [
  { name: "Cliente Conferência J2", cpf: "529.982.247-25", email: "conferencia.j2@exemplo.test" },
  { name: "Cliente Segunda J2", cpf: "111.444.777-35", email: "segunda.j2@exemplo.test" },
  { name: "Cliente Duas Pagas J2", cpf: "123.456.789-09", email: "duas.pagas.j2@exemplo.test" },
] as const;

type Row = { id: string; status: string; provider_charge_id: string | null };

test.describe("F7: cobrança em conferência e a segunda cobrança da parcela", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("a hora da próxima conferência, cancelar a que sobrou, e cada pagamento num lugar só", async ({ page, context }, testInfo) => {
    const company = companyFor("conferencia", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    const shots: string[] = [];
    const shot = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: sem rolagem para o lado`).toBe(true);
      shots.push(testInfo.outputPath(`${name}.png`));
      await page.screenshot({ path: shots.at(-1)! });
    };
    const chargeOf = async (client: string) => (await dbSelect<Row>(page, company.key, `select c.id, c.status, c.provider_charge_id from public.fin_charges c
      join public.fin_installments i on i.id = c.installment_id join public.fin_documents d on d.id = i.document_id where d.description = $1`, [`Serviço ${client}`]))[0]!;
    const newCharge = async (client: string) => {
      await openRoute(page, "/dashboard/cobrancas");
      await page.getByRole("button", { name: "Nova cobrança" }).first().click();
      const dialog = page.getByRole("dialog", { name: "Cobrar" });
      await dialog.locator("label").filter({ hasText: `Serviço ${client}` }).first().click();
      await dialog.locator("label").filter({ has: page.getByText("Boleto com Pix", { exact: true }) }).first().click();
      await dialog.getByRole("button", { name: "Gerar cobrança" }).click();
      await expect(dialog.getByText("Cobrança gerada")).toBeVisible();
      await dialog.getByRole("button", { name: "Pronto" }).click();
      return chargeOf(client);
    };
    // No computador a linha tem um botão; no celular o cartão inteiro é o botão.
    const openCharge = async (client: string) => {
      await page.getByRole("button", { name: new RegExp(`^(?:Ver cobrança de )?${client}`, "u") }).first().click();
      const detail = page.getByRole("dialog", { name: /^Cobrança/u });
      await expect(detail).toContainText(client);
      return detail;
    };

    await test.step("preparo: conta, três clientes e uma conta a receber para cada um", async () => {
      await createBankAccount(page, { name: "Banco Simulado", openingBalance: "1.000,00", openingDate: `${isoDay(0).slice(0, 7)}-01`, main: true });
      for (const person of PEOPLE) {
        await createPersonCustomer(page, person);
        await createSimpleTitle(page, { direction: "receber", description: `Serviço ${person.name}`, amount: "400,00", dueDate: isoDay(10), competence: isoDay(0), category: "Prestação de serviços", account: "Banco Simulado", party: person.name });
      }
    });

    await test.step("pedido sem resposta: a lista e o detalhe dizem a hora, e a cobrança chega sem nascer outra", async () => {
      const client = PEOPLE[0].name;
      const charge = await newCharge(client);
      await control(page, "/cobranca/pedido-sem-resposta", { company: company.key, id: charge.id });
      await openRoute(page, "/dashboard/cobrancas");
      const detail = await openCharge(client);
      await detail.getByRole("button", { name: "Atualizar situação" }).click();
      const note = /O banco não respondeu a este pedido\. Vamos conferir de novo (?:às \d{2}:\d{2}|em \d{2}\/\d{2}\/\d{4})/u;
      await expect(detail.getByText(note)).toBeVisible();
      await expect(detail.getByText("Aguardando confirmação do banco").first()).toBeVisible();
      await expect(detail.getByText(/Atualize em alguns minutos/u)).toHaveCount(0);
      await expect(detail.getByRole("button", { name: "Gerar de novo" })).toHaveCount(0);
      await shot("1-em-conferencia-detalhe");
      await page.keyboard.press("Escape");
      await expect(detail).toBeHidden();
      await expect(page.getByRole("tabpanel").getByText(note)).toBeVisible();
      await shot("2-em-conferencia-lista");

      await control(page, "/parceiro/pedido-atrasado", { reference: charge.id });
      const again = await openCharge(client);
      await again.getByRole("button", { name: "Atualizar situação" }).click();
      await expect(again.getByText("Como o cliente paga").first()).toBeVisible();
      await expect(again.getByText(note)).toHaveCount(0);
      expect(await chargeOf(client)).toMatchObject({ id: charge.id, status: "ativa" });
      await shot("3-chegou-e-esta-ativa");
    });

    await test.step("a segunda cobrança da parcela: o aviso explica, e o botão cancela só ela", async () => {
      const client = PEOPLE[1].name;
      const charge = await newCharge(client);
      await control(page, "/parceiro/pedido-atrasado", { reference: charge.id, segunda: true });
      const detail = await openCharge(client);
      await detail.getByRole("button", { name: "Atualizar situação" }).click();
      const warning = detail.getByRole("status", { name: "Segunda cobrança no banco" });
      await expect(warning).toContainText("Ficou no banco uma segunda cobrança desta parcela");
      await warning.scrollIntoViewIfNeeded();
      await shot("4-segunda-cobranca-detalhe");
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "Não saíram (1)" }).click();
      await expect(page.getByRole("tabpanel")).toContainText("Ficou no banco uma segunda cobrança desta parcela");
      await shot("5-segunda-cobranca-lista");

      const pending = await openCharge(client);
      await pending.getByRole("button", { name: "Cancelar a que sobrou" }).click();
      const confirm = page.getByRole("alertdialog", { name: "Cancelar a cobrança que sobrou?" });
      await confirm.getByLabel("Motivo").fill("Cobrança repetida desta parcela");
      await shot("6-cancelar-a-que-sobrou");
      await confirm.getByRole("button", { name: "Cancelar a que sobrou" }).click();
      await expect(page.getByText("A segunda cobrança foi cancelada no banco.")).toBeVisible();
      await expect(page.getByRole("tab", { name: /Não saíram/u })).toHaveCount(0);
      expect(await chargeOf(client)).toEqual({ id: charge.id, status: "ativa", provider_charge_id: charge.provider_charge_id });
      await shot("7-resolvida");
    });

    await test.step("as duas pagas: uma dá baixa, a outra aparece em 'Pagamentos sem título'", async () => {
      const client = PEOPLE[2].name;
      const charge = await newCharge(client);
      const { id: extra } = await control<{ id: string }>(page, "/parceiro/pedido-atrasado", { reference: charge.id, segunda: true });
      await control(page, "/parceiro/pagar", { id: extra });
      await control(page, "/parceiro/pagar", { id: charge.provider_charge_id });
      const places = () => dbSelect<{ lugar: string; pagamento: string }>(page, company.key, `select 'parcela' as lugar, provider_charge_id as pagamento from public.fin_charges where status = 'paga'
        union all select 'sem titulo', provider_charge_id from public.fin_unapplied_payments order by 1`);
      await expect.poll(places, { timeout: 15_000 }).toEqual([{ lugar: "parcela", pagamento: charge.provider_charge_id }, { lugar: "sem titulo", pagamento: extra }]);
      await openRoute(page, "/dashboard/cobrancas");
      await page.getByRole("tab", { name: "Pagamentos sem título (1)" }).click();
      await expect(page.getByRole("tabpanel")).toContainText("400,00");
      await shot("8-pagamento-sem-titulo");
      await page.getByRole("tab", { name: /^Pagas/u }).click();
      await expect(page.getByRole("tabpanel")).toContainText(client);
      await shot("9-a-que-vale-paga");
    });

    expectCleanRun(screenErrors, blocked);
    await saveEvidence(testInfo, "cobranca-em-conferencia", shots, { telas: shots.length });
  });
});
