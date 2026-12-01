import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import { ScreenBody } from "./ScreenBody";

function Harness({ fetcher, keep = false, placeholder }: { fetcher: () => Promise<string[]>; keep?: boolean; placeholder?: string[] }) {
  const query = useQuery({ queryKey: ["itens"], queryFn: fetcher, retry: false, placeholderData: placeholder });
  return (
    <ScreenBody
      query={query}
      isEmpty={(data) => Array.isArray(data) && data.length === 0}
      empty={{ title: "Nenhum item ainda", description: "Cadastre o primeiro.", action: { label: "Novo item", onClick: () => undefined } }}
      keepContentWhenEmpty={keep}
    >
      <p>conteúdo da tela</p>
    </ScreenBody>
  );
}

function renderHarness(fetcher: () => Promise<string[]>, keep = false, placeholder?: string[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Harness fetcher={fetcher} keep={keep} placeholder={placeholder} />
    </QueryClientProvider>,
  );
}

describe("ScreenBody (F1-B7)", () => {
  it("carregando: mostra a região de status e não o conteúdo", () => {
    renderHarness(() => new Promise(() => undefined));
    expect(screen.getByRole("status")).toHaveTextContent(/carregando/i);
    expect(screen.queryByText("conteúdo da tela")).not.toBeInTheDocument();
  });

  it("lista provisória (placeholderData) vazia ainda é carregando, não vazio", () => {
    renderHarness(() => new Promise(() => undefined), false, []);
    expect(screen.getByRole("status")).toHaveTextContent(/carregando/i);
    expect(screen.queryByText("Nenhum item ainda")).not.toBeInTheDocument();
  });

  it("pronto: mostra o conteúdo", async () => {
    renderHarness(() => Promise.resolve(["a"]));
    expect(await screen.findByText("conteúdo da tela")).toBeInTheDocument();
  });

  it("vazio: texto e ação, sem o conteúdo", async () => {
    renderHarness(() => Promise.resolve([]));
    expect(await screen.findByText("Nenhum item ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Novo item" })).toBeInTheDocument();
    expect(screen.queryByText("conteúdo da tela")).not.toBeInTheDocument();
  });

  it("vazio com keepContentWhenEmpty: aviso e o conteúdo (ferramenta continua usável)", async () => {
    renderHarness(() => Promise.resolve([]), true);
    expect(await screen.findByText("Nenhum item ainda")).toBeInTheDocument();
    expect(screen.getByText("conteúdo da tela")).toBeInTheDocument();
  });

  it("erro 500: Tentar de novo chama a consulta outra vez", async () => {
    const fetcher = vi.fn().mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "x" }));
    renderHarness(fetcher);
    await userEvent.click(await screen.findByRole("button", { name: /tentar de novo/i }));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("erro com título próprio da tela", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Custom() {
      const query = useQuery({ queryKey: ["x"], queryFn: () => Promise.reject(new Error("fora do ar")) });
      return <ScreenBody query={query} isEmpty={() => false} empty={{ title: "-" }} errorTitle="Não foi possível carregar as aprovações"><p>ok</p></ScreenBody>;
    }
    render(<QueryClientProvider client={client}><Custom /></QueryClientProvider>);
    expect(await screen.findByText("Não foi possível carregar as aprovações")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /tentar de novo/i })).toBeInTheDocument();
  });

  it("erro 403: mensagem de acesso", async () => {
    renderHarness(() => Promise.reject(new ApiError({ code: "forbidden", httpStatus: 403, message: "x" })));
    expect(await screen.findByText(/peça acesso a quem administra a empresa/i)).toBeInTheDocument();
  });
});
