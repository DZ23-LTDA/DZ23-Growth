import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { useAccess, type AccessResource } from "@/features/access/useAccess";

/** Parâmetro do `href` da busca (F1-G1): `<tela>?registro=<id>`. */
export const RECORD_PARAM = "registro";
/** Parâmetro que abre o formulário de criação (`<tela>?novo=1`, mesmo padrão da F1-F2/G3). */
export const NEW_RECORD_PARAM = "novo";
/** Variante do formulário quando a tela tem mais de um (`?novo=1&tipo=pagar`, F1-G3). */
export const NEW_RECORD_VARIANT_PARAM = "tipo";

interface RecordFromUrlBase<T extends { id: string }> {
  /** Registros que a tela já carregou (o servidor só devolve o que a pessoa pode ver). */
  records: readonly T[];
  /** Verdadeiro quando a lista terminou de carregar (com ou sem itens). */
  ready: boolean;
  onOpen: (record: T) => void;
}

/**
 * Sem `onCreate`, `?novo=1` é ignorado nesta tela. Com ele, a tela diz qual recurso a criação
 * exige (F1-FIX9): o formulário só abre se o perfil puder criar nele. Recebe o `?tipo=` (ou `null`).
 */
type UseRecordFromUrlOptions<T extends { id: string }> = RecordFromUrlBase<T> & (
  | { onCreate?: undefined; createResource?: undefined }
  | {
      onCreate: (variant: string | null) => void;
      createResource: AccessResource | ((variant: string | null) => AccessResource);
    }
);

/** Como o aviso chama o que o perfil não pode criar. */
const CREATE_LABELS: Partial<Record<AccessResource, string>> = {
  customers: "clientes",
  products: "produtos",
  sales: "oportunidades",
  purchases: "compras",
  finance_receivables: "contas a receber",
  finance_payables: "contas a pagar",
  tasks: "tarefas",
  calendar: "agendamentos",
  documents: "documentos",
  contracts: "contratos",
  fiscal: "notas fiscais",
};

/**
 * Abre na tela o registro achado na paleta (F1-G2) e o formulário pedido por `?novo=1`.
 *
 * Depois de usar, o parâmetro sai do endereço (sem nova entrada no histórico): recarregar a
 * página ou voltar não reabre o painel. Registro que não está na lista — excluído, de outra
 * empresa ou sem permissão — não abre nada e mostra um aviso com o porquê.
 */
export function useRecordFromUrl<T extends { id: string }>(options: UseRecordFromUrlOptions<T>): void {
  const { records, ready, onOpen, onCreate, createResource } = options;
  const [params, setParams] = useSearchParams();
  const { can, status: accessStatus } = useAccess();
  const recordId = params.get(RECORD_PARAM);
  const wantsNew = params.get(NEW_RECORD_PARAM) === "1" && Boolean(onCreate);
  const variant = params.get(NEW_RECORD_VARIANT_PARAM);

  // As funções mudam a cada renderização da tela; o efeito só deve reagir ao endereço e à lista.
  const handlers = useRef({ onOpen, onCreate, createResource, can });
  handlers.current = { onOpen, onCreate, createResource, can };
  // Cada pedido é atendido uma vez só, mesmo que a lista mude de referência a cada renderização
  // enquanto o endereço ainda não foi limpo (a navegação que tira o parâmetro não é imediata).
  const handledRecord = useRef<string | null>(null);
  const handledNew = useRef(false);

  useEffect(() => {
    if (!wantsNew) {
      handledNew.current = false;
      return;
    }
    if (handledNew.current) return;
    // F1-FIX9: o perfil decide. Enquanto o acesso carrega, espera (sem acesso conhecido, `can` é falso).
    if (accessStatus === "loading") return;
    handledNew.current = true;
    const { createResource: resourceFor, can: canDo } = handlers.current;
    const resource = typeof resourceFor === "function" ? resourceFor(variant) : resourceFor;
    if (resource && accessStatus === "error") {
      // F1-FIX12 item D: o acesso não carregou. Continua fechado, mas sem culpar o perfil.
      toast.error("Não foi possível verificar sua permissão", {
        description: "O formulário não foi aberto. Recarregue a página e tente de novo.",
      });
    } else if (resource && !canDo(resource, "create")) {
      const label = CREATE_LABELS[resource] ?? "registros nesta tela";
      toast.error(`Seu perfil não permite criar ${label}.`, {
        description: "Peça a quem administra a empresa para liberar no seu perfil.",
      });
    } else {
      handlers.current.onCreate?.(variant);
    }
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete(NEW_RECORD_PARAM);
      next.delete(NEW_RECORD_VARIANT_PARAM);
      return next;
    }, { replace: true });
  }, [wantsNew, variant, setParams, accessStatus]);

  useEffect(() => {
    if (!recordId) {
      handledRecord.current = null;
      return;
    }
    if (!ready || handledRecord.current === recordId) return;
    handledRecord.current = recordId;
    const record = records.find((item) => item.id === recordId);
    if (record) {
      handlers.current.onOpen(record);
    } else {
      toast.error("Não encontramos esse registro", {
        description: "Ele pode ter sido excluído ou você não tem permissão para vê-lo. Busque de novo com Ctrl+K.",
      });
    }
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete(RECORD_PARAM);
      return next;
    }, { replace: true });
  }, [recordId, ready, records, setParams]);
}
