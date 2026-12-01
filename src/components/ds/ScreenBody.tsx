import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";

import { ScreenState, type ScreenStateAction } from "./ScreenState";
import { useScreenState } from "./useScreenState";

export interface ScreenBodyProps {
  /** Consulta principal da tela: é ela que decide o estado do corpo. */
  query: UseQueryResult<unknown>;
  isEmpty(data: unknown): boolean;
  /** O que dizer quando não há nada, e a próxima ação (normalmente "Novo …"). */
  empty: { title: string; description?: string; action?: ScreenStateAction };
  loadingTitle?: string;
  /** Título do erro quando a tela tem um mais específico que "Não foi possível carregar". */
  errorTitle?: string;
  /**
   * Para telas que são ferramenta (caixa, agenda, funil, atendimento): vazio mostra o aviso e mantém
   * a ferramenta embaixo, porque é por ela que a pessoa cria o primeiro registro.
   */
  keepContentWhenEmpty?: boolean;
  staleAfterMs?: number;
  children: ReactNode;
}

/**
 * F1-B7 — corpo de tela decidido pelos estados obrigatórios (`useScreenState`): carregando, vazio
 * com ação, erro com "Tentar de novo" (que refaz a consulta), sem permissão, sem internet e
 * desatualizado. Só no estado "pronto" o conteúdo aparece; nunca um `div` vazio.
 */
export function ScreenBody({
  query,
  isEmpty,
  empty,
  loadingTitle,
  errorTitle,
  keepContentWhenEmpty = false,
  staleAfterMs,
  children,
}: ScreenBodyProps) {
  // Dado provisório (`placeholderData`) não veio do servidor: enquanto ele estiver na tela, a
  // consulta ainda está carregando — uma lista provisória vazia não pode virar "vazio".
  const settled = query.isPlaceholderData ? ({ ...query, data: undefined } as UseQueryResult<unknown>) : query;
  const kind = useScreenState(settled, { isEmpty, staleAfterMs });
  const retry: ScreenStateAction = { label: "Tentar de novo", onClick: () => void query.refetch() };

  switch (kind) {
    case "ready":
      return <>{children}</>;
    case "stale":
      return (
        <>
          <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void query.refetch() }} />
          {children}
        </>
      );
    case "empty": {
      const notice = (
        <ScreenState kind="empty" title={empty.title} description={empty.description} action={empty.action} />
      );
      return keepContentWhenEmpty ? (
        <>
          {notice}
          {children}
        </>
      ) : (
        notice
      );
    }
    case "error":
      return <ScreenState kind="error" title={errorTitle} action={retry} />;
    case "loading":
      return <ScreenState kind="loading" title={loadingTitle} />;
    default:
      return <ScreenState kind={kind} />;
  }
}
