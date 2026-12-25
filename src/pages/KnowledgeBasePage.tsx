import { useMemo, useState } from "react";
import { toast } from "sonner";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import { CrudTable, StatusPill } from "@/components/common/CrudTable";
import { EntityFormDialog, type FieldDef } from "@/components/common/EntityFormDialog";
import { useKnowledgeHooks } from "@/services/hooks";
import { useEntityCrud } from "@/services/hooks/useEntityCrud";
import { useInboxStore, type InboxMacro } from "@/stores/inboxStore";
import { sanitizeServiceChannels } from "@/stores/serviceSettingsStore";
import type { KnowledgeArticle } from "@/types/entities";
import { usePageTitle } from "@/hooks/usePageTitle";
import { knowledgeTrainingService } from "@/services/knowledge-training.service";
import { CompanySettingsApiClient } from "@/services/company-settings.service";
import { useTenant } from "@/hooks/useTenant";
import { useAccess } from "@/features/access/useAccess";

const fields: FieldDef[] = [
  { name: "title", label: "Título", type: "text", required: true, span: 2 },
  { name: "category", label: "Categoria", type: "text", required: true },
  { name: "tags", label: "Tags (vírgula)", type: "text" },
  { name: "modules", label: "Módulos (vírgula: whatsapp, crm, finance...)", type: "text", span: 2 },
  { name: "status", label: "Status", type: "select", options: [
    { value: "Rascunho", label: "Rascunho" }, { value: "Publicado", label: "Publicado" }, { value: "Arquivado", label: "Arquivado" },
  ], required: true, span: 2 },
  { name: "content", label: "Conteúdo", type: "textarea", span: 2 },
];

export function KnowledgeBasePage() {
  const companyZone = useCompanyZone();
  // F1-FIX14: treinar a Sofia com um artigo exige sofia.edit no servidor.
  const canTrain = useAccess().can("sofia", "edit");
  usePageTitle("Base de Conhecimento");
  const { tenant } = useTenant();
  const { items, create, update, remove, refresh } = useEntityCrud<KnowledgeArticle>(useKnowledgeHooks);

  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<KnowledgeArticle | null>(null);
  const [trainingId, setTrainingId] = useState<string | null>(null);
  const [addingMacroId, setAddingMacroId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => !q || i.title.toLowerCase().includes(q) || i.category.toLowerCase().includes(q));
  }, [items, search]);

  const train = async (a: KnowledgeArticle) => {
    setTrainingId(a.id);
    try {
      await knowledgeTrainingService.train(a.id);
      await refresh();
      toast.success(`Sofia treinada com "${a.title}"`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível treinar a Sofia.");
    } finally {
      setTrainingId(null);
    }
  };

  const addToInbox = async (article: KnowledgeArticle) => {
    setAddingMacroId(article.id);
    try {
      const settings = await CompanySettingsApiClient.get(tenant.company.id);
      const storedMacros = settings.serviceSettings?.macros;
      const current = Array.isArray(storedMacros) ? storedMacros.filter(isInboxMacro) : useInboxStore.getState().macros;
      const macro: InboxMacro = { id: `knowledge:${article.id}`, title: article.title, body: article.content };
      const macros = [...current.filter((item) => item.id !== macro.id), macro];
      // F0-B7: regrava só canais suportados (DEC-44); canais removidos de configuração antiga não voltam.
      const nextSettings = { ...(settings.serviceSettings ?? {}), macros };
      await CompanySettingsApiClient.update(tenant.company.id, {
        serviceSettings: sanitizeServiceChannels(nextSettings),
      });
      useInboxStore.setState({ macros });
      toast.success("Adicionado às respostas rápidas do Inbox");
    } catch {
      toast.error("Não foi possível salvar a resposta rápida no Inbox.");
    } finally {
      setAddingMacroId(null);
    }
  };

  return (
    <>
      <CrudTable<KnowledgeArticle>
        title="Base de Conhecimento"
        description="Treine a Sofia com seu conteúdo."
        items={filtered}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Buscar artigos"
        emptyTitle="Nenhum artigo na base de conhecimento"
        emptyDescription="Documente processos e respostas frequentes para a equipe e a Sofia IA."
        createLabel="Criar primeiro artigo"
        onCreate={() => { setEditing(null); setOpen(true); }}
        onEdit={(i) => { setEditing(i); setOpen(true); }}
        onDelete={(i) => remove(i.id)}
        extraActions={(i) => (
          <>
            <Button size="sm" variant="ghost" disabled={trainingId !== null || !canTrain} onClick={() => void train(i)}>
              {trainingId === i.id ? "Treinando…" : "Treinar Sofia"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={addingMacroId !== null}
              onClick={() => void addToInbox(i)}
            >
              {addingMacroId === i.id ? "Salvando…" : "Usar no Inbox"}
            </Button>
          </>
        )}
        columns={[
          { key: "t", header: "Título", render: (i) => <span className="font-medium">{i.title}</span> },
          { key: "c", header: "Categoria", render: (i) => i.category },
          { key: "tg", header: "Tags", render: (i) => i.tags.join(", ") || "—" },
          { key: "tr", header: "Treinado", render: (i) => i.trainedAt ? formatInstant(i.trainedAt, companyZone, "data") : "—" },
          { key: "s", header: "Status", render: (i) => <StatusPill tone={i.status === "Publicado" ? "green" : i.status === "Arquivado" ? "gray" : "amber"}>{i.status}</StatusPill> },
        ]}
      />
      <EntityFormDialog
        open={open} onOpenChange={setOpen}
        formKey={editing ? `artigos:editar:${editing.id}` : "artigos:novo"}
        title={editing ? "Editar artigo" : "Novo artigo"}
        fields={fields}
        initial={editing ? { ...editing, tags: editing.tags.join(", "), modules: (editing.modules ?? []).join(", ") } : { status: "Rascunho" }}
        onSubmit={(v) => {
          const data = {
            title: String(v.title ?? ""),
            category: String(v.category ?? "Geral"),
            tags: String(v.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
            modules: String(v.modules ?? "").split(",").map((t) => t.trim()).filter(Boolean),
            content: String(v.content ?? ""),
            status: (v.status as KnowledgeArticle["status"]) ?? "Rascunho",
          };
          if (editing) { update(editing.id, data); toast.success("Artigo atualizado"); }
          else { create(data); toast.success("Artigo criado"); }
        }}
      />
    </>
  );
}

function isInboxMacro(value: unknown): value is InboxMacro {
  if (!value || typeof value !== "object") return false;
  const macro = value as Partial<InboxMacro>;
  return typeof macro.id === "string" && typeof macro.title === "string" && typeof macro.body === "string";
}
