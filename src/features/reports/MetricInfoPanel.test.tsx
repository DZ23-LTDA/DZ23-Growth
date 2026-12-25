import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import { SINTETICO_ESTIMATE_METRIC, SINTETICO_METRIC, renderWithProviders } from "./test-utils";

const getMetricDefinition = vi.hoisted(() => vi.fn());
const listMetricCatalog = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), getMetricDefinition, listMetricCatalog }));

import { MetricInfoButton, MetricInfoPanel } from "./MetricInfoPanel";

beforeEach(() => {
  getMetricDefinition.mockReset();
  listMetricCatalog.mockReset().mockResolvedValue([]);
});

describe("MetricInfoPanel — 'Sobre esta métrica'", () => {
  it("mostra origem, fórmula, período, atualização e limitações da métrica do catálogo", async () => {
    getMetricDefinition.mockResolvedValue(SINTETICO_METRIC);
    const { baseElement } = renderWithProviders(<MetricInfoPanel metricKey="vendas_faturamento" open onOpenChange={() => undefined} />);

    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    await within(panel).findByText("Faturamento SINTETICO");
    expect(getMetricDefinition).toHaveBeenCalledWith("vendas_faturamento");

    expect(within(panel).getByRole("heading", { name: "De onde vem" })).toBeInTheDocument();
    // J2-D5: a origem aparece pelo nome da área; tabela e coluna do banco não são assunto de quem lê o relatório.
    expect(within(panel).getByText("Vendas e Caixa (PDV).")).toBeInTheDocument();
    expect(panel.textContent).not.toMatch(/sales_documents|pos_sales|total_cents/u);
    expect(within(panel).getByRole("heading", { name: "Como é calculada" })).toBeInTheDocument();
    expect(within(panel).getByText(/Soma do total das vendas confirmadas/u)).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Período" })).toBeInTheDocument();
    expect(within(panel).getByText(/data de emissão/iu)).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Atualização" })).toBeInTheDocument();
    expect(within(panel).getByText(/na hora em que você abre/iu)).toBeInTheDocument();
    expect(within(panel).getByRole("heading", { name: "Limitações" })).toBeInTheDocument();
    expect(within(panel).getByText("Não inclui venda ainda não confirmada.")).toBeInTheDocument();
    expect(within(panel).queryByText("Estimativa")).toBeNull();
    await expectNoAxeViolations(baseElement);
  });

  it("J2-D5: as bases possíveis saem por extenso; origem sem nome cadastrado não mostra a tabela", async () => {
    getMetricDefinition.mockResolvedValue({ ...SINTETICO_METRIC, basis: "competencia", allowedBases: ["competencia", "caixa"], origin: { tables: ["tabela_nova", "fin_documents"], columns: [] } });
    renderWithProviders(<MetricInfoPanel metricKey="vendas_faturamento" open onOpenChange={() => undefined} />);
    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText(/Bases possíveis: competência, caixa\./u)).toBeInTheDocument();
    expect(within(panel).getByText("Outros registros da empresa e Contas a receber e a pagar.")).toBeInTheDocument();
    expect(panel.textContent).not.toMatch(/tabela_nova|competencia/u);
  });

  it("métrica aproximada leva o selo 'Estimativa'; a composta lista a base de cada parte", async () => {
    getMetricDefinition.mockResolvedValue(SINTETICO_ESTIMATE_METRIC);
    renderWithProviders(<MetricInfoPanel metricKey="indicador_estimado" open onOpenChange={() => undefined} />);

    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText("Estimativa")).toBeInTheDocument();
    expect(within(panel).getByText(/cada parte usa a sua base/iu)).toBeInTheDocument();
    expect(within(panel).getByText(/vendas_faturamento/u)).toBeInTheDocument();
    expect(within(panel).getByText(/cmv_total/u)).toBeInTheDocument();
  });

  it("FIX-F6-W5: a parte da métrica composta aparece pelo nome do catálogo, não pela chave técnica", async () => {
    getMetricDefinition.mockResolvedValue(SINTETICO_ESTIMATE_METRIC);
    listMetricCatalog.mockResolvedValue([SINTETICO_METRIC]);
    renderWithProviders(<MetricInfoPanel metricKey="indicador_estimado" open onOpenChange={() => undefined} />);
    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText(/^Faturamento SINTETICO: Data de emissão/u)).toBeInTheDocument();
    expect(within(panel).queryByText(/vendas_faturamento/u)).toBeNull();
    // Parte que o perfil não revela continua com a chave: melhor que sumir.
    expect(within(panel).getByText(/cmv_total/u)).toBeInTheDocument();
  });

  it("F6-FIX-TEXTOS: o período é o da própria métrica, não o texto geral da base; na composta, o de cada parte", async () => {
    getMetricDefinition.mockResolvedValue({ ...SINTETICO_METRIC, key: "contacts_created", label: "Novos clientes" });
    const { unmount } = renderWithProviders(<MetricInfoPanel metricKey="contacts_created" open onOpenChange={() => undefined} />);
    expect(await screen.findByText("Data do cadastro: o dia em que o cliente foi cadastrado no DZ23.")).toBeInTheDocument();
    expect(screen.queryByText(/data de emissão/iu)).toBeNull();
    unmount();

    getMetricDefinition.mockResolvedValue({ ...SINTETICO_ESTIMATE_METRIC, components: [{ metricKey: "revenue_received", basis: "caixa" }] });
    renderWithProviders(<MetricInfoPanel metricKey="indicador_estimado" open onOpenChange={() => undefined} />);
    expect(await screen.findByText(/^revenue_received: Caixa: a data do recebimento.*antes do repasse da maquininha/u)).toBeInTheDocument();
  });

  it("métrica que o perfil não revela (404) diz isso, sem inventar texto", async () => {
    getMetricDefinition.mockRejectedValue(new ApiError({ code: "not_found", httpStatus: 404, message: "Métrica não encontrada." }));
    renderWithProviders(<MetricInfoPanel metricKey="nao_existe" open onOpenChange={() => undefined} />);

    const panel = await screen.findByRole("dialog", { name: "Sobre esta métrica" });
    expect(await within(panel).findByText(/não está disponível para o seu perfil/iu)).toBeInTheDocument();
  });

  it("fechado, não pede nada ao servidor", () => {
    renderWithProviders(<MetricInfoPanel metricKey="vendas_faturamento" open={false} onOpenChange={() => undefined} />);
    expect(getMetricDefinition).not.toHaveBeenCalled();
  });

  it("o botão 'Sobre esta métrica' leva o nome da métrica e abre pelo teclado", async () => {
    const onOpen = vi.fn();
    renderWithProviders(<MetricInfoButton metricKey="vendas_faturamento" label="Faturamento" onOpen={onOpen} />);
    const button = screen.getByRole("button", { name: "Sobre esta métrica: Faturamento" });
    button.focus();
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("vendas_faturamento"));
  });
});
