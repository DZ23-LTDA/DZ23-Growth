import { useQueries, useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useId, useMemo, useState } from "react";

import { useSignedOut } from "@/hooks/useSignedOut";
import { Button } from "@/components/ui/button";
import { useAccess, type AccessAction, type AccessResource } from "@/features/access/useAccess";
import { SearchPicker, type SearchPickerOption } from "@/features/sales/SearchPicker";

import {
  listBusinessUnits, listCostCenters, listLocations, listSalespeople, partyName, productName, searchParties, searchProducts,
  type CadastroOption, type PartyRoleParam,
} from "./api-cadastros";
import type { DatasetFilterInfo } from "./api-builder";
import { useReportsCompanyId } from "./hooks";
import { reportsKeys } from "./keys";

/**
 * F6-F2B — filtro por cadastro (cliente, fornecedor, produto, vendedor, depósito, unidade, centro de custo) do construtor. Usa o seletor de
 * busca que o app já tem (`SearchPicker`: busca no servidor depois de 2 letras, lista de botões que funciona com teclado e leitor de tela,
 * cabe em 390 px) e mostra o que já foi escolhido numa lista com "Remover". Quem não vê o cadastro não o lista nem o busca: o filtro já
 * salvo continua valendo, com aviso, e só sai se a pessoa mandar remover. O limite de 100 cadastros por filtro é o do servidor.
 */

export const CADASTRO_FILTER_MAX_VALUES = 100;

type Can = (resource: AccessResource, action?: AccessAction) => boolean;
const canAny = (can: Can, ...resources: AccessResource[]) => resources.some((resource) => can(resource, "view"));

interface CadastroSource {
  /** Esta pessoa vê o cadastro? (mesma regra da rota que lista; o servidor confere de novo.) */
  allowed: (can: Can) => boolean;
  mode: "busca" | "lista";
  /** Busca no servidor (`mode: busca`) ou lista inteira (`mode: lista`, o texto só filtra). */
  load: (can: Can, term: string) => Promise<CadastroOption[]>;
  /** Nome de um id já salvo (`mode: busca`); `null` = o acesso não mostra. */
  nameOf?: (id: string) => Promise<string | null>;
  placeholder: string;
}

const partyRoles = (...roles: Array<[PartyRoleParam, AccessResource]>) => (can: Can): PartyRoleParam[] => roles.filter(([, resource]) => can(resource, "view")).map(([role]) => role);

const SOURCES: Readonly<Record<string, CadastroSource>> = {
  cliente: { allowed: (can) => can("customers", "view"), mode: "busca", load: (_can, term) => searchParties(["customer"], term), nameOf: partyName, placeholder: "Digite o nome do cliente" },
  fornecedor: { allowed: (can) => can("suppliers", "view"), mode: "busca", load: (_can, term) => searchParties(["supplier"], term), nameOf: partyName, placeholder: "Digite o nome do fornecedor" },
  pessoa: {
    allowed: (can) => canAny(can, "customers", "suppliers"), mode: "busca", nameOf: partyName, placeholder: "Digite o nome do cliente ou do fornecedor",
    load: (can, term) => searchParties(partyRoles(["customer", "customers"], ["supplier", "suppliers"])(can), term),
  },
  produto: { allowed: (can) => can("products", "view"), mode: "busca", load: (_can, term) => searchProducts(term), nameOf: productName, placeholder: "Digite o nome ou o código do produto" },
  vendedor: { allowed: (can) => canAny(can, "sales", "products"), mode: "lista", load: () => listSalespeople(), placeholder: "Digite o nome do vendedor" },
  deposito: { allowed: (can) => canAny(can, "inventory", "purchases"), mode: "lista", load: (can) => listLocations(can("inventory", "view") ? "inventory" : "purchases"), placeholder: "Digite o nome do depósito" },
  unidade: { allowed: () => true, mode: "lista", load: () => listBusinessUnits(), placeholder: "Digite o nome da unidade" },
  centro_custo: { allowed: (can) => canAny(can, "finance_receivables", "finance_payables", "finance_setup"), mode: "lista", load: () => listCostCenters(), placeholder: "Digite o nome do centro de custo" },
};

/** As chaves de filtro por cadastro que a tela sabe montar. Qualquer outra continua valendo no relatório, mas não é editada aqui. */
export function cadastroSourceOf(filterKey: string): CadastroSource | undefined {
  return Object.hasOwn(SOURCES, filterKey) ? SOURCES[filterKey] : undefined;
}

export interface CadastroFilterValue { values: string[]; labels: Record<string, string> }

interface SearchState { data: SearchPickerOption[] | undefined; isFetching: boolean; isError: boolean; isSuccess: boolean }

function useCadastroList(filterKey: string, source: CadastroSource, enabled: boolean) {
  const signedOut = useSignedOut();
  const companyId = useReportsCompanyId();
  const { can } = useAccess();
  return useQuery({
    queryKey: [...reportsKeys.all(companyId), "cadastro-lista", filterKey, can("inventory", "view")] as const,
    queryFn: () => source.load(can, ""), enabled: enabled && !signedOut && source.mode === "lista", retry: false, staleTime: 5 * 60_000,
  });
}

function useCadastroSearch(filterKey: string, source: CadastroSource, term: string): SearchState {
  const companyId = useReportsCompanyId();
  const { can } = useAccess();
  const wanted = term.trim();
  const list = useCadastroList(filterKey, source, true);
  const search = useQuery({
    queryKey: [...reportsKeys.all(companyId), "cadastro-busca", filterKey, wanted] as const,
    queryFn: () => source.load(can, wanted), enabled: source.mode === "busca" && wanted.length >= 2, retry: false, staleTime: 30_000,
  });
  const filtered = useMemo(
    () => list.data?.filter((option) => option.label.toLowerCase().includes(wanted.toLowerCase())).slice(0, 20),
    [list.data, wanted],
  );
  return source.mode === "lista"
    ? { data: filtered, isFetching: list.isFetching, isError: list.isError, isSuccess: list.isSuccess }
    : { data: search.data, isFetching: search.isFetching, isError: search.isError, isSuccess: search.isSuccess };
}

