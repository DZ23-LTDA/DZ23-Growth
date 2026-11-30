import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import {
  CalendarClock,
  KanbanSquare,
  ListChecks,
  Package,
  Plus,
  Settings,
  Users,
} from "lucide-react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { MODULES } from "@/stores/modulesStore";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { useTasks } from "@/services/hooks";
import { useContacts } from "@/services/hooks/useContacts";
import { useDeals } from "@/services/hooks/usePipeline";
import { useProducts } from "@/services/hooks/useProducts";
import { getVisibleNavigationGroups } from "@/lib/navigation";
import { runtime } from "@/config/runtime";

interface SearchTask {
  id: string;
  title: string;
  owner: string;
}

/**
 * Command Palette global (⌘K / Ctrl+K).
 * Reutiliza stores existentes (Contatos, Produtos, Tarefas, Pipeline) e a
 * navegação já filtrada por papel/módulo. Sem placeholders: cada item leva
 * a uma rota real ou dispara uma ação existente.
 */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const navigate = useNavigate();
  const { user } = useAuth();
  const { tenant } = useTenant();
  const active = useEffectiveModuleActiveMap();

  const { data: contacts = [] } = useContacts();
  const { data: products = [] } = useProducts();
  const { data: tasksData = [] } = useTasks();
  const tasks = tasksData as SearchTask[];
  const { data: columns = [] } = useDeals();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const activeModules = useMemo(() => {
    const map: Record<string, boolean> = {};
    MODULES.forEach((m) => {
      map[m.id] = active[m.id] ?? m.isCore ?? false;
    });
    return map;
  }, [active]);

  const groups = useMemo(
    () =>
      getVisibleNavigationGroups({
        user,
        activeModules,
        plan: tenant.company.plan,
        apiMode: runtime.API_MODE,
      }),
    [user, activeModules, tenant.company.plan],
  );

  const run = (fn: () => void) => {
    setOpen(false);
    setQ("");
    // Deixa o dialog fechar antes de navegar para evitar flash de foco.
    setTimeout(fn, 0);
  };

  const term = q.trim().toLowerCase();

  const contactMatches = term
    ? contacts
        .filter(
          (c) =>
            c.name.toLowerCase().includes(term) ||
            c.email?.toLowerCase().includes(term) ||
            c.company?.toLowerCase().includes(term),
        )
        .slice(0, 6)
    : [];
  const productMatches = term
    ? products
        .filter(
          (p) => p.name.toLowerCase().includes(term) || p.sku.toLowerCase().includes(term),
        )
        .slice(0, 6)
    : [];
  const taskMatches = term
    ? tasks.filter((t) => t.title.toLowerCase().includes(term)).slice(0, 6)
    : [];
  const dealMatches = term
    ? columns
        .flatMap((col) =>
          col.deals
            .filter(
              (d) =>
                d.company.toLowerCase().includes(term) ||
                d.contact.toLowerCase().includes(term),
            )
            .map((d) => ({ ...d, stage: col.title })),
        )
        .slice(0, 6)
    : [];

  return (
    <CommandDialog open={open} onOpenChange={setOpen}>
      <CommandInput
        placeholder="Buscar ou executar ação... (Cmd/Ctrl + K)"
        value={q}
        onValueChange={setQ}
      />
      <CommandList>
        <CommandEmpty>Nada encontrado.</CommandEmpty>

        <CommandGroup heading="Ações rápidas">
          <CommandItem onSelect={() => run(() => navigate("/dashboard/vendas"))}>
            <Plus /> Nova oportunidade
            <CommandShortcut>CRM</CommandShortcut>
          </CommandItem>
          <CommandItem onSelect={() => run(() => navigate("/dashboard/contatos"))}>
            <Plus /> Novo contato
            <CommandShortcut>Contatos</CommandShortcut>
          </CommandItem>
          <CommandItem onSelect={() => run(() => navigate("/dashboard/tarefas"))}>
            <Plus /> Nova tarefa
            <CommandShortcut>Tarefas</CommandShortcut>
          </CommandItem>
          <CommandItem onSelect={() => run(() => navigate("/dashboard/agenda"))}>
            <CalendarClock /> Abrir agenda
          </CommandItem>
          <CommandItem onSelect={() => run(() => navigate("/dashboard/configuracoes"))}>
            <Settings /> Configurações
          </CommandItem>
        </CommandGroup>

        {contactMatches.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Contatos">
              {contactMatches.map((c) => (
                <CommandItem key={`c-${c.id}`} onSelect={() => run(() => navigate("/dashboard/contatos"))}>
                  <Users />
                  <span>{c.name}</span>
                  {c.company && <CommandShortcut>{c.company}</CommandShortcut>}
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {dealMatches.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Oportunidades">
              {dealMatches.map((d) => (
                <CommandItem key={`d-${d.id}`} onSelect={() => run(() => navigate("/dashboard/vendas"))}>
                  <KanbanSquare />
                  <span>{d.company}</span>
                  <CommandShortcut>{d.stage}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {productMatches.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Produtos">
              {productMatches.map((p) => (
                <CommandItem key={`p-${p.id}`} onSelect={() => run(() => navigate("/dashboard/produtos"))}>
                  <Package />
                  <span>{p.name}</span>
                  <CommandShortcut>{p.sku}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {taskMatches.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Tarefas">
              {taskMatches.map((t) => (
                <CommandItem key={`t-${t.id}`} onSelect={() => run(() => navigate("/dashboard/tarefas"))}>
                  <ListChecks />
                  <span>{t.title}</span>
                  <CommandShortcut>{t.owner}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        <CommandSeparator />
        {groups.map((g) => (
          <CommandGroup key={g.id} heading={g.label}>
            {g.items.map((item) => {
              const Icon = item.icon;
              return (
                <CommandItem
                  key={item.id}
                  onSelect={() => run(() => navigate(item.path))}
                  value={`${g.label} ${item.label} ${item.path}`}
                >
                  {Icon ? <Icon /> : <Settings />}
                  <span>{item.label}</span>
                  <CommandShortcut>{item.path}</CommandShortcut>
                </CommandItem>
              );
            })}
          </CommandGroup>
        ))}
      </CommandList>
    </CommandDialog>
  );
}
