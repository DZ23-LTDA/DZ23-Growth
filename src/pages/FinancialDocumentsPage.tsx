import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  FileText,
  Plus,
  Eye,
  Trash2,
  Copy,
  Printer,
  Download,
  Send,
  Mail,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useAccess } from "@/features/access/useAccess";
import {
  useFinancialDocuments,
  useCreateFinancialDocument,
  useUpdateFinancialDocument,
  useDeleteFinancialDocument,
} from "@/services/hooks/useFinancialDocuments";
import {
  DOC_TYPE_LABEL,
  type FinancialDocument,
  type FinancialDocumentType,
} from "@/stores/financialDocumentsStore";
import { formatBRL } from "@/lib/credit-calculations";
import { downloadFinancialDocumentPdf } from "@/services/financial-document-pdf.service";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field as LabeledField } from "@/components/ds/Field";
import { awaitingDay, useBusinessDay, type BusinessDay } from "@/hooks/useBusinessDay";

const TYPES: FinancialDocumentType[] = [
  "recibo",
  "nota-promissoria",
  "confissao-divida",
  "termo-quitacao",
  "contrato-parcelamento",
];

/** `today` é o dia da EMPRESA; "" (fuso ainda sem leitura) deixa a emissão vazia para a pessoa escolher. */
function emptyDoc(type: FinancialDocumentType, today: string): Partial<FinancialDocument> {
  return {
    type,
    number: `DOC-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    creditor: "",
    debtor: "",
    amount: 0,
    issueDate: today,
  };
}

export function FinancialDocumentsPage() {
  usePageTitle("Documentos Financeiros");
  const { can } = useAccess();
  const canCreate = can("documents", "create");
  const { data: items = [] } = useFinancialDocuments();
  const createM = useCreateFinancialDocument();
  const updateM = useUpdateFinancialDocument();
  const removeM = useDeleteFinancialDocument();

  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Partial<FinancialDocument> | null>(null);
  const [viewing, setViewing] = useState<FinancialDocument | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => {
      const matchQ =
        !q ||
        i.creditor.toLowerCase().includes(q) ||
        i.debtor.toLowerCase().includes(q) ||
        i.number.toLowerCase().includes(q);
      const matchT = typeFilter === "all" || i.type === typeFilter;
      return matchQ && matchT;
    });
  }, [items, search, typeFilter]);

  const day = useBusinessDay();
  // FUSO-TELAS: documento novo aberto antes do fuso chegar: a emissão (ainda vazia) recebe o dia da empresa quando ele chega.
  useEffect(() => {
    // Só quando o dia chega (não a cada mudança do formulário): quem apaga a data para digitar outra fica com o campo vazio.
    setEditing((current) => (current && !current.id && current.issueDate === "" && day.today ? { ...current, issueDate: day.today } : current));
  }, [day.today]);

  const handleNew = (type: FinancialDocumentType) => {
    setEditing(emptyDoc(type, day.todayNow()));
    setOpen(true);
  };

  const handleSave = () => {
    if (!editing) return;
    if (!editing.creditor?.trim() || !editing.debtor?.trim()) {
      toast.error("Credor e devedor são obrigatórios.");
      return;
    }
    if (!editing.issueDate) {
      toast.error("Informe a data de emissão.");
      return;
    }
    if (editing.id) {
      updateM.mutate(
        { id: editing.id, patch: editing },
        {
          onSuccess: () => {
            toast.success("Documento atualizado.");
            setOpen(false);
          },
        },
      );
    } else {
      createM.mutate(editing as Partial<FinancialDocument>, {
        onSuccess: () => {
          toast.success("Documento criado.");
          setOpen(false);
        },
      });
    }
  };

  const handleDuplicate = (d: FinancialDocument) => {
    const { id: _id, createdAt: _c, ...rest } = d;
    void _id;
    void _c;
    createM.mutate(
      { ...rest, number: `${rest.number}-COPIA` },
      { onSuccess: () => toast.success("Documento duplicado.") },
    );
  };

  return (
    <div className="space-y-6">
      <Alert>
        <AlertTitle>Aviso</AlertTitle>
        <AlertDescription>
          Crie o rascunho e gere o PDF verificável. A validade jurídica depende do
          conteúdo, das partes e do método de assinatura aplicável.
        </AlertDescription>
      </Alert>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Documentos Financeiros</h1>
          <p className="text-sm text-muted-foreground">
            Recibos, notas promissórias, confissões de dívida e termos de quitação.
          </p>
        </div>
        {/* F1-FIX6 item 10: só quem pode criar documentos vê o botão (o servidor decide). */}
        {canCreate && (
        <div className="flex gap-2">
          <Select onValueChange={(v) => handleNew(v as FinancialDocumentType)}>
            <SelectTrigger className="w-[220px]" aria-label="Novo documento">
              <Plus className="mr-2 h-4 w-4" />
              <SelectValue placeholder="Novo documento" />
            </SelectTrigger>
            <SelectContent>
              {TYPES.map((t) => (
                <SelectItem key={t} value={t}>
                  {DOC_TYPE_LABEL[t]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        )}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Documentos emitidos</CardTitle>
          <CardDescription>{items.length} documento(s) na base.</CardDescription>
          <div className="flex flex-wrap gap-2 pt-2">
            <Input
              aria-label="Buscar documento"
              placeholder="Buscar por número, credor ou devedor"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="max-w-sm"
            />
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger className="w-[200px]" aria-label="Filtrar por tipo">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos os tipos</SelectItem>
                {TYPES.map((t) => (
                  <SelectItem key={t} value={t}>
                    {DOC_TYPE_LABEL[t]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Número</TableHead>
                <TableHead>Tipo</TableHead>
                <TableHead>Credor</TableHead>
                <TableHead>Devedor</TableHead>
                <TableHead>Valor</TableHead>
                <TableHead>Emissão</TableHead>
                <TableHead className="text-right">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((d) => (
                <TableRow key={d.id}>
                  <TableCell className="font-mono text-xs">{d.number}</TableCell>
                  <TableCell>
                    <Badge variant="secondary">{DOC_TYPE_LABEL[d.type]}</Badge>
                  </TableCell>
                  <TableCell>{d.creditor}</TableCell>
                  <TableCell>{d.debtor}</TableCell>
                  <TableCell>{formatBRL(d.amount)}</TableCell>
                  <TableCell>{d.issueDate}</TableCell>
                  <TableCell className="text-right">
                    <div className="inline-flex gap-1">
                      <Button size="icon" variant="ghost" aria-label="Visualizar" onClick={() => setViewing(d)} title="Visualizar">
                        <Eye className="h-4 w-4" />
                      </Button>
                      <Button size="icon" variant="ghost" aria-label="Duplicar" onClick={() => handleDuplicate(d)} title="Duplicar">
                        <Copy className="h-4 w-4" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Editar" onClick={() => {
                          setEditing(d);
                          setOpen(true);
                        }}
                        title="Editar"
                      >
                        <FileText className="h-4 w-4" />
                      </Button>
                      <Button
                        size="icon" aria-label="Excluir"
                        variant="ghost"
                        onClick={() =>
                          removeM.mutate(d.id, {
                            onSuccess: () => toast.success("Documento removido."),
                          })
                        }
                        title="Excluir"
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {filtered.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-12 text-center text-sm text-muted-foreground">
                    Nenhum documento. Crie o primeiro usando o seletor acima.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <DocFormDialog
        open={open}
        onOpenChange={setOpen}
        doc={editing}
        setDoc={setEditing}
        onSave={handleSave}
        waitingDay={!editing?.id && awaitingDay(day, editing?.issueDate ?? "")}
        day={day}
      />
      <DocViewer
        doc={viewing}
        onClose={() => setViewing(null)}
      />
    </div>
  );
}

// --- Form dialog -----------------------------------------------------------

function DocFormDialog({
  open,
  onOpenChange,
  doc,
  setDoc,
  onSave,
  waitingDay,
  day,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  doc: Partial<FinancialDocument> | null;
  setDoc: (d: Partial<FinancialDocument> | null) => void;
  onSave: () => void;
  waitingDay: boolean;
  day: BusinessDay;
}) {
  if (!doc) return null;
  const set = <K extends keyof FinancialDocument>(k: K, v: FinancialDocument[K]) =>
    setDoc({ ...doc, [k]: v });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{doc.id ? "Editar" : "Criar"} {DOC_TYPE_LABEL[doc.type as FinancialDocumentType]}</DialogTitle>
          <DialogDescription>
            Este é um rascunho operacional. Valide o modelo jurídico antes de uso real.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Número">
            <Input value={doc.number ?? ""} onChange={(e) => set("number", e.target.value)} />
          </Field>
          <Field label="Data de emissão">
            <Input
              type="date"
              value={doc.issueDate ?? ""}
              onChange={(e) => set("issueDate", e.target.value)}
            />
          </Field>
          {doc.id ? null : <div className="col-span-2"><BusinessDayNotice day={day} /></div>}
          <Field label="Credor">
            <Input value={doc.creditor ?? ""} onChange={(e) => set("creditor", e.target.value)} />
          </Field>
          <Field label="Devedor">
            <Input value={doc.debtor ?? ""} onChange={(e) => set("debtor", e.target.value)} />
          </Field>
          <Field label="CPF/CNPJ do devedor">
            <Input value={doc.debtorDoc ?? ""} onChange={(e) => set("debtorDoc", e.target.value)} />
          </Field>
          <Field label="Endereço do devedor">
            <Input value={doc.debtorAddress ?? ""} onChange={(e) => set("debtorAddress", e.target.value)} />
          </Field>
          <Field label="Valor (R$)">
            <Input
              type="number"
              value={doc.amount ?? 0}
              onChange={(e) => set("amount", Number(e.target.value))}
            />
          </Field>
          <Field label="Vencimento">
            <Input
              type="date"
              value={doc.dueDate ?? ""}
              onChange={(e) => set("dueDate", e.target.value)}
            />
          </Field>
          <Field label="Cidade">
            <Input value={doc.city ?? ""} onChange={(e) => set("city", e.target.value)} />
          </Field>
          <Field label="UF">
            <Input value={doc.uf ?? ""} onChange={(e) => set("uf", e.target.value)} />
          </Field>

          {doc.type === "recibo" && (
            <>
              <Field label="Pagador">
                <Input value={doc.payer ?? ""} onChange={(e) => set("payer", e.target.value)} />
              </Field>
              <Field label="Recebedor">
                <Input value={doc.receiver ?? ""} onChange={(e) => set("receiver", e.target.value)} />
              </Field>
              <Field label="Forma de pagamento">
                <Input value={doc.paymentMethod ?? ""} onChange={(e) => set("paymentMethod", e.target.value)} />
              </Field>
              <Field label="Data do pagamento">
                <Input
                  type="date"
                  value={doc.paymentDate ?? ""}
                  onChange={(e) => set("paymentDate", e.target.value)}
                />
              </Field>
              <Field label="Referente a" full>
                <Input value={doc.reference ?? ""} onChange={(e) => set("reference", e.target.value)} />
              </Field>
            </>
          )}

          {doc.type === "nota-promissoria" && (
            <>
              <Field label="Beneficiário">
                <Input value={doc.payee ?? ""} onChange={(e) => set("payee", e.target.value)} />
              </Field>
              <Field label="Praça de pagamento">
                <Input value={doc.paymentPlace ?? ""} onChange={(e) => set("paymentPlace", e.target.value)} />
              </Field>
              <Field label="Juros por atraso (% a.m.)">
                <Input
                  type="number"
                  value={doc.lateInterest ?? 0}
                  onChange={(e) => set("lateInterest", Number(e.target.value))}
                />
              </Field>
              <Field label="Multa por atraso (%)">
                <Input
                  type="number"
                  value={doc.latePenalty ?? 0}
                  onChange={(e) => set("latePenalty", Number(e.target.value))}
                />
              </Field>
            </>
          )}

          {(doc.type === "confissao-divida" || doc.type === "contrato-parcelamento") && (
            <>
              <Field label="Nº de parcelas">
                <Input
                  type="number"
                  value={doc.installments ?? 0}
                  onChange={(e) => set("installments", Number(e.target.value))}
                />
              </Field>
              <Field label="Valor da parcela">
                <Input
                  type="number"
                  value={doc.installmentValue ?? 0}
                  onChange={(e) => set("installmentValue", Number(e.target.value))}
                />
              </Field>
              <Field label="Juros mensal (%)">
                <Input
                  type="number"
                  value={doc.monthlyInterest ?? 0}
                  onChange={(e) => set("monthlyInterest", Number(e.target.value))}
                />
              </Field>
              <Field label="Garantias">
                <Input value={doc.guarantees ?? ""} onChange={(e) => set("guarantees", e.target.value)} />
              </Field>
              <Field label="Cláusulas" full>
                <Textarea value={doc.clauses ?? ""} onChange={(e) => set("clauses", e.target.value)} />
              </Field>
            </>
          )}

          {doc.type === "termo-quitacao" && (
            <>
              <Field label="Documento original (ID)">
                <Input
                  value={doc.originalDocumentId ?? ""}
                  onChange={(e) => set("originalDocumentId", e.target.value)}
                />
              </Field>
              <Field label="Valor quitado">
                <Input
                  type="number"
                  value={doc.settledAmount ?? 0}
                  onChange={(e) => set("settledAmount", Number(e.target.value))}
                />
              </Field>
              <Field label="Data da quitação">
                <Input
                  type="date"
                  value={doc.settlementDate ?? ""}
                  onChange={(e) => set("settlementDate", e.target.value)}
                />
              </Field>
              <Field label="Forma de pagamento">
                <Input value={doc.paymentMethod ?? ""} onChange={(e) => set("paymentMethod", e.target.value)} />
              </Field>
            </>
          )}

          <Field label="Testemunha 1">
            <Input value={doc.witness1 ?? ""} onChange={(e) => set("witness1", e.target.value)} />
          </Field>
          <Field label="CPF Testemunha 1">
            <Input value={doc.witness1Doc ?? ""} onChange={(e) => set("witness1Doc", e.target.value)} />
          </Field>
          <Field label="Testemunha 2">
            <Input value={doc.witness2 ?? ""} onChange={(e) => set("witness2", e.target.value)} />
          </Field>
          <Field label="CPF Testemunha 2">
            <Input value={doc.witness2Doc ?? ""} onChange={(e) => set("witness2Doc", e.target.value)} />
          </Field>
          <Field label="Observações" full>
            <Textarea value={doc.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />
          </Field>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button onClick={onSave} disabled={waitingDay}>Salvar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** FECHO-W7: o `Field` do DS liga o rótulo à caixa (leitor de tela e clique no rótulo); aqui só o visual desta tela. */
function Field({ label, children, full }: { label: string; children: React.ReactNode; full?: boolean }) {
  return (
    <LabeledField label={label} className={full ? "col-span-2 space-y-1" : "space-y-1"} labelClassName="text-xs text-muted-foreground">
      {children}
    </LabeledField>
  );
}

// --- Viewer ----------------------------------------------------------------

function DocViewer({ doc, onClose }: { doc: FinancialDocument | null; onClose: () => void }) {
  if (!doc) return null;
  const unavailableAction = (label: string) => () =>
    toast.info(`${label} requer provider backend configurado antes do uso em producao.`);

  return (
    <Dialog open={!!doc} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{DOC_TYPE_LABEL[doc.type]} · {doc.number}</DialogTitle>
        </DialogHeader>

        <div className="rounded-md border bg-card p-6 font-serif text-sm leading-relaxed">
          <h2 className="text-center text-lg font-bold uppercase">{DOC_TYPE_LABEL[doc.type]}</h2>
          <p className="mt-4">
            Pelo presente instrumento, <strong>{doc.creditor}</strong>, na qualidade de
            credor, e <strong>{doc.debtor}</strong>
            {doc.debtorDoc ? ` (doc. ${doc.debtorDoc})` : ""}, na qualidade de devedor,
            ajustam o que segue:
          </p>
          <p className="mt-3">
            Valor: <strong>{formatBRL(doc.amount)}</strong> · Emissão: {doc.issueDate}
            {doc.dueDate ? ` · Vencimento: ${doc.dueDate}` : ""}
          </p>

          {doc.type === "recibo" && (
            <p className="mt-3">
              Recebi de {doc.payer} a quantia acima, referente a{" "}
              <em>{doc.reference ?? "—"}</em>, paga via {doc.paymentMethod ?? "—"} em{" "}
              {doc.paymentDate ?? doc.issueDate}, dando plena e total quitação.
            </p>
          )}

          {doc.type === "nota-promissoria" && (
            <p className="mt-3">
              Pagarei por esta única via de NOTA PROMISSÓRIA ao Sr(a). {doc.payee} a
              quantia acima na praça de {doc.paymentPlace ?? doc.city ?? "—"}, com
              juros de mora de {doc.lateInterest ?? 0}% a.m. e multa de{" "}
              {doc.latePenalty ?? 0}% em caso de atraso.
            </p>
          )}

          {(doc.type === "confissao-divida" || doc.type === "contrato-parcelamento") && (
            <p className="mt-3">
              O devedor confessa devida a quantia acima, a ser paga em{" "}
              {doc.installments ?? 1}x de {formatBRL(doc.installmentValue ?? 0)} com
              juros de {doc.monthlyInterest ?? 0}% a.m. Garantias: {doc.guarantees ?? "—"}.
            </p>
          )}

          {doc.type === "termo-quitacao" && (
            <p className="mt-3">
              O credor declara recebida a quantia de{" "}
              {formatBRL(doc.settledAmount ?? doc.amount)} em{" "}
              {doc.settlementDate ?? doc.issueDate}, via {doc.paymentMethod ?? "—"},
              dando plena, geral, rasa e irrevogável quitação.
            </p>
          )}

          {doc.notes && <p className="mt-3 text-muted-foreground">Obs.: {doc.notes}</p>}

          <div className="mt-8 grid grid-cols-2 gap-6">
            <div className="border-t pt-2 text-center text-xs">
              {doc.witness1 || "Testemunha 1"}
              <br />
              {doc.witness1Doc}
            </div>
            <div className="border-t pt-2 text-center text-xs">
              {doc.witness2 || "Testemunha 2"}
              <br />
              {doc.witness2Doc}
            </div>
          </div>

          <p className="mt-6 text-right text-xs text-muted-foreground">
            {doc.city ?? "—"}{doc.uf ? `/${doc.uf}` : ""}, {doc.issueDate}
          </p>
        </div>

        <DialogFooter className="flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => void downloadFinancialDocumentPdf(doc).catch(() => toast.error("Não foi possível gerar o PDF."))}
          >
            <Download className="mr-2 h-4 w-4" />
            Baixar PDF
          </Button>
          <Button variant="outline" onClick={() => window.print()}>
            <Printer className="mr-2 h-4 w-4" />
            Imprimir rascunho
          </Button>
          <Button
            variant="outline"
            disabled
            title="Envio por WhatsApp exige contrato real do canal."
            onClick={unavailableAction("Envio por WhatsApp")}
          >
            <Send className="mr-2 h-4 w-4" />
            WhatsApp
          </Button>
          <Button
            variant="outline"
            disabled
            title="Envio por e-mail exige provider transacional auditável."
            onClick={unavailableAction("Envio por e-mail")}
          >
            <Mail className="mr-2 h-4 w-4" />
            E-mail
          </Button>
          <Button variant="secondary" onClick={onClose}>Fechar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
