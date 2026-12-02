import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  Receipt,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Field } from "@/components/ds/Field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePageTitle } from "@/hooks/usePageTitle";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { useTenant } from "@/hooks/useTenant";
import { ApiError } from "@/lib/http/ApiError";
import { CompanySettingsApiClient } from "@/services/company-settings.service";
import { buildFocusSalePayload, fiscalService } from "@/services/fiscal.service";
import {
  useCancelFiscalDocument,
  useFiscalDocuments,
  useFiscalReadiness,
  useIssueFiscalDocument,
  useRefreshFiscalDocument,
} from "@/services/hooks/useFiscal";
import { usePartyClients } from "@/features/parties/lookups";
import { usePosSales } from "@/services/hooks/usePos";
import { useCatalogProducts } from "@/features/catalog/lookups";
import type { Sale } from "@/stores/posStore";
import type { FiscalDocType, FiscalDocument } from "@/types/fiscal";
import { NfseIssueCard } from "@/components/fiscal/NfseIssueCard";
import { TransportIssueCard } from "@/components/fiscal/TransportIssueCard";

const EMPTY_DOCUMENTS: FiscalDocument[] = [];

function statusLabel(status: string) {
  const normalized = status.toLowerCase();
  if (/autoriz|accepted/.test(normalized)) return "Autorizada";
  if (/cancel/.test(normalized)) return "Cancelada";
  if (/erro|error|rejeit|deneg/.test(normalized)) return "Falhou/rejeitada";
  if (/process|pend|submitting/.test(normalized)) return "Processando";
  return status || "Sem status";
}

function isAuthorized(status: string) {
  return /autoriz|accepted/i.test(status);
}

