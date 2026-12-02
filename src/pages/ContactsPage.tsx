import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { Download, Eye, MessageCircle, Pencil, Search, Trash2, Upload, UserPlus, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { ClientFormDialog } from "@/components/forms/ClientFormDialog";
import { useContacts, useCreateContact, useDeleteContact } from "@/services/hooks/useContacts";
import { downloadCsv, parseCsvFile } from "@/lib/csv";
import { useDeals, useTasks } from "@/services/hooks";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { useAccess } from "@/features/access/useAccess";
import { PageHeader } from "@/components/ds/PageHeader";
import { RecordHistory } from "@/components/ds/RecordHistory";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { SidePanel } from "@/components/ds/SidePanel";
import type { Client, Task } from "@/types/sofia";
import type { PipelineDeal } from "@/types/domain";

export function ContactsPage() {
  usePageTitle("Clientes");
  const contactsQuery = useContacts();
  const { data: clients = [], isLoading } = contactsQuery;
  const { can } = useAccess();
  const canCreate = can("customers", "create");
  // F1-FIX9: Editar e Excluir só para quem o perfil permite (o servidor nega do mesmo jeito).
  const canEdit = can("customers", "edit");
  const canDelete = can("customers", "delete");
  // F2-FIX5 (LGPD): a planilha sai com CPF, telefone e e-mail completos; só para quem edita clientes
  // (o mesmo critério que mostra o documento sem máscara).
  const canExport = canEdit;
  const deleteContact = useDeleteContact();
  const createContact = useCreateContact();
  const importRef = useRef<HTMLInputElement>(null);
  // F1-FIX9: oportunidades e tarefas do cliente só para quem as vê (403 abria o aviso global).
  const { data: deals = [] } = useDeals({ enabled: can("sales") }) as { data: PipelineDeal[] };
  const { data: tasks = [] } = useTasks({ enabled: can("tasks") }) as { data: Task[] };

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Client | null>(null);
  const [viewing, setViewing] = useState<Client | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Client | null>(null);
  const [prefill, setPrefill] = useState<Record<string, string> | null>(null);

  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const state = location.state as { prefillClient?: Record<string, string> } | null;
    if (state?.prefillClient) {
      setEditing(null);
      setPrefill(state.prefillClient);
      setFormOpen(true);
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location, navigate]);

  // F1-G2: a paleta abre o cliente achado (`?registro=`) ou o formulário de novo cliente (`?novo=1`).
  useRecordFromUrl({
    records: clients,
    ready: !isLoading,
    onOpen: setViewing,
    onCreate: () => { setEditing(null); setFormOpen(true); },
    createResource: "customers",
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return clients.filter((c) => {
      const matchesQ = !q ||
        c.name.toLowerCase().includes(q) ||
        (c.phone ?? "").toLowerCase().includes(q) ||
        (c.email ?? "").toLowerCase().includes(q) ||
        (c.company ?? "").toLowerCase().includes(q);
      const matchesS = statusFilter === "all" || c.status === statusFilter;
      return matchesQ && matchesS;
    });
  }, [clients, search, statusFilter]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Clientes"
        description="Gestão de leads e clientes."
        actions={<>
          {canCreate ? <><input ref={importRef} type="file" accept=".csv,text/csv" className="hidden" onChange={async (event) => {
            const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
            try {
              const rows = await parseCsvFile(file); let imported = 0; const failures: number[] = [];
              for (const [index, row] of rows.entries()) {
                const name = row.nome || row.name; if (!name) { failures.push(index + 2); continue; }
                try { await createContact.mutateAsync({ name, phone: row.telefone || row.phone, email: row.e_mail || row.email, company: row.empresa || row.company, document: row.cpf_cnpj || row.document, city: row.cidade || row.city, status: row.status === "Inativo" || row.status === "Ativo" ? row.status : "Lead", tags: (row.tags || "").split(/[|,]/).map((v) => v.trim()).filter(Boolean), notes: row.observacoes || row.notes, createdAt: new Date().toISOString() }); imported += 1; }
                catch { failures.push(index + 2); }
              }
              toast.success(`${imported} cliente(s) importado(s)`, failures.length ? { description: `Linhas com erro: ${failures.slice(0, 20).join(", ")}` } : undefined);
            } catch { toast.error("CSV inválido", { description: "Use até 5.000 linhas e 5 MB, com cabeçalho nome." }); }
          }} />
          <Button variant="outline" onClick={() => importRef.current?.click()} disabled={createContact.isPending}><Upload className="mr-2 h-4 w-4" /> Importar CSV</Button></> : null}
          {canExport ? <Button variant="outline" disabled={!clients.length} onClick={() => downloadCsv("clientes.csv", clients.map(({ id: _id, createdAt: _createdAt, ...client }) => client))}><Download className="mr-2 h-4 w-4" /> Exportar CSV</Button> : null}
          {canCreate ? <Button onClick={() => { setEditing(null); setFormOpen(true); }} className="gap-2"><UserPlus className="h-4 w-4" /> Novo cliente</Button> : null}
        </>}
      />

      <ScreenBody
        query={contactsQuery}
        loadingTitle="Carregando clientes…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        empty={{
          title: "Nenhum cliente cadastrado",
          description: "Cadastre o primeiro cliente ou importe uma planilha CSV.",
          action: canCreate ? { label: "Novo cliente", onClick: () => { setEditing(null); setFormOpen(true); } } : undefined,
        }}
      >
      <div className="sofia-surface p-4">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative max-w-md flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-9" placeholder="Buscar por nome, telefone, e-mail ou empresa"
              value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos os status</SelectItem>
              <SelectItem value="Lead">Lead</SelectItem>
              <SelectItem value="Ativo">Ativo</SelectItem>
              <SelectItem value="Inativo">Inativo</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {isLoading ? (
          <ContactsTableSkeleton />
        ) : filtered.length === 0 ? (
          <EmptyState onCreate={canCreate ? () => { setEditing(null); setFormOpen(true); } : undefined} />
        ) : (<>
          <div className="hidden overflow-x-auto md:block" data-testid="contacts-desktop-table">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nome</TableHead>
                  <TableHead>Contato</TableHead>
                  <TableHead>Empresa</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Tags</TableHead>
                  <TableHead className="w-32 text-right">Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell><span className="font-medium">{c.name}</span></TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <div>{c.phone}</div><div>{c.email}</div>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{c.company ?? "—"}</TableCell>
                    <TableCell><Badge variant="secondary">{c.status}</Badge></TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {c.tags.map((t) => <Badge key={t} variant="outline" className="text-[10px]">{t}</Badge>)}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
 <Button size="icon" variant="ghost" aria-label="Visualizar" onClick={() => setViewing(c)} >
                          <Eye className="h-4 w-4" />
                        </Button>
 {canEdit ? (
                          <Button size="icon" variant="ghost" aria-label="Editar" onClick={() => { setEditing(c); setFormOpen(true); }} >
                            <Pencil className="h-4 w-4" />
                          </Button>
                        ) : null}
                        {canDelete ? (
                          <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => setConfirmDelete(c)} >
                            <Trash2 className="h-4 w-4 text-destructive" />
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <ContactMobileList
            clients={filtered}
            onView={setViewing}
            onEdit={canEdit ? (client) => { setEditing(client); setFormOpen(true); } : undefined}
            onDelete={canDelete ? setConfirmDelete : undefined}
          />
        </>)}
      </div>
      </ScreenBody>

      <ClientFormDialog
        open={formOpen}
        onOpenChange={(o) => { setFormOpen(o); if (!o) setPrefill(null); }}
        client={editing}
        prefill={editing ? null : prefill}
      />

      <SidePanel open={!!viewing} onOpenChange={(o) => !o && setViewing(null)} title={viewing?.name ?? "Cliente"}>
        {viewing && (() => {
          const relatedDeals = deals.filter((d) => d.clientId === viewing.id);
          const relatedTasks = tasks.filter((t) => t.clientId === viewing.id);
          return (
            <>
              <p className="text-sm text-muted-foreground">{viewing.company ?? "Sem empresa"}</p>
              {/* F1-B7 (pendência da D4): o histórico do cliente vem da trilha de auditoria. */}
              <Tabs defaultValue="dados" className="mt-3">
                <TabsList>
                  <TabsTrigger value="dados">Dados</TabsTrigger>
                  <TabsTrigger value="historico">Histórico</TabsTrigger>
                </TabsList>
                <TabsContent value="dados">
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      disabled
                      title="Abertura de conversa exige contrato real do canal WhatsApp/Inbox."
                      onClick={() => {
                        toast.error("Conversa WhatsApp indisponível", {
                          description: "Abertura de canal exige backend/provider real; nenhum envio local foi iniciado.",
                        });
                      }}
                    >
                      <MessageCircle className="mr-1 h-4 w-4" /> Abrir conversa
                    </Button>
                    {canEdit ? (
                      <Button size="sm" variant="outline" onClick={() => { setEditing(viewing); setFormOpen(true); setViewing(null); }}>
                        <Pencil className="mr-1 h-4 w-4" /> Editar
                      </Button>
                    ) : null}
                  </div>

                  <dl className="mt-4 space-y-3 text-sm">
                    <Row label="Telefone" value={viewing.phone ?? "—"} />
                    <Row label="E-mail" value={viewing.email ?? "—"} />
                    <Row label="CPF/CNPJ" value={viewing.document ?? "—"} />
                    <Row label="Cidade" value={viewing.city ?? "—"} />
                    <Row label="Status" value={viewing.status} />
                    <Row label="Tags" value={viewing.tags.join(", ") || "—"} />
                    <div>
                      <p className="text-xs text-muted-foreground">Observações</p>
                      <p className="mt-1">{viewing.notes ?? "—"}</p>
                    </div>
                  </dl>

                  <div className="mt-4">
                    <p className="mb-2 text-xs font-medium text-muted-foreground">Oportunidades vinculadas</p>
                    {relatedDeals.length === 0 ? (
                      <p className="text-xs text-muted-foreground">Nenhuma oportunidade.</p>
                    ) : (
                      <div className="space-y-2">
                        {relatedDeals.map((d) => (
                          <div key={d.id} className="rounded-md border p-2 text-sm">
                            <p className="font-medium">{d.company}</p>
                            <p className="text-xs text-muted-foreground">{d.priority} · R$ {d.value.toLocaleString("pt-BR")}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="mt-4">
                    <p className="mb-2 text-xs font-medium text-muted-foreground">Tarefas vinculadas</p>
                    {relatedTasks.length === 0 ? (
                      <p className="text-xs text-muted-foreground">Nenhuma tarefa.</p>
                    ) : (
                      <div className="space-y-2">
                        {relatedTasks.map((t) => (
                          <div key={t.id} className="rounded-md border p-2 text-sm">
                            <p className="font-medium">{t.title}</p>
                            <p className="text-xs text-muted-foreground">{t.owner} · {t.status}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </TabsContent>
                <TabsContent value="historico">
                  <RecordHistory resource="contacts" recordId={viewing.id} />
                </TabsContent>
              </Tabs>
            </>
          );
        })()}
      </SidePanel>

      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir cliente?</AlertDialogTitle>
            <AlertDialogDescription>
              Esta ação removerá {confirmDelete?.name} da base. Não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmDelete) {
                  deleteContact.mutate(confirmDelete.id, {
                    onSuccess: () => toast.success("Cliente removido"),
                  });
                }
                setConfirmDelete(null);
              }}
            >
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Classes inteiras (o Tailwind só gera o que aparece escrito no código). */
const MOBILE_ACTION_COLUMNS: Record<number, string> = { 1: "grid-cols-1", 2: "grid-cols-2", 3: "grid-cols-3" };

export function ContactMobileList({ clients, onView, onEdit, onDelete }: {
  clients: Client[];
  onView: (client: Client) => void;
  /** Sem ele (perfil sem editar), o botão Editar não aparece. */
  onEdit?: (client: Client) => void;
  onDelete?: (client: Client) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="contacts-mobile-list">
      {clients.map((client) => (
        <article key={client.id} className="rounded-xl border bg-card p-4 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="truncate font-semibold">{client.name}</h2>
              <p className="truncate text-sm text-muted-foreground">{client.company || "Sem empresa informada"}</p>
            </div>
            <Badge variant="secondary">{client.status}</Badge>
          </div>
          <dl className="mt-3 grid gap-1 text-sm">
            {client.phone ? <div><dt className="sr-only">Telefone</dt><dd>{client.phone}</dd></div> : null}
            {client.email ? <div><dt className="sr-only">E-mail</dt><dd className="break-all text-muted-foreground">{client.email}</dd></div> : null}
          </dl>
          {client.tags.length ? <div className="mt-3 flex flex-wrap gap-1">{client.tags.map((tag) => <Badge key={tag} variant="outline" className="text-[10px]">{tag}</Badge>)}</div> : null}
          {/* F1-FIX12 item B: a grade acompanha as ações que o perfil tem (sem colunas vazias). */}
          <div className={`mt-4 grid gap-2 ${MOBILE_ACTION_COLUMNS[1 + (onEdit ? 1 : 0) + (onDelete ? 1 : 0)]}`}>
            <Button size="sm" variant="outline" onClick={() => onView(client)}><Eye className="mr-1 h-4 w-4" />Ver</Button>
            {onEdit ? <Button size="sm" variant="outline" onClick={() => onEdit(client)}><Pencil className="mr-1 h-4 w-4" />Editar</Button> : null}
            {onDelete ? <Button size="sm" variant="outline" className="text-destructive" onClick={() => onDelete(client)}><Trash2 className="mr-1 h-4 w-4" />Excluir</Button> : null}
          </div>
        </article>
      ))}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border pb-2 last:border-0">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span>{value}</span>
    </div>
  );
}

function EmptyState({ onCreate }: { onCreate?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        <Users className="h-6 w-6 text-muted-foreground" />
      </div>
      <div>
        <p className="font-medium">Nenhum cliente encontrado</p>
        <p className="text-sm text-muted-foreground">Cadastre seu primeiro contato para começar.</p>
      </div>
      {onCreate ? <Button onClick={onCreate} className="gap-2"><UserPlus className="h-4 w-4" /> Novo cliente</Button> : null}
    </div>
  );
}

function ContactsTableSkeleton() {
  return (
    <div className="space-y-2 py-2">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 py-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-32" />
          <Skeleton className="ml-auto h-7 w-16" />
        </div>
      ))}
    </div>
  );
}
