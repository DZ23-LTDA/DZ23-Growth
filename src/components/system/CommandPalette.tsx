import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Plus } from "lucide-react";

import { useShellMenu } from "@/components/layout/useShellMenu";
import { DemoBadge } from "@/components/ds/DemoBadge";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { runtime } from "@/config/runtime";
import {
  OPEN_COMMAND_PALETTE_EVENT,
  isCommandPaletteShortcut,
} from "@/features/search/command-palette-events";
import { useNewRecordCan } from "@/features/new-record/useNewRecordAccess";
import { searchResultHref } from "@/features/search/search-results";
import { useRecordSearch, type RecordSearchState } from "@/features/search/useRecordSearch";
import { useTenant } from "@/hooks/useTenant";
import { SEARCH_QUERY_MAX_LENGTH, SEARCH_QUERY_MIN_LENGTH, searchResultSubtitle } from "@/services/search.service";

import { buildCreateItems, buildGoToItems, searchTypeLabel } from "./command-palette-model";

/**
 * Paleta única do app de empresa (F1-G2): Ctrl+K / Cmd+K ou o campo do topo.
 *
 * Três seções:
 * - **Registros**: busca no servidor (`GET /api/search`), que já filtra por empresa e permissão;
 *   espera 200 ms e cancela a busca anterior.
 * - **Criar**: ações "Novo" com formulário funcionando e módulo visível para a pessoa.
 * - **Ir para**: telas do menu que a pessoa pode ver.
 *
 * Todo o estado mora aqui dentro. Ao trocar de empresa a paleta fecha e esquece termo e
 * resultados; uma resposta atrasada da empresa anterior é descartada (risco 1).
 */
export function CommandPalette() {
  const navigate = useNavigate();
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const menu = useShellMenu();
  const canCreate = useNewRecordCan();

  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [owner, setOwner] = useState(companyId);
  /** Quem tinha o foco antes de abrir (campo do topo, botão "Novo", um campo da tela). */
  const returnFocusTo = useRef<HTMLElement | null>(null);
  // Troca de empresa: fecha e esquece tudo já nesta renderização (sem esperar um efeito), para
  // não existir nem um quadro com o termo ou o resultado da empresa anterior.
  if (owner !== companyId) {
    setOwner(companyId);
    setOpen(false);
    setQ("");
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isCommandPaletteShortcut(event)) return;
      event.preventDefault();
      setOpen((value) => !value);
    };
    const onOpen = () => setOpen(true);
    document.addEventListener("keydown", onKey);
    document.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen);
    };
  }, []);

  const search = useRecordSearch(q, companyId, open && runtime.USE_REST_API);

  const visible = useMemo(() => menu.ordered.map((item) => item.entry), [menu.ordered]);
  const createItems = useMemo(() => buildCreateItems(visible, q, canCreate), [visible, q, canCreate]);
  const goToItems = useMemo(() => buildGoToItems(visible, q), [visible, q]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQ("");
  };

  const go = (href: string) => {
    setOpen(false);
    setQ("");
    navigate(href);
  };

  const status = statusMessage(q.trim(), search);
  const showRecords = search.results.length > 0;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="gap-0 overflow-hidden p-0"
        onOpenAutoFocus={() => {
          // Ainda é o elemento de antes: o foco só entra na paleta depois deste evento.
          returnFocusTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          // Sem `DialogTrigger`, o Radix mandaria o foco para o corpo da página: devolve ao gatilho.
          const target = returnFocusTo.current;
          returnFocusTo.current = null;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogTitle className="sr-only">Buscar no DZ23</DialogTitle>
        <DialogDescription className="sr-only">
          Busque clientes, produtos e outros registros, crie um cadastro ou vá para uma tela. Esc fecha.
        </DialogDescription>
        <Command
          shouldFilter={false}
          label="Buscar no DZ23"
          className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-2.5"
        >
          <CommandInput
            aria-label="Buscar registros, ações e telas"
            placeholder="Busque clientes, produtos, vendas… ou digite uma ação"
            value={q}
            onValueChange={setQ}
            maxLength={SEARCH_QUERY_MAX_LENGTH}
          />
          <p
            role="status"
            aria-live="polite"
            className={status ? "border-b px-3 py-2 text-sm text-muted-foreground" : "sr-only"}
          >
            {status}
          </p>
          <CommandList className="max-h-[min(24rem,60dvh)]">
            {showRecords && (
              <CommandGroup heading="Registros">
                {search.results.map((result) => {
                  const kind = searchTypeLabel(result.type);
                  const Icon = kind.icon;
                  // FIX-O15A (R4-M-01): produto em contagem cega sai sem saldo e com "Oculto (contagem cega)".
                  const subtitle = searchResultSubtitle(result);
                  return (
                    <CommandItem
                      key={`registro:${result.type}:${result.id}`}
                      value={`registro:${result.type}:${result.id}`}
                      onSelect={() => go(searchResultHref(result))}
                    >
                      <Icon aria-hidden="true" />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-medium">{result.title}</span>
                        {subtitle ? (
                          <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
                        ) : null}
                      </span>
                      <span className="ml-auto flex shrink-0 items-center gap-2">
                        {result.isDemo ? <DemoBadge /> : null}
                        <span className="text-xs text-muted-foreground">{kind.label}</span>
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}

            {createItems.length > 0 && (
              <>
                {showRecords && <CommandSeparator />}
                <CommandGroup heading="Criar">
                  {createItems.map((item) => {
                    const Icon = item.icon;
                    return (
                      <CommandItem key={`criar:${item.id}`} value={`criar:${item.id}`} onSelect={() => go(item.href)}>
                        <Plus aria-hidden="true" />
                        <span>{item.label}</span>
                        <Icon aria-hidden="true" className="ml-auto text-muted-foreground" />
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              </>
            )}

            {goToItems.length > 0 && (
              <>
                {(showRecords || createItems.length > 0) && <CommandSeparator />}
                <CommandGroup heading="Ir para">
                  {goToItems.map((entry) => {
                    const Icon = entry.icon;
                    return (
                      <CommandItem key={`tela:${entry.id}`} value={`tela:${entry.id}`} onSelect={() => go(entry.path)}>
                        <Icon aria-hidden="true" />
                        <span>{entry.label}</span>
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

/** Uma frase sobre a busca de registros; vazia quando não há nada a dizer. */
function statusMessage(term: string, search: RecordSearchState): string {
  if (!term) return "";
  if (term.length < SEARCH_QUERY_MIN_LENGTH) {
    return `Digite pelo menos ${SEARCH_QUERY_MIN_LENGTH} letras para buscar registros.`;
  }
  if (!runtime.USE_REST_API) {
    return "A busca de registros precisa do servidor ligado. Telas e ações continuam aqui embaixo.";
  }
  if (search.status === "error") return search.error ?? "";
  if (search.status === "loading") return search.results.length > 0 ? "" : "Buscando registros…";
  if (search.status === "done" && search.results.length === 0) {
    return `Nenhum registro encontrado para “${search.term}”. Só aparecem registros que você tem permissão para ver.`;
  }
  if (search.status === "done") {
    return search.results.length === 1 ? "1 registro encontrado." : `${search.results.length} registros encontrados.`;
  }
  return "";
}