function isCancelled(status: string) {
  return /cancel/i.test(status);
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function FiscalSalesMobileList({ sales, customerName, docType, disabled, pending, onIssue }: {
  sales: Sale[];
  customerName: (sale: Sale) => string;
  docType: Extract<FiscalDocType, "nfe" | "nfce">;
  disabled: boolean;
  pending: boolean;
  onIssue: (sale: Sale) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="fiscal-sales-mobile-list">
      {sales.slice(0, 30).map((sale) => (
        <article key={sale.id} className="rounded-lg border bg-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div><p className="font-medium">{customerName(sale)}</p><p className="font-mono text-xs text-muted-foreground">Venda {sale.id.slice(0, 10)}</p></div>
            <p className="font-semibold">R$ {sale.total.toFixed(2)}</p>
          </div>
          <Button className="mt-4 w-full" size="sm" disabled={disabled || pending} onClick={() => onIssue(sale)}>
            {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Receipt className="mr-2 h-4 w-4" />}Emitir {docType.toUpperCase()}
          </Button>
        </article>
      ))}
    </div>
  );
}

export function FiscalDocumentsMobileList({ documents, onRefresh, onCancel, highlightedId = null }: {
  documents: FiscalDocument[];
  /** Nota achada na busca (F1-G3): destacada também no celular. */
  highlightedId?: string | null;
  onRefresh: (document: FiscalDocument) => void;
  onCancel: (document: FiscalDocument) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="fiscal-documents-mobile-list">
      {documents.map((document) => {
        const view = fiscalService.presentation(document);
        const reference = view.series && view.number ? `${view.series}/${view.number}` : document.reference;
        return (
          <article
            key={document.id}
            data-fiscal-document-id={document.id}
            aria-current={highlightedId === document.id ? "true" : undefined}
            className={highlightedId === document.id ? "rounded-lg border border-primary bg-primary/10 p-4" : "rounded-lg border bg-card p-4"}
          >
            <div className="flex items-start justify-between gap-3">
              <div><p className="font-mono text-sm font-medium">{reference}</p><p className="text-xs text-muted-foreground">{document.type.toUpperCase()} · Focus NFe</p></div>
              <Badge variant={/erro|error|rejeit|deneg/i.test(document.status) ? "destructive" : "outline"}>{statusLabel(document.status)}</Badge>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">Atualizado em {new Date(document.updatedAt).toLocaleString("pt-BR")}</p>
            <div className="mt-4 grid grid-cols-2 gap-2">
              {view.xmlUrl && <Button asChild size="sm" variant="outline"><a href={view.xmlUrl} target="_blank" rel="noopener noreferrer"><Download className="mr-1 h-4 w-4" />Baixar XML</a></Button>}
              {view.danfeUrl && <Button asChild size="sm" variant="outline"><a href={view.danfeUrl} target="_blank" rel="noopener noreferrer"><ExternalLink className="mr-1 h-4 w-4" />Abrir DANFE</a></Button>}
              <Button size="sm" variant="outline" onClick={() => onRefresh(document)}><RefreshCw className="mr-1 h-4 w-4" />Atualizar</Button>
              {isAuthorized(document.status) && <Button size="sm" variant="outline" onClick={() => onCancel(document)}><Ban className="mr-1 h-4 w-4 text-destructive" />Cancelar</Button>}
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function FiscalPage() {
  usePageTitle("Fiscal");
  const { tenant } = useTenant();
  const readinessQuery = useFiscalReadiness();
  const documentsQuery = useFiscalDocuments();
  const { can } = useAccess();
  const canIssue = can("fiscal", "create");
  // F1-FIX9: listas auxiliares só para quem as vê (um 403 abria o aviso global "Acesso restrito").
  const { data: salesData = [] } = usePosSales({ enabled: can("pos") });
  // F2-I4: cliente e produto da nota vêm de pessoas e do catálogo novos.
  const { data: clients = [] } = usePartyClients("customer", { enabled: can("customers") });
  const { data: products = [] } = useCatalogProducts({ enabled: can("products") });
  const companyQuery = useQuery({
    queryKey: ["company-settings", tenant.company.id],
    queryFn: () => CompanySettingsApiClient.get(tenant.company.id),
    retry: false,
  });
  const issueDocument = useIssueFiscalDocument();
  const refreshDocument = useRefreshFiscalDocument();
  const cancelDocument = useCancelFiscalDocument();
  const sales = salesData as Sale[];
  const docs = documentsQuery.data ?? EMPTY_DOCUMENTS;
  const [tab, setTab] = useState("emitir");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  // F1-G3: a paleta leva à nota achada (`?registro=`): abre a aba de documentos e destaca a linha.
  // Emitir nota pelo menu "Novo" só chega na F4 (`availableFrom`).
  useRecordFromUrl({
    records: docs,
    ready: !documentsQuery.isLoading,
    onOpen: (document) => { setTab("documentos"); setHighlightedId(document.id); },
  });
  useEffect(() => {
    if (!highlightedId) return;
    // Uma cópia na tabela (tela larga) e outra na lista (celular): rola até a que está visível.
    const targets = document.querySelectorAll<HTMLElement>(`[data-fiscal-document-id="${CSS.escape(highlightedId)}"]`);
    [...targets].find((element) => element.getClientRects().length > 0)?.scrollIntoView?.({ block: "center" });
  }, [highlightedId, tab]);
  const [docType, setDocType] = useState<Extract<FiscalDocType, "nfe" | "nfce">>("nfce");
  const [cancelTarget, setCancelTarget] = useState<FiscalDocument | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [validation, setValidation] = useState<string[]>([]);
  const [certificateFile, setCertificateFile] = useState<File | null>(null);
  const [certificatePassword, setCertificatePassword] = useState("");
  const [uploadingCertificate, setUploadingCertificate] = useState(false);

  const salesWithoutDoc = useMemo(
    () => sales.filter((sale) => !docs.some((doc) => doc.reference === sale.id)),
    [docs, sales],
  );
  const backendUnavailable = readinessQuery.isError || documentsQuery.isError;
  const documentsForbidden = documentsQuery.isError
    && documentsQuery.error instanceof ApiError
    && (documentsQuery.error.httpStatus === 403 || documentsQuery.error.code === "forbidden");
  const ready = readinessQuery.data?.ready === true;
  const selectedProvider = "focus_nfe";
  const providerName = "Focus NFe";

  const uploadCertificate = async () => {
    if (!certificateFile || !certificatePassword) {
      toast.error("Selecione o certificado A1 e informe a senha.");
      return;
    }
    if (!/\.(?:pfx|p12)$/iu.test(certificateFile.name) || certificateFile.size < 750 || certificateFile.size > 5_242_880) {
      toast.error("Use um certificado A1 .pfx ou .p12 de até 5 MB.");
      return;
    }
    setUploadingCertificate(true);
    try {
      await fiscalService.uploadCertificate({
        filename: certificateFile.name,
        certificateBase64: await fileToBase64(certificateFile),
        password: certificatePassword,
      });
      setCertificateFile(null);
      setCertificatePassword("");
      toast.success(`Certificado validado e vinculado na ${providerName}.`);
    } catch (error) {
      toast.error(errorMessage(error, `${providerName} não aceitou o certificado. Confira o arquivo, a senha e o CNPJ.`));
    } finally {
      setUploadingCertificate(false);
    }
  };

  const issue = async (sale: Sale) => {
    const company = companyQuery.data;
    if (!company) {
      toast.error("O cadastro da empresa ainda não está disponível.");
      return;
    }
    const customer = clients.find((item) => item.id === sale.clientId);
    const result = buildFocusSalePayload({
      sale,
      products,
      company,
      customer,
      type: docType,
    });
    if (!result.ok) {
      const messages = result.issues.map((item) => item.message);
      setValidation(messages);
      toast.error("Corrija os dados fiscais indicados antes de emitir.");
      return;
    }
    setValidation([]);
    try {
      const document = await issueDocument.mutateAsync({
        type: docType,
        reference: sale.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 64),
        payload: result.payload,
      });
      toast.success(`${providerName} respondeu: ${statusLabel(document.status)}.`);
    } catch (error) {
      toast.error(errorMessage(error, `${providerName} não aceitou a emissão.`));
    }
  };

  const refresh = async (document: FiscalDocument) => {
    try {
      const updated = await refreshDocument.mutateAsync(document.id);
      toast.success(`Status confirmado: ${statusLabel(updated.status)}.`);
    } catch (error) {
      toast.error(errorMessage(error, `Não foi possível consultar ${providerName}.`));
    }
  };

  const cancel = async () => {
    if (!cancelTarget) return;
    const justification = cancelReason.trim();
    if (justification.length < 15) {
      toast.error("A justificativa deve ter ao menos 15 caracteres.");
      return;
    }
    try {
      const updated = await cancelDocument.mutateAsync({
        id: cancelTarget.id,
        input: { justification },
      });
      toast.success(`${providerName} respondeu: ${statusLabel(updated.status)}.`);
      setCancelTarget(null);
      setCancelReason("");
    } catch (error) {
      toast.error(errorMessage(error, `${providerName} não aceitou o cancelamento.`));
    }
  };

  const stats = {
    authorized: docs.filter((doc) => isAuthorized(doc.status)).length,
    cancelled: docs.filter((doc) => isCancelled(doc.status)).length,
    failed: docs.filter((doc) => /erro|error|rejeit|deneg/i.test(doc.status)).length,
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Notas fiscais"
        description="Emita, consulte e cancele documentos com confirmação real do provedor."
      />

      {/* F1-FIX9: o certificado A1 não depende da lista de notas. Se a carga das notas falhar, a
          pessoa ainda vincula o certificado; só some quando o perfil não vê o fiscal (403). */}
      {!documentsForbidden ? (
        <Card className="rounded-2xl">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base"><ShieldCheck className="h-4 w-4" />Certificado digital A1</CardTitle>
            <CardDescription>
              Vincule o certificado da empresa diretamente à {providerName}. O DZ23 transmite por conexão segura e não guarda o arquivo nem a senha.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(220px,0.55fr)_auto] lg:items-end">
            <div className="space-y-1.5">
              <Label htmlFor="fiscal-certificate">Arquivo A1 (.pfx ou .p12, até 5 MB)</Label>
              <Input
                id="fiscal-certificate"
                type="file"
                accept=".pfx,.p12,application/x-pkcs12"
                disabled={!ready || uploadingCertificate}
                onChange={(event) => setCertificateFile(event.target.files?.[0] ?? null)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="fiscal-certificate-password">Senha do certificado</Label>
              <Input
                id="fiscal-certificate-password"
                type="password"
                autoComplete="new-password"
                maxLength={256}
                value={certificatePassword}
                disabled={!ready || uploadingCertificate}
                onChange={(event) => setCertificatePassword(event.target.value)}
              />
            </div>
            <Button
              type="button"
              disabled={!ready || !certificateFile || !certificatePassword || uploadingCertificate}
              onClick={() => void uploadCertificate()}
            >
              {uploadingCertificate ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
              Validar e vincular
            </Button>
            {!companyQuery.data?.cnpj ? (
              <Alert className="lg:col-span-3">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>Cadastre o CNPJ primeiro</AlertTitle>
                <AlertDescription>O CNPJ do certificado precisa ser o mesmo da empresa configurada no DZ23.</AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {/* F1-B7: as notas da empresa decidem o estado da tela; sem nenhuma ainda, a tela continua
          para conectar o emissor e emitir a primeira. */}
      <ScreenBody
        query={documentsQuery}
        loadingTitle="Carregando as notas fiscais…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        keepContentWhenEmpty
        empty={{
          title: "Nenhuma nota fiscal emitida ainda",
          description: "Conecte o emissor e vincule o certificado digital para emitir a primeira nota das suas vendas.",
          action: canIssue ? { label: "Ver vendas para emitir", onClick: () => setTab("emitir") } : undefined,
        }}
      >

      {backendUnavailable ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>API fiscal indisponível</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Nenhum documento, chave, XML ou cancelamento será simulado no navegador.
            <Button size="sm" variant="outline" onClick={() => void Promise.all([readinessQuery.refetch(), documentsQuery.refetch()])}>
              Tentar novamente
            </Button>
          </AlertDescription>
        </Alert>
      ) : readinessQuery.isLoading ? (
        <Alert><Loader2 className="h-4 w-4 animate-spin" /><AlertTitle>Verificando {providerName}</AlertTitle><AlertDescription>Consultando a conexão desta empresa.</AlertDescription></Alert>
      ) : ready ? (
        <Alert className="border-emerald-500/40 bg-emerald-500/5">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <AlertTitle>{providerName} conectada</AlertTitle>
          <AlertDescription>
            Ambiente: {readinessQuery.data?.environment === "production" ? "produção" : "homologação"}.
          </AlertDescription>
        </Alert>
      ) : (
        <Alert className="border-amber-500/40 bg-amber-500/5">
          <Settings2 className="h-4 w-4 text-amber-600" />
          <AlertTitle>Conecte {providerName}</AlertTitle>
          <AlertDescription>
            Cadastre e valide a credencial da sua empresa. A emissão fica bloqueada até a API confirmar a conexão.
            <Button asChild className="ml-2" size="sm" variant="outline">
              <Link to={`/dashboard/configuracoes/integracoes/${selectedProvider}`}>Conectar {providerName}</Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {validation.length > 0 && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Dados fiscais incompletos</AlertTitle>
          <AlertDescription>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {validation.map((message) => <li key={message}>{message}</li>)}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="emitir">Emitir ({salesWithoutDoc.length})</TabsTrigger>
          <TabsTrigger value="documentos">Documentos ({docs.length})</TabsTrigger>
          <TabsTrigger value="relatorio">Resumo</TabsTrigger>
        </TabsList>

        <TabsContent value="emitir" className="mt-4">
          <div className="space-y-4"><Card className="rounded-2xl">
            <CardHeader>
              <CardTitle className="text-base">Vendas sem documento fiscal</CardTitle>
              <CardDescription>
                O DZ23 valida CNPJ, destinatário, NCM, CFOP e CST/CSOSN antes de enviar.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <Field label="Tipo de documento" className="max-w-xs">
                <Select value={docType} onValueChange={(value) => setDocType(value as typeof docType)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="nfce">NFC-e</SelectItem><SelectItem value="nfe">NF-e</SelectItem></SelectContent>
                </Select>
              </Field>
              {salesWithoutDoc.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhuma venda elegível pendente.</p>
              ) : (
                <><div className="hidden md:block" data-testid="fiscal-sales-desktop-table"><Table>
                  <TableHeader><TableRow><TableHead>Venda</TableHead><TableHead>Cliente</TableHead><TableHead>Total</TableHead><TableHead className="text-right">Ação</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {salesWithoutDoc.slice(0, 30).map((sale) => (
                      <TableRow key={sale.id}>
                        <TableCell className="font-mono text-xs">{sale.id.slice(0, 10)}</TableCell>
                        <TableCell>{clients.find((item) => item.id === sale.clientId)?.name ?? "Consumidor"}</TableCell>
                        <TableCell>R$ {sale.total.toFixed(2)}</TableCell>
                        <TableCell className="text-right">
                          <Button size="sm" disabled={!ready || companyQuery.isLoading || issueDocument.isPending} onClick={() => void issue(sale)}>
                            {issueDocument.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Receipt className="mr-2 h-4 w-4" />}
                            Emitir {docType.toUpperCase()}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table></div><FiscalSalesMobileList sales={salesWithoutDoc} customerName={(sale) => clients.find((item) => item.id === sale.clientId)?.name ?? "Consumidor"} docType={docType} disabled={!ready || companyQuery.isLoading} pending={issueDocument.isPending} onIssue={(sale) => void issue(sale)} /></>
              )}
            </CardContent>
          </Card>
          <NfseIssueCard ready={ready} providerName={providerName} company={companyQuery.data} clients={clients} />
          <TransportIssueCard ready={ready} company={companyQuery.data} companyName={tenant.company.name} />
          </div>
        </TabsContent>

        <TabsContent value="documentos" className="mt-4">
          <Card className="rounded-2xl">
            <CardHeader>
              <CardTitle className="text-base">Documentos fiscais</CardTitle>
              <CardDescription>Somente dados persistidos e devolvidos pelo backend aparecem aqui.</CardDescription>
            </CardHeader>
            <CardContent>
              {documentsQuery.isLoading ? <p className="text-sm text-muted-foreground">Carregando…</p> : docs.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhum documento fiscal registrado.</p>
              ) : (
                <><div className="hidden md:block" data-testid="fiscal-documents-desktop-table"><Table>
                  <TableHeader><TableRow><TableHead>Referência</TableHead><TableHead>Tipo</TableHead><TableHead>Provedor</TableHead><TableHead>Status</TableHead><TableHead>Atualizado</TableHead><TableHead className="text-right">Ações</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {docs.map((document) => {
                      const view = fiscalService.presentation(document);
                      return (
                        <TableRow
                          key={document.id}
                          data-fiscal-document-id={document.id}
                          aria-current={highlightedId === document.id ? "true" : undefined}
                          className={highlightedId === document.id ? "bg-primary/10" : undefined}
                        >
                          <TableCell>
                            <p className="font-mono text-xs">{view.series && view.number ? `${view.series}/${view.number}` : document.reference}</p>
                            {view.accessKey && <p className="max-w-52 truncate text-xs text-muted-foreground" title={view.accessKey}>{view.accessKey}</p>}
                          </TableCell>
                          <TableCell className="uppercase">{document.type}</TableCell>
                          <TableCell>Focus NFe</TableCell>
                          <TableCell><Badge variant={/erro|error|rejeit|deneg/i.test(document.status) ? "destructive" : "outline"}>{statusLabel(document.status)}</Badge></TableCell>
                          <TableCell className="text-xs">{new Date(document.updatedAt).toLocaleString()}</TableCell>
                          <TableCell className="space-x-1 text-right">
                            {view.xmlUrl && <Button asChild size="icon" variant="ghost" title="XML oficial"><a aria-label="Baixar XML oficial" href={view.xmlUrl} target="_blank" rel="noopener noreferrer"><Download className="h-4 w-4" /></a></Button>}
                            {view.danfeUrl && <Button asChild size="icon" variant="ghost" title="DANFE oficial"><a aria-label="Abrir DANFE oficial" href={view.danfeUrl} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4" /></a></Button>}
                            <Button size="icon" variant="ghost" title="Consultar no provedor fiscal" aria-label="Consultar no provedor fiscal" onClick={() => void refresh(document)}><RefreshCw className="h-4 w-4" /></Button>
                            {isAuthorized(document.status) && <Button size="icon" variant="ghost" title="Solicitar cancelamento" aria-label="Solicitar cancelamento da nota" onClick={() => setCancelTarget(document)}><Ban className="h-4 w-4 text-destructive" /></Button>}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table></div><FiscalDocumentsMobileList documents={docs} onRefresh={(document) => void refresh(document)} onCancel={setCancelTarget} highlightedId={highlightedId} /></>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="relatorio" className="mt-4">
          <div className="grid gap-3 md:grid-cols-3">
            <StatCard label="Autorizadas" value={String(stats.authorized)} />
            <StatCard label="Canceladas" value={String(stats.cancelled)} />
            <StatCard label="Falhas/rejeições" value={String(stats.failed)} />
          </div>
        </TabsContent>
      </Tabs>
      </ScreenBody>

      <Dialog open={!!cancelTarget} onOpenChange={(open) => !open && setCancelTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancelar documento</DialogTitle>
            <DialogDescription>A tela só exibirá cancelado depois que o provedor fiscal confirmar esse estado.</DialogDescription>
          </DialogHeader>
          <Field label="Justificativa (15 a 255 caracteres)"><Input maxLength={255} value={cancelReason} onChange={(event) => setCancelReason(event.target.value)} /></Field>
          <DialogFooter><Button variant="ghost" onClick={() => setCancelTarget(null)}>Voltar</Button><Button variant="destructive" disabled={cancelDocument.isPending} onClick={() => void cancel()}>Enviar para {providerName}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StatCard({ label, value }: { label: string; value: string }) {
  return <Card className="rounded-2xl"><CardContent className="p-4"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-xl font-semibold">{value}</p></CardContent></Card>;
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 32_768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}
