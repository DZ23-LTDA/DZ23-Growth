import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CrudTable, StatusPill } from "@/components/common/CrudTable";
import { EntityFormDialog, type FieldDef } from "@/components/common/EntityFormDialog";
import { useDocumentsHooks } from "@/services/hooks";
import { useEntityCrud } from "@/services/hooks/useEntityCrud";
import type { SofiaDocument } from "@/types/entities";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { runtime } from "@/config/runtime";
import { DocumentsApiClient, type StoredDocumentDto } from "@/services/documents-api.service";
import { useTenant } from "@/hooks/useTenant";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";

const fields: FieldDef[] = [
  { name: "name", label: "Nome", type: "text", required: true },
  { name: "type", label: "Tipo", type: "text", placeholder: "PDF, DOCX..." },
  { name: "clientName", label: "Cliente relacionado", type: "text" },
  { name: "tags", label: "Tags (vírgula)", type: "text" },
  { name: "validUntil", label: "Validade", type: "date" },
  { name: "status", label: "Status", type: "select", options: [
    { value: "Ativo", label: "Ativo" }, { value: "Vencido", label: "Vencido" }, { value: "Arquivado", label: "Arquivado" },
  ], required: true },
  { name: "sizeKb", label: "Tamanho (KB)", type: "number" },
];

export function DocumentsPage() {
  return runtime.USE_REST_API ? <ApiDocumentsPage /> : <LocalDocumentsPage />;
}

export function StoredDocumentMobileList({ documents, onOpen, onDelete, deleting = false, highlightedId = null }: {
  documents: StoredDocumentDto[];
  /** Documento achado na busca (F1-G3): destacado também no celular. */
  highlightedId?: string | null;
  onOpen: (id: string) => void;
  onDelete?: (document: StoredDocumentDto) => void;
  deleting?: boolean;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="documents-mobile-list">
      {documents.map((document) => (
        <article
          key={document.id}
          data-document-id={document.id}
          aria-current={highlightedId === document.id ? "true" : undefined}
          className={highlightedId === document.id ? "rounded-lg border border-primary bg-primary/10 p-4" : "rounded-lg border bg-card p-4"}
        >
          <p className="break-words font-medium">{document.filename}</p>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
            <div><dt className="text-muted-foreground">Formato</dt><dd>{document.mimeType}</dd></div>
            <div><dt className="text-muted-foreground">Tamanho</dt><dd>{Math.ceil(document.sizeBytes / 1024)} KB</dd></div>
          </dl>
          <div className="mt-4 grid grid-cols-2 gap-2"><Button size="sm" variant="outline" onClick={() => onOpen(document.id)}>Abrir documento</Button>{onDelete ? <Button size="sm" variant="destructive" disabled={deleting} onClick={() => onDelete(document)}><Trash2 className="mr-1 h-4 w-4" />Excluir</Button> : null}</div>
        </article>
      ))}
    </div>
  );
}

