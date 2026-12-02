import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { ArrowLeft, Clock, FileText, Search, Star } from "lucide-react";
import { SectionHeader } from "@/components/common/SectionHeader";
import { EmptyState } from "@/components/common/EmptyState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { usePageTitle } from "@/hooks/usePageTitle";
import { CONTRACT_TEMPLATES } from "@/data/contract-templates";
import { CONTRACT_CATEGORIES, type ContractCategoryId, type ContractTemplate } from "@/types/contract-templates";
import { useContractTemplatesStore } from "@/stores/contractTemplatesStore";
import { TemplatePreviewDrawer } from "@/components/contracts/TemplatePreviewDrawer";
import { salesFormHref } from "@/features/sales/openSalesForm";

/** F2-I4: os contratos moram na aba Contratos de Vendas (G5). */
const CONTRACTS_PATH = "/dashboard/vendas?aba=contratos";

type Filter = "all" | "favorites" | "recents" | ContractCategoryId;

export function ContractTemplatesPage() {
  usePageTitle("Biblioteca de contratos");
  const navigate = useNavigate();
  const { favorites, recents, pushRecent } = useContractTemplatesStore();

  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [previewing, setPreviewing] = useState<ContractTemplate | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return CONTRACT_TEMPLATES.filter((t) => {
      const matchesQuery =
        !q ||
        t.title.toLowerCase().includes(q) ||
        t.summary.toLowerCase().includes(q) ||
        t.tags.some((tag) => tag.toLowerCase().includes(q));
      if (!matchesQuery) return false;
      if (filter === "all") return true;
      if (filter === "favorites") return favorites.includes(t.id);
      if (filter === "recents") return recents.includes(t.id);
      return t.category === filter;
    });
  }, [search, filter, favorites, recents]);

  const countBy = (cat: ContractCategoryId) =>
    CONTRACT_TEMPLATES.filter((t) => t.category === cat).length;

  return (
    <div className="space-y-6">
      <SectionHeader
        eyebrow="Contratos"
        title="Biblioteca de modelos"
        description="Modelos oficiais organizados por categoria. Preview, variáveis e criação em um clique."
        action={
          <Button variant="outline" size="sm" onClick={() => navigate(CONTRACTS_PATH)}>
            <ArrowLeft className="mr-1.5 h-3.5 w-3.5" /> Voltar aos contratos
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[240px_1fr]">
        {/* Sidebar categorias */}
        <aside className="rounded-lg border border-border bg-card p-2 h-fit lg:sticky lg:top-20">
          <ScrollArea className="max-h-[70vh]">
            <nav className="flex flex-col gap-0.5">
              <SidebarButton
                active={filter === "all"}
                onClick={() => setFilter("all")}
                label="Todos"
                count={CONTRACT_TEMPLATES.length}
                icon={<FileText className="h-3.5 w-3.5" />}
              />
              <SidebarButton
                active={filter === "favorites"}
                onClick={() => setFilter("favorites")}
                label="Favoritos"
                count={favorites.length}
                icon={<Star className="h-3.5 w-3.5" />}
              />
              <SidebarButton
                active={filter === "recents"}
                onClick={() => setFilter("recents")}
                label="Recentes"
                count={recents.length}
                icon={<Clock className="h-3.5 w-3.5" />}
              />
              <div className="my-1 border-t border-border" />
              {CONTRACT_CATEGORIES.map((c) => (
                <SidebarButton
                  key={c.id}
                  active={filter === c.id}
                  onClick={() => setFilter(c.id)}
                  label={c.label}
                  count={countBy(c.id)}
                />
              ))}
            </nav>
          </ScrollArea>
        </aside>

        {/* Grid */}
        <div className="space-y-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por título, resumo ou tag"
              className="pl-9"
            />
          </div>

          {filtered.length === 0 ? (
            <EmptyState
              title="Nenhum modelo encontrado"
              description="Ajuste a busca ou selecione outra categoria."
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {filtered.map((t) => (
                <TemplateCard
                  key={t.id}
                  template={t}
                  favorite={favorites.includes(t.id)}
                  onOpen={() => {
                    pushRecent(t.id);
                    setPreviewing(t);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <TemplatePreviewDrawer
        template={previewing}
        onClose={() => setPreviewing(null)}
        onUse={({ title, sections, templateId }) => {
          // F2-I4: o contrato nasce no formulário único de vendas (cliente, itens e cobrança reais),
          // nunca mais um rascunho com cliente "A definir" no recurso antigo `contracts`. O texto do
          // modelo vai para a área de transferência (para colar nas observações), quando o navegador deixa.
          pushRecent(templateId);
          setPreviewing(null);
          const text = [title, ...sections.map((section) => `${section.title}\n${section.body}`)].join("\n\n");
          const copy = typeof navigator !== "undefined" && navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error("sem área de transferência"));
          void copy.then(
            () => toast.success("Texto do modelo copiado. Preencha cliente, itens e cobrança do contrato."),
            () => toast.info("Preencha cliente, itens e cobrança do contrato. O modelo continua na biblioteca para consulta."),
          );
          navigate(salesFormHref("recorrente"));
        }}
      />
    </div>
  );
}

function SidebarButton({
  active,
  onClick,
  label,
  count,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
  icon?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center justify-between gap-2 rounded-md px-3 py-1.5 text-left text-sm transition-colors",
        active
          ? "bg-secondary text-foreground font-medium"
          : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
      )}
    >
      <span className="flex items-center gap-2 truncate">
        {icon}
        {label}
      </span>
      <Badge variant="outline" className="shrink-0 text-[10px]">{count}</Badge>
    </button>
  );
}

function TemplateCard({
  template,
  favorite,
  onOpen,
}: {
  template: ContractTemplate;
  favorite: boolean;
  onOpen: () => void;
}) {
  const cat = CONTRACT_CATEGORIES.find((c) => c.id === template.category);
  return (
    <Card className="group flex flex-col transition-all hover:border-primary/40 hover:shadow-sm">
      <CardHeader className="space-y-1.5 pb-3">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-sm font-semibold leading-snug">{template.title}</CardTitle>
          {favorite && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />}
        </div>
        <p className="line-clamp-2 text-xs text-muted-foreground">{template.summary}</p>
      </CardHeader>
      <CardContent className="mt-auto flex flex-wrap items-center gap-1.5 pt-0">
        {cat && <Badge variant="secondary" className="text-[10px]">{cat.label}</Badge>}
        <Badge variant="outline" className="text-[10px]">v{template.version}</Badge>
        {template.variables.length > 0 && (
          <Badge variant="outline" className="text-[10px]">
            {template.variables.length} var
          </Badge>
        )}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onOpen}>
          Abrir
        </Button>
      </CardContent>
    </Card>
  );
}