export function CadastroFilterField({ info, selected, labels, onChange }: {
  info: DatasetFilterInfo; selected: readonly string[]; labels: Readonly<Record<string, string>>; onChange: (next: CadastroFilterValue) => void;
}) {
  const source = cadastroSourceOf(info.key);
  if (!source) return null;
  return <RegisteredField info={info} source={source} selected={selected} labels={labels} onChange={onChange} />;
}

function RegisteredField({ info, source, selected, labels, onChange }: {
  info: DatasetFilterInfo; source: CadastroSource; selected: readonly string[]; labels: Readonly<Record<string, string>>; onChange: (next: CadastroFilterValue) => void;
}) {
  const headingId = useId();
  const companyId = useReportsCompanyId();
  const { can } = useAccess();
  const allowed = source.allowed(can);
  const [text, setText] = useState("");
  const list = useCadastroList(info.key, source, allowed);
  const useResults = (term: string) => useCadastroSearch(info.key, source, term);

  // Ids sem nome guardado: o nome vem do servidor, pelo id (só de quem vê o cadastro). Sem nome = o acesso não mostra.
  const unnamed = selected.filter((id) => !labels[id]);
  const lookups = useQueries({
    queries: (allowed && source.mode === "busca" && source.nameOf ? unnamed : []).map((id) => ({
      queryKey: [...reportsKeys.all(companyId), "cadastro-nome", info.key, id] as const,
      queryFn: () => source.nameOf?.(id) ?? Promise.resolve(null), retry: false, staleTime: 5 * 60_000,
    })),
  });
  const resolved = new Map<string, "carregando" | string | null>();
  if (allowed && source.mode === "busca") unnamed.forEach((id, index) => { const query = lookups[index]; resolved.set(id, !query || query.isPending ? "carregando" : query.data ?? null); });
  if (allowed && source.mode === "lista") for (const id of unnamed) resolved.set(id, list.isPending ? "carregando" : list.data?.find((option) => option.id === id)?.label ?? null);

  const nameOf = (id: string): string | null | "carregando" => labels[id] ?? resolved.get(id) ?? null;
  const emit = (values: string[], extra: Record<string, string> = {}) => {
    const next: Record<string, string> = {};
    for (const id of values) { const name = extra[id] ?? labels[id]; if (name) next[id] = name; }
    onChange({ values, labels: next });
  };

  if (!allowed && selected.length === 0) return null;
  if (!allowed) {
    return (
      <div role="group" aria-labelledby={headingId} className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3">
        <p id={headingId} className="text-sm font-medium text-foreground">{info.label}</p>
        <p className="text-sm text-muted-foreground">Você não tem acesso a este cadastro, então a lista não aparece aqui.</p>
        {selected.length > 0 ? (
          <>
            <p className="text-sm text-foreground">{selected.length} {selected.length === 1 ? "cadastro" : "cadastros"} no filtro</p>
            <p className="text-xs text-muted-foreground">O filtro que já estava salvo continua valendo ao salvar. Para tirá-lo, use o botão abaixo.</p>
            <Button type="button" variant="outline" size="sm" className="h-11" aria-label={`Remover o filtro ${info.label}`} onClick={() => emit([])}>Remover o filtro</Button>
          </>
        ) : null}
      </div>
    );
  }

  const full = selected.length >= CADASTRO_FILTER_MAX_VALUES;
  const hidden = selected.some((id) => nameOf(id) === null);
  const add = (option: SearchPickerOption) => {
    setText("");
    if (selected.includes(option.id) || full) return;
    emit([...selected, option.id], { [option.id]: option.label });
  };

  return (
    <div className="space-y-2">
      {selected.length > 0 ? (
        <div className="space-y-1">
          <p id={headingId} className="text-sm font-medium text-foreground">{info.label}</p>
          <ul aria-label={`${info.label} no filtro`} className="flex flex-wrap gap-2">
            {selected.map((id) => {
              const name = nameOf(id);
              const shown = name === "carregando" ? "Carregando…" : name ?? "Cadastro inativo ou que o seu acesso não mostra";
              return (
                <li key={id} className="flex min-h-11 max-w-full items-center gap-1 rounded-md border bg-muted/40 pl-3 text-sm">
                  <span className="min-w-0 break-words">{shown}</span>
                  <Button type="button" variant="ghost" size="sm" className="h-11 w-11 shrink-0 p-0" aria-label={`Remover ${shown} do filtro ${info.label}`} onClick={() => emit(selected.filter((item) => item !== id))}>
                    <X aria-hidden="true" className="h-4 w-4" />
                  </Button>
                </li>
              );
            })}
          </ul>
          {hidden ? <p className="text-xs text-muted-foreground">Alguns cadastros do filtro não aparecem para o seu acesso, mas continuam valendo.</p> : null}
        </div>
      ) : null}
      {full ? (
        <p className="text-xs text-muted-foreground">O filtro aceita até {CADASTRO_FILTER_MAX_VALUES} cadastros. Remova algum para adicionar outro.</p>
      ) : (
        <SearchPicker
          label={info.label} value={text} onChange={setText} chosen={false} useResults={useResults} onPick={add}
          listLabel={`${info.label} encontrados`} placeholder={source.placeholder}
        />
      )}
    </div>
  );
}