function ApiDocumentsPage() {
  usePageTitle("Documentos");
  const companyId = useTenant().tenant.company.id;
  const queryClient = useQueryClient();
  const { can } = useAccess();
  const canUpload = can("documents", "create");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [documentToDelete, setDocumentToDelete] = useState<StoredDocumentDto | null>(null);
  const documents = useQuery({ queryKey: ["documents", companyId], queryFn: () => DocumentsApiClient.list(companyId) });
  const upload = useMutation({
    mutationFn: (file: File) => DocumentsApiClient.upload(companyId, file),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["documents", companyId] });
      toast.success("Documento enviado com segurança.");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Não foi possível enviar o documento. Tente novamente."),
  });
  const remove = useMutation({
    mutationFn: (id: string) => DocumentsApiClient.remove(companyId, id),
    onSuccess: async () => {
      setDocumentToDelete(null);
      await queryClient.invalidateQueries({ queryKey: ["documents", companyId] });
      toast.success("Documento excluído com segurança.");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "Não foi possível excluir o documento."),
  });
  async function download(id: string) {
    try {
      const result = await DocumentsApiClient.downloadUrl(companyId, id);
      window.open(result.downloadUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível abrir o documento. Tente novamente.");
    }
  }
  const items = documents.data ?? [];
  const confirmDelete = (document: StoredDocumentDto) => setDocumentToDelete(document);
  // F1-G3: a paleta leva ao documento achado (`?registro=`): a linha fica destacada. Abrir o
  // arquivo continua sendo um clique da pessoa (abrir aba sozinho seria bloqueado pelo navegador).
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  useRecordFromUrl({
    records: items,
    ready: !documents.isLoading,
    onOpen: (document) => setHighlightedId(document.id),
  });
  useEffect(() => {
    if (!highlightedId) return;
    // Uma cópia na tabela (tela larga) e outra na lista (celular): rola até a que está visível.
    const targets = window.document.querySelectorAll<HTMLElement>(`[data-document-id="${CSS.escape(highlightedId)}"]`);
    [...targets].find((element) => element.getClientRects().length > 0)?.scrollIntoView?.({ block: "center" });
  }, [highlightedId]);

  return (
    <div className="space-y-4">
      <PageHeader title="Documentos" description="Arquivos da empresa guardados com segurança." />
      <Alert>
        <AlertTitle>Seus documentos estão protegidos</AlertTitle>
        <AlertDescription>Somente pessoas autorizadas desta empresa podem enviar e abrir os arquivos.</AlertDescription>
      </Alert>
      <Card>
        <CardHeader className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
          <CardTitle className="text-base">Documentos</CardTitle>
          {canUpload ? (
            <div className="space-y-1 sm:max-w-xs">
              <Input ref={fileInputRef} aria-label="Escolher documento PDF" type="file" accept="application/pdf" disabled={upload.isPending} onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) upload.mutate(file);
              }} />
              <p className="text-xs text-muted-foreground">Selecione um arquivo PDF para enviar.</p>
            </div>
          ) : null}
        </CardHeader>
        <CardContent>
          <ScreenBody
            query={documents}
            loadingTitle="Carregando documentos…"
            isEmpty={(data) => Array.isArray(data) && data.length === 0}
            empty={{
              title: "Nenhum documento enviado",
              description: canUpload ? "Envie o primeiro PDF da empresa." : "Quando alguém enviar um PDF, ele aparece aqui.",
              action: canUpload ? { label: "Escolher PDF", onClick: () => fileInputRef.current?.click() } : undefined,
            }}
          >
              <div className="hidden md:block" data-testid="documents-desktop-table">
                <Table><TableHeader><TableRow><TableHead>Arquivo</TableHead><TableHead>Formato</TableHead><TableHead>Tamanho</TableHead><TableHead className="text-right">Ações</TableHead></TableRow></TableHeader><TableBody>{items.map((document) => <TableRow key={document.id} data-document-id={document.id} aria-current={highlightedId === document.id ? "true" : undefined} className={highlightedId === document.id ? "bg-primary/10" : undefined}><TableCell className="font-medium">{document.filename}</TableCell><TableCell>{document.mimeType}</TableCell><TableCell>{Math.ceil(document.sizeBytes / 1024)} KB</TableCell><TableCell className="text-right"><div className="inline-flex gap-2"><Button size="sm" variant="outline" onClick={() => download(document.id)}>Abrir</Button><Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => confirmDelete(document)}><Trash2 className="mr-1 h-4 w-4" />Excluir</Button></div></TableCell></TableRow>)}</TableBody></Table>
              </div>
              <StoredDocumentMobileList documents={items} onOpen={download} onDelete={confirmDelete} deleting={remove.isPending} highlightedId={highlightedId} />
          </ScreenBody>
        </CardContent>
      </Card>
      <AlertDialog open={Boolean(documentToDelete)} onOpenChange={(open) => { if (!open && !remove.isPending) setDocumentToDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir documento?</AlertDialogTitle>
            <AlertDialogDescription>
              {documentToDelete
                ? `O arquivo ${documentToDelete.filename} será removido do armazenamento da empresa. Esta ação não pode ser desfeita.`
                : "O arquivo será removido do armazenamento da empresa."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Manter documento</AlertDialogCancel>
            <AlertDialogAction
              disabled={!documentToDelete || remove.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault();
                if (documentToDelete) remove.mutate(documentToDelete.id);
              }}
            >
              {remove.isPending ? "Excluindo…" : "Excluir documento"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function LocalDocumentsPage() {
  usePageTitle("Documentos");
  const { items, isLoading, create, update, remove } = useEntityCrud<SofiaDocument>(useDocumentsHooks);
  const listQuery = useDocumentsHooks.useList();
  const { can } = useAccess();

  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<SofiaDocument | null>(null);

  // F1-G3: a paleta abre a referência achada (`?registro=`); `?novo=1` abre o cadastro.
  useRecordFromUrl({
    records: items,
    ready: !isLoading,
    onOpen: (document) => { setEditing(document); setOpen(true); },
    onCreate: () => { setEditing(null); setOpen(true); },
    createResource: "documents",
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => !q || i.name.toLowerCase().includes(q) || (i.clientName ?? "").toLowerCase().includes(q));
  }, [items, search]);

  return (
    <>
      <div className="space-y-4">
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Storage documental pendente</AlertTitle>
          <AlertDescription>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <span>
                Este módulo mantém apenas metadados e referências. Upload, download e compartilhamento real ficam bloqueados
                até existir contrato público tenant-aware com MinIO, URLs assinadas, permissões e auditoria.
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0 border-amber-300 bg-amber-100 text-amber-950 hover:bg-amber-200"
                onClick={() => {
                  setEditing(null);
                  setOpen(true);
                }}
              >
                Cadastrar referência
              </Button>
            </div>
          </AlertDescription>
        </Alert>

        <CrudTable<SofiaDocument>
          title="Documentos"
          query={listQuery}
          canCreate={can("documents", "create")}
          description="Catálogo de referências de documentos. Upload, download e compartilhamento real ficam bloqueados até o storage documental estar ativo."
          items={filtered}
          search={search}
          onSearchChange={setSearch}
          searchPlaceholder="Buscar documentos"
          emptyTitle="Nenhuma referência de documento cadastrada"
          emptyDescription="Cadastre contratos, propostas e materiais como referência operacional enquanto o upload real permanece bloqueado."
          createLabel="Cadastrar referência"
          onCreate={() => { setEditing(null); setOpen(true); }}
          onEdit={(i) => { setEditing(i); setOpen(true); }}
          onDelete={(i) => remove(i.id)}
          extraActions={(i) => (
            <>
              <Button size="sm" variant="ghost" disabled title="Download real depende do módulo de storage de documentos">
                Baixar
              </Button>
              <Button size="sm" variant="ghost" disabled title="Envio real depende do módulo de compartilhamento de documentos">
                Enviar
              </Button>
            </>
          )}
          columns={[
            { key: "n", header: "Nome", render: (i) => <span className="font-medium">{i.name}</span> },
            { key: "t", header: "Tipo", render: (i) => <span className="text-muted-foreground">{i.type}</span> },
            { key: "c", header: "Cliente", render: (i) => i.clientName ?? "—" },
            { key: "tg", header: "Tags", render: (i) => i.tags.join(", ") || "—" },
            { key: "v", header: "Validade", render: (i) => i.validUntil ?? "—" },
            { key: "s", header: "Status", render: (i) => <StatusPill tone={i.status === "Ativo" ? "green" : i.status === "Vencido" ? "red" : "gray"}>{i.status}</StatusPill> },
          ]}
        />
      </div>
      <EntityFormDialog
        open={open} onOpenChange={setOpen}
        formKey={editing ? `documentos:editar:${editing.id}` : "documentos:novo"}
        title={editing ? "Editar referência de documento" : "Nova referência de documento"}
        fields={fields}
        initial={editing ? { ...editing, tags: editing.tags.join(", ") } : { status: "Ativo", sizeKb: 0 }}
        onSubmit={(v) => {
          const data = {
            name: String(v.name ?? ""),
            type: String(v.type ?? "PDF"),
            clientName: String(v.clientName ?? ""),
            tags: String(v.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean),
            validUntil: String(v.validUntil ?? ""),
            status: (v.status as SofiaDocument["status"]) ?? "Ativo",
            sizeKb: Number(v.sizeKb ?? 0),
          };
          if (editing) { update(editing.id, data); toast.success("Referência de documento atualizada"); }
          else { create(data); toast.success("Referência de documento cadastrada"); }
        }}
      />
    </>
  );
}
