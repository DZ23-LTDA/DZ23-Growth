import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import {
  Bot, CheckCircle2, ChevronDown, Inbox, MessageCircle, Pencil, Plus, QrCode, RefreshCw, Send,
  Trash2, Users, Zap,
} from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { normalizeEvolutionPairingCode } from "@/lib/evolution-pairing-code";
import { runtime } from "@/config/runtime";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { useWhatsAppChannelPreferenceStore } from "@/stores/whatsappChannelPreferenceStore";
import { sendTestMessage, type SendWhatsAppProvider } from "@/services/whatsapp";
import {
  WhatsAppRuntimeApiClient,
  type WhatsAppChannelPreferenceResult,
  type ProviderRuntimeStatus,
  type WhatsAppRuntimeStatus,
} from "@/services/whatsapp-runtime-api-client";
import { ApiError } from "@/lib/api";
import type { WhatsappMode } from "@/types/sofia";
import { usePageTitle } from "@/hooks/usePageTitle";

const modeOptions: { id: WhatsappMode; title: string; desc: string }[] = [
  { id: "sofia", title: "Sofia responde primeiro", desc: "IA atende e transfere para humano quando necessário." },
  { id: "human", title: "Humano responde primeiro", desc: "Mensagens vão direto para a fila de atendimento." },
  { id: "hybrid", title: "Modo híbrido", desc: "Sofia qualifica e divide com a equipe conforme regras." },
];

type ModalKind = null | "qr" | "newNumber" | "queue" | "quickReplies" | "test";

type ChannelOption = {
  provider: SendWhatsAppProvider;
  label: string;
  description: string;
  available: boolean;
  channelKey?: string;
  unavailableReason?: string;
};

export function WhatsappPage() {
  const companyZone = useCompanyZone();
  usePageTitle("WhatsApp");

  const { status, number, lastSync, mode, queue, quickReplies, setMode, disconnect, sync, addAgent, removeAgent, addQuickReply, removeQuickReply } = useWhatsappStore();
  const [modal, setModal] = useState<ModalKind>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<WhatsAppRuntimeStatus | null>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [evoQrCode, setEvoQrCode] = useState<string | null>(null);
  const [evoPairingCode, setEvoPairingCode] = useState<string | null>(null);
  const [evoConnecting, setEvoConnecting] = useState(false);
  const [evoError, setEvoError] = useState<string | null>(null);
  /** Cada pedido de QR Code recomeça a consulta da conexão. */
  const [evoAttempt, setEvoAttempt] = useState(0);
  const [preferenceSaving, setPreferenceSaving] = useState(false);
  const [serverChannelOptions, setServerChannelOptions] = useState<WhatsAppChannelPreferenceResult["options"]>([]);
  const [sofiaActivating, setSofiaActivating] = useState(false);
  const [metaDeleteOpen, setMetaDeleteOpen] = useState(false);
  const [metaDeleting, setMetaDeleting] = useState(false);
  const [evolutionReplaceOpen, setEvolutionReplaceOpen] = useState(false);
  const [evolutionReplacing, setEvolutionReplacing] = useState(false);
  const { provider: preferredProvider, setPreferredChannel } = useWhatsAppChannelPreferenceStore();
  const [activeProvider, setActiveProvider] = useState<SendWhatsAppProvider>(() => preferredProvider ?? "meta_whatsapp");
  const backendMode = runtime.USE_REST_API;
  const channelOptions = useMemo(
    () => (backendMode ? buildChannelOptions(runtimeStatus, serverChannelOptions) : []),
    [backendMode, runtimeStatus, serverChannelOptions],
  );
  const selectedChannel = channelOptions.find((option) => option.provider === activeProvider);
  const activeBackendChannel = selectedChannel?.available
    ? selectedChannel
    : channelOptions.find((option) => option.available);
  const backendHasAvailableChannel = Boolean(activeBackendChannel);
  const effectiveStatus = backendMode
    ? backendHasAvailableChannel
      ? "connected"
      : "disconnected"
    : status;
  const unavailableChannelLabel = serverChannelOptions.some((option) => option.reasonCode === "EVOLUTION_NOT_CONNECTED")
    ? "WhatsApp não conectado"
    : serverChannelOptions.length > 0
      ? "Canal WhatsApp indisponível"
      : "Sem canal configurado";
  const activeChannelLabel = backendMode
    ? activeBackendChannel?.label ?? unavailableChannelLabel
    : (number ?? "Sem número");
  const routeStatusLabel = backendMode
    ? runtimeStatus?.sofia.inboundCanReply
      ? "Respostas automáticas ativas"
      : runtimeStatus
        ? "Respostas automáticas pendentes"
        : "Consultando a Sofia"
    : "Fila local";

  const refreshRuntimeStatus = useCallback(async (options?: { silent?: boolean }) => {
    setRuntimeLoading(true);
    setRuntimeError(null);

    try {
      const currentStatus = await WhatsAppRuntimeApiClient.getStatus();
      setRuntimeStatus(currentStatus);
      const preference = await WhatsAppRuntimeApiClient.getChannelPreference().catch(() => null);
      setServerChannelOptions(preference?.options ?? []);
      if (preference?.provider) {
        setActiveProvider(preference.provider);
        setPreferredChannel({
          provider: preference.provider,
          connectionId: channelOptionToConnectionId(preference.provider),
        });
      }
      if (!options?.silent) toast.success("Status do WhatsApp atualizado");
    } catch {
      setRuntimeStatus(null);
      setRuntimeError("Não foi possível consultar a situação atual do WhatsApp.");
      if (!options?.silent) toast.error("Não foi possível consultar o WhatsApp");
    } finally {
      setRuntimeLoading(false);
    }
  }, [setPreferredChannel]);

  useEffect(() => {
    if (!backendMode) return;
    void refreshRuntimeStatus({ silent: true });
  }, [backendMode, refreshRuntimeStatus]);

  useEffect(() => {
    if (!backendMode || !preferredProvider || preferredProvider === activeProvider) return;
    setActiveProvider(preferredProvider);
  }, [activeProvider, backendMode, preferredProvider]);

  useEffect(() => {
    if (!backendMode || channelOptions.length === 0) return;
    if (selectedChannel?.available) return;

    const firstAvailable = channelOptions.find((option) => option.available);
    if (firstAvailable) {
      setActiveProvider(firstAvailable.provider);
      setPreferredChannel({
        provider: firstAvailable.provider,
        connectionId: channelOptionToConnectionId(firstAvailable.provider),
      });
    }
  }, [backendMode, channelOptions, selectedChannel, setPreferredChannel]);

  useEffect(() => {
    if (!backendMode || modal !== "qr") return;

    let current = true;
    const poll = setInterval(async () => {
      try {
        const state = await WhatsAppRuntimeApiClient.getEvolutionConnectionState();
        if (!current) return;
        if (state.connected) {
          toast.success("WhatsApp conectado pelo QR Code");
          setModal(null);
          setEvoQrCode(null);
          setEvoPairingCode(null);
          void refreshRuntimeStatus({ silent: true });
        }
      } catch (error) {
        if (!current) return;
        // PONTOS-W2: o número lido já está em outra conexão. Esperar não resolve: diz o que fazer e para, até a pessoa pedir outro QR Code.
        const apiError = ApiError.from(error);
        if (apiError.details?.serverCode === "WHATSAPP_NUMBER_IN_USE") {
          clearInterval(poll);
          setEvoError(apiError.message);
        }
        // O resto fica em silêncio: a consulta continua, e "Recarregar QR" mostra o erro.
      }
    }, 4000);

    return () => {
      current = false;
      clearInterval(poll);
    };
  }, [backendMode, evoAttempt, modal, refreshRuntimeStatus]);

  async function startEvolutionConnect() {
    setModal("qr");
    setEvoAttempt((attempt) => attempt + 1);
    setEvoConnecting(true);
    setEvoError(null);

    try {
      const result = await WhatsAppRuntimeApiClient.connectEvolution();
      setEvoQrCode(result.qrCode ?? null);
      setEvoPairingCode(normalizeEvolutionPairingCode(result.pairingCode));

      if (result.state === "open") {
        toast.success("WhatsApp já está conectado pelo QR Code");
        setModal(null);
        void refreshRuntimeStatus({ silent: true });
      }
    } catch (error) {
      const apiError = ApiError.from(error);
      setEvoError(apiError.message || "Não foi possível gerar o QR Code.");
    } finally {
      setEvoConnecting(false);
    }
  }

  async function disconnectEvolutionInstance() {
    try {
      await WhatsAppRuntimeApiClient.disconnectEvolution();
      toast("WhatsApp desconectado");
      void refreshRuntimeStatus();
    } catch (error) {
      const apiError = ApiError.from(error);
      toast.error(apiError.message || "Não foi possível desconectar o WhatsApp.");
    }
  }

  async function replaceEvolutionInstance() {
    setEvolutionReplacing(true);
    try {
      await WhatsAppRuntimeApiClient.deleteEvolutionInstance();
      setEvolutionReplaceOpen(false);
      setEvoQrCode(null);
      setEvoPairingCode(null);
      toast.success("Conexão anterior removida. Leia o novo QR Code para trocar o WhatsApp.");
      await startEvolutionConnect();
    } catch (error) {
      const apiError = ApiError.from(error);
      toast.error(apiError.message || "Não foi possível trocar o WhatsApp.");
    } finally {
      setEvolutionReplacing(false);
    }
  }

  async function selectOutboundChannel(nextProvider: SendWhatsAppProvider) {
    const option = channelOptions.find((item) => item.provider === nextProvider);
    if (!option?.available) {
      toast.error(option?.unavailableReason ?? "Este WhatsApp ainda não está conectado.");
      return;
    }

    setPreferenceSaving(true);
    try {
      const result = await WhatsAppRuntimeApiClient.setChannelPreference(nextProvider);
      if (result.provider !== nextProvider) throw new Error("CHANNEL_PREFERENCE_NOT_CONFIRMED");
      setServerChannelOptions(result.options);
      setActiveProvider(nextProvider);
      setPreferredChannel({
        provider: nextProvider,
        connectionId: channelOptionToConnectionId(nextProvider),
      });
      toast.success(`Número de envio alterado para ${option.label}`);
    } catch (error) {
      const apiError = ApiError.from(error);
      const currentPreference = apiError.httpStatus === 409
        ? await WhatsAppRuntimeApiClient.getChannelPreference().catch(() => null)
        : null;
      if (currentPreference) setServerChannelOptions(currentPreference.options);
      const blockedOption = currentPreference?.options.find((item) => item.provider === nextProvider);
      toast.error(apiError.httpStatus === 409
        ? channelReasonMessage(blockedOption?.reasonCode)
        : "Não foi possível salvar o número de envio. Atualize a página e tente novamente.");
    } finally {
      setPreferenceSaving(false);
    }
  }

  async function activateSofiaForActiveChannel() {
    setSofiaActivating(true);
    try {
      if (activeProvider === "meta_whatsapp") {
        await WhatsAppRuntimeApiClient.activateMetaSofia();
      } else {
        await WhatsAppRuntimeApiClient.activateEvolutionSofia();
      }
      toast.success("Sofia ativada neste WhatsApp");
      await refreshRuntimeStatus({ silent: true });
    } catch (error) {
      const apiError = ApiError.from(error);
      toast.error(apiError.httpStatus === 403
        ? "Somente um administrador da empresa pode ativar a Sofia."
        : "Não foi possível ativar a Sofia. Confira o plano e a conexão do WhatsApp.");
    } finally {
      setSofiaActivating(false);
    }
  }

  async function deleteMetaConnection() {
    setMetaDeleting(true);
    try {
      await WhatsAppRuntimeApiClient.deleteMetaConnection();
      setMetaDeleteOpen(false);
      toast.success("Conexão do WhatsApp oficial removida desta empresa.");
      await refreshRuntimeStatus({ silent: true });
    } catch (error) {
      const apiError = ApiError.from(error);
      toast.error(apiError.httpStatus === 403
        ? "Somente um proprietário ou administrador pode excluir esta conexão."
        : apiError.message || "Não foi possível excluir a conexão do WhatsApp oficial.");
    } finally {
      setMetaDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">WhatsApp</h1>
          <p className="text-sm text-muted-foreground">Conecte e gerencie números de atendimento.</p>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" className="gap-2">
              {backendMode ? activeChannelLabel : number ?? "Sem número"} <ChevronDown className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {!backendMode && <DropdownMenuItem onClick={() => setModal("newNumber")}><Plus className="mr-2 h-4 w-4" /> Novo número</DropdownMenuItem>}
            {!backendMode && <DropdownMenuItem onClick={() => setModal("queue")}><Users className="mr-2 h-4 w-4" /> Fila de atribuição</DropdownMenuItem>}
            {!backendMode && <DropdownMenuItem onClick={() => setModal("quickReplies")}><Zap className="mr-2 h-4 w-4" /> Respostas rápidas</DropdownMenuItem>}
            <DropdownMenuItem onClick={() => setModal("test")} disabled={effectiveStatus !== "connected"}>
              <Send className="mr-2 h-4 w-4" /> Enviar teste
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-destructive"
              onClick={() => { disconnect(); toast("Número removido"); }}
              disabled={backendMode || effectiveStatus !== "connected"}>
              <Trash2 className="mr-2 h-4 w-4" /> Remover
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {backendMode && (
        <BackendRuntimePanel
          status={runtimeStatus}
          loading={runtimeLoading}
          error={runtimeError}
          onRefresh={() => void refreshRuntimeStatus()}
          onConnectEvolution={() => void startEvolutionConnect()}
          activeProvider={activeProvider}
          preferenceSaving={preferenceSaving}
          onSelectProvider={(provider) => void selectOutboundChannel(provider)}
          onDeleteMeta={() => setMetaDeleteOpen(true)}
          onReplaceEvolution={() => setEvolutionReplaceOpen(true)}
        />
      )}

      <Dialog open={evolutionReplaceOpen} onOpenChange={(open) => { if (!evolutionReplacing) setEvolutionReplaceOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Trocar o WhatsApp conectado por QR Code?</DialogTitle>
            <DialogDescription>
              O WhatsApp conectado hoje será desligado e deixará de receber mensagens. Em seguida, o DZ23 abrirá um novo QR Code para você conectar outro WhatsApp.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={evolutionReplacing} onClick={() => setEvolutionReplaceOpen(false)}>Cancelar</Button>
            <Button type="button" variant="destructive" disabled={evolutionReplacing} onClick={() => void replaceEvolutionInstance()}>
              {evolutionReplacing ? "Criando nova conexão…" : "Remover e gerar novo QR Code"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={metaDeleteOpen} onOpenChange={(open) => { if (!metaDeleting) setMetaDeleteOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Excluir conexão do WhatsApp oficial?</DialogTitle>
            <DialogDescription>
              A ligação desta empresa com a Meta será removida e a Sofia deixará de responder neste número. O número não será excluído da conta Meta.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={metaDeleting} onClick={() => setMetaDeleteOpen(false)}>Cancelar</Button>
            <Button type="button" variant="destructive" disabled={metaDeleting} onClick={() => void deleteMetaConnection()}>
              {metaDeleting ? "Excluindo…" : "Excluir conexão"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {effectiveStatus === "connected" && (
        <div className="grid gap-3 md:grid-cols-3">
          <StatusCard label="Status" value="Conectado" tone="success" icon={<CheckCircle2 className="h-4 w-4" />} />
          <StatusCard
            label={backendMode ? "Canal ativo" : "Última sincronização"}
            value={backendMode ? activeChannelLabel : lastSync ? formatInstant(lastSync, companyZone, "completo") : "—"}
          />
          <StatusCard
            label={backendMode ? "Sofia" : "Fila atribuída"}
            value={backendMode
              ? routeStatusLabel
              : `Comercial · ${queue.length} agentes`}
            icon={<Inbox className="h-4 w-4 text-muted-foreground" />}
          />
        </div>
      )}

      <div className="sofia-surface p-6">
        {effectiveStatus === "disconnected" && (
          <div className="flex flex-col items-center gap-4 py-8 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-muted">
              <MessageCircle className="h-7 w-7 text-muted-foreground" />
            </div>
            <div>
              <h2 className="text-lg font-semibold">Conectar WhatsApp</h2>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                {backendMode
                  ? "Escolha: conecte um número pelo QR Code ou use um número oficial da Meta."
                  : "Abra o WhatsApp no celular, acesse Aparelhos conectados e escaneie o QR Code."}
              </p>
            </div>
            <Button
              disabled={runtimeLoading || evoConnecting}
              onClick={() => (backendMode ? void startEvolutionConnect() : setModal("qr"))}
            >
              {backendMode ? (evoConnecting ? "Gerando QR Code…" : "Conectar por QR Code") : "Conectar WhatsApp"}
            </Button>
            {backendMode && (
              <Button asChild variant="outline">
                <Link to="/dashboard/configuracoes/integracoes/meta_whatsapp">Usar um número oficial da Meta</Link>
              </Button>
            )}
          </div>
        )}

        {effectiveStatus === "connected" && (
          <div className="grid gap-6 md:grid-cols-[1fr,1.2fr]">
            <div>
              <h2 className="text-base font-semibold">Número ativo</h2>
              <p className="mt-1 text-sm text-muted-foreground">{activeChannelLabel}</p>
              <p className="mt-4 text-xs text-muted-foreground">
                Mensagens recebidas serão direcionadas conforme o modo selecionado.
              </p>
              {backendMode && (
                <div className="mt-4 space-y-2">
                  <p className="text-sm font-medium">Canal de envio ativo</p>
                  <RadioGroup
                    value={activeProvider}
                    onValueChange={(value) => void selectOutboundChannel(value as SendWhatsAppProvider)}
                    className="grid gap-2"
                  >
                    {channelOptions.map((option) => (
                      <div key={option.provider} className={cn("rounded-md border border-border transition-colors", activeProvider === option.provider && "border-primary bg-primary/5")}>
                        <Label
                          htmlFor={`whatsapp-provider-${option.provider}`}
                          className={cn("flex cursor-pointer items-start gap-3 p-3 hover:bg-muted/50", !option.available && "cursor-not-allowed")}
                        >
                          <RadioGroupItem
                            id={`whatsapp-provider-${option.provider}`}
                            value={option.provider}
                            disabled={!option.available || preferenceSaving}
                            className="mt-0.5"
                          />
                          <div className="min-w-0">
                            <p className="text-sm font-medium">{option.label}</p>
                            <p className="text-xs text-muted-foreground">{option.description}</p>
                            {!option.available && option.unavailableReason ? <p className="mt-1 text-xs text-amber-700">{option.unavailableReason}</p> : null}
                          </div>
                        </Label>
                        {option.provider === "meta_whatsapp" ? (
                          <div className="border-t px-3 py-2">
                            <Button asChild type="button" size="sm" variant="outline">
                              <Link to="/dashboard/configuracoes/integracoes/meta_whatsapp">
                                <Pencil className="mr-2 h-4 w-4" />
                                {option.available ? "Gerenciar WhatsApp Meta" : "Configurar WhatsApp Meta"}
                              </Link>
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </RadioGroup>
                </div>
              )}
              <div className="mt-4 flex gap-2">
                <Button variant="outline" size="sm" className="gap-2" disabled={runtimeLoading} onClick={() => {
                  if (backendMode) {
                    void refreshRuntimeStatus();
                    sync();
                    return;
                  }

                  sync();
                  toast.success("Sincronizado");
                }}>
                  <RefreshCw className={cn("h-3.5 w-3.5", runtimeLoading && "animate-spin")} /> Sincronizar
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={backendMode && !runtimeStatus?.evolution.connection.connected}
                  title={
                    backendMode && !runtimeStatus?.evolution.connection.connected
                      ? "O WhatsApp por QR Code não está conectado."
                      : undefined
                  }
                  onClick={() => {
                    if (backendMode) {
                      void disconnectEvolutionInstance();
                      return;
                    }

                    disconnect();
                    toast("Desconectado");
                  }}
                >
                  Desconectar
                </Button>
              </div>
            </div>
            <div>
              <p className="flex items-center gap-2 text-sm font-medium">
                <Bot className="h-4 w-4" /> Modo de atendimento
              </p>
              {backendMode ? (
                <SofiaWhatsAppControl
                  status={runtimeStatus}
                  activeProvider={activeProvider}
                  activating={sofiaActivating}
                  onActivate={() => void activateSofiaForActiveChannel()}
                />
              ) : <RadioGroup value={mode} onValueChange={(v) => { setMode(v as WhatsappMode); toast("Modo atualizado"); }} className="mt-3 space-y-2">
                {modeOptions.map((opt) => (
                  <Label key={opt.id} htmlFor={opt.id}
                    className={cn("flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 transition-colors hover:bg-muted/50",
                      mode === opt.id && "border-primary bg-primary/5")}>
                    <RadioGroupItem id={opt.id} value={opt.id} className="mt-0.5" />
                    <div>
                      <p className="text-sm font-medium">{opt.title}</p>
                      <p className="text-xs text-muted-foreground">{opt.desc}</p>
                    </div>
                  </Label>
                ))}
              </RadioGroup>}
            </div>
          </div>
        )}
      </div>

      {effectiveStatus === "connected" && (
        <section className="sofia-surface flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold">WhatsApp pronto para atendimento</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Conversas, mídias, notas, responsáveis e respostas da Sofia ficam reunidos no Atendimento.
            </p>
          </div>
          <Button asChild className="shrink-0">
            <Link to="/dashboard/mensagens">
              <Inbox className="mr-2 h-4 w-4" /> Abrir Atendimento
            </Link>
          </Button>
        </section>
      )}

      {/* QR Code Modal */}
      <Dialog
        open={modal === "qr"}
        onOpenChange={(o) => {
          if (!o) {
            setModal(null);
            setEvoQrCode(null);
            setEvoPairingCode(null);
            setEvoError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Escaneie o QR Code</DialogTitle>
            <DialogDescription>
              No celular: WhatsApp → Aparelhos conectados → Conectar um aparelho.
            </DialogDescription>
          </DialogHeader>

          {backendMode ? (
            <div className="flex flex-col items-center gap-4">
              {evoConnecting ? (
                <div className="flex h-56 w-56 items-center justify-center rounded-md border bg-muted/30">
                  <RefreshCw className="h-6 w-6 animate-spin text-muted-foreground" />
                </div>
              ) : evoError ? (
                <div className="flex h-56 w-56 flex-col items-center justify-center gap-2 rounded-md border bg-muted/30 p-4 text-center">
                  <p className="text-sm text-destructive">{evoError}</p>
                </div>
              ) : evoQrCode ? (
                <img
                  src={evoQrCode}
                  alt="QR Code de conexão do WhatsApp"
                  className="h-56 w-56 rounded-md border bg-white p-3"
                />
              ) : (
                <div className="flex h-56 w-56 items-center justify-center rounded-md border bg-muted/30 p-4 text-center text-sm text-muted-foreground">
                  Nenhum QR Code disponível ainda.
                </div>
              )}
              {evoPairingCode && !evoError && (
                <p className="text-xs text-muted-foreground">
                  Ou use o código de pareamento: <span className="font-mono font-medium text-foreground">{evoPairingCode}</span>
                </p>
              )}
              {!evoError && !evoConnecting && (
                <p className="text-xs text-muted-foreground">Verificando conexão automaticamente…</p>
              )}
            </div>
          ) : (
            <div className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              O QR Code só aparece com o sistema ligado ao servidor.
            </div>
          )}

          <DialogFooter className="flex-col gap-2 sm:flex-row">
            <Button
              variant="outline"
              className="gap-2"
              disabled={!backendMode || evoConnecting}
              onClick={() => void startEvolutionConnect()}
            >
              <RefreshCw className={cn("h-4 w-4", backendMode && evoConnecting && "animate-spin")} /> Recarregar QR
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <NewNumberModal open={modal === "newNumber"} onClose={() => setModal(null)} onConnect={() => setModal("qr")} />
      <QueueModal open={modal === "queue"} onClose={() => setModal(null)} queue={queue} add={addAgent} remove={removeAgent} />
      <QuickRepliesModal open={modal === "quickReplies"} onClose={() => setModal(null)} replies={quickReplies} add={addQuickReply} remove={removeQuickReply} />
      <TestMessageModal
        open={modal === "test"}
        onClose={() => setModal(null)}
        provider={activeBackendChannel?.provider}
        channelKey={activeBackendChannel?.channelKey}
        providerLabel={activeBackendChannel?.label}
      />
    </div>
  );
}

function StatusCard({ label, value, tone, icon }: { label: string; value: string; tone?: "success"; icon?: React.ReactNode }) {
  return (
    <div className="sofia-surface p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        {tone === "success"
          ? <Badge className="bg-emerald-50 text-emerald-700 border-emerald-200">{value}</Badge>
          : <p className="text-sm font-medium">{value}</p>}
        {icon}
      </div>
    </div>
  );
}

function SofiaWhatsAppControl({
  status,
  activeProvider,
  activating,
  onActivate,
}: {
  status: WhatsAppRuntimeStatus | null;
  activeProvider: SendWhatsAppProvider;
  activating: boolean;
  onActivate: () => void;
}) {
  const channelConnected = activeProvider === "evolution"
    ? status?.evolution.connection.connected === true
    : status?.meta.outboundConfigured === true;
  const route = activeProvider === "evolution" ? status?.sofia.routes?.evolution : status?.sofia.routes?.meta;
  const ready = channelConnected && route?.active === true && route.companyScoped === true;

  if (!status) {
    return <p className="mt-3 text-sm text-muted-foreground">Consultando se a Sofia pode responder neste número…</p>;
  }

  if (!channelConnected) {
    return (
      <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
        Conecte e escolha um WhatsApp acima antes de ativar respostas automáticas.
      </div>
    );
  }

  if (ready) {
    return (
      <div className="mt-3 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
        <p className="font-medium">Sofia está pronta para responder</p>
        <p className="mt-1 text-xs">As mensagens recebidas neste número podem ser atendidas automaticamente e encaminhadas à equipe quando necessário.</p>
      </div>
    );
  }

  if (activeProvider === "evolution") {
    return (
      <div className="mt-3 space-y-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
        <div>
          <p className="font-medium">A Sofia ainda não responde neste número</p>
          <p className="mt-1 text-xs">Ative somente depois de confirmar que o WhatsApp por QR Code está conectado.</p>
        </div>
        <Button type="button" size="sm" disabled={activating} onClick={onActivate}>
          {activating ? "Ativando Sofia…" : "Ativar respostas da Sofia"}
        </Button>
      </div>
    );
  }

  return (
    <div className="mt-3 space-y-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <div>
        <p className="font-medium">A Sofia ainda não responde neste número oficial</p>
        <p className="mt-1 text-xs">Ative somente depois de confirmar que o número oficial da empresa está conectado e verificado.</p>
      </div>
      <Button type="button" size="sm" disabled={activating} onClick={onActivate}>
        {activating ? "Ativando Sofia…" : "Ativar respostas da Sofia"}
      </Button>
    </div>
  );
}

function BackendRuntimePanel({
  status,
  loading,
  error,
  onRefresh,
  onConnectEvolution,
  activeProvider,
  preferenceSaving,
  onSelectProvider,
  onDeleteMeta,
  onReplaceEvolution,
}: {
  status: WhatsAppRuntimeStatus | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onConnectEvolution: () => void;
  activeProvider: SendWhatsAppProvider;
  preferenceSaving: boolean;
  onSelectProvider: (provider: SendWhatsAppProvider) => void;
  onDeleteMeta: () => void;
  onReplaceEvolution: () => void;
}) {
  return (
    <section className="sofia-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm font-medium">Situação dos números</p>
          <p className="text-xs text-muted-foreground">
            Situação confirmada agora pelo sistema.
          </p>
        </div>
        <Button variant="outline" size="sm" className="gap-2" disabled={loading} onClick={onRefresh}>
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          Atualizar
        </Button>
      </div>

      {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}

      <div className="mt-4 grid gap-3 md:grid-cols-3">
        <RuntimeBadge
          label="WhatsApp oficial (Meta)"
          value={status?.meta.status ?? "not_configured"}
          detail={status ? formatMetaPhoneDetail(status.meta.phone) : "Situação ainda não consultada"}
          connected={isMetaPhoneOperational(status)}
          action={status?.meta.configured || status?.meta.outboundConfigured ? (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={activeProvider === "meta_whatsapp" ? "secondary" : "default"}
                disabled={loading || preferenceSaving || !status.meta.outboundConfigured || activeProvider === "meta_whatsapp"}
                onClick={() => onSelectProvider("meta_whatsapp")}
              >
                {activeProvider === "meta_whatsapp" ? "Selecionado" : "Selecionar"}
              </Button>
              <Button asChild type="button" size="sm" variant="outline">
                <Link to="/dashboard/configuracoes/integracoes/meta_whatsapp">
                  <Pencil className="mr-2 h-4 w-4" /> Editar
                </Link>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-destructive hover:text-destructive"
                disabled={loading || status.management.canManageInstance !== true}
                onClick={onDeleteMeta}
              >
                <Trash2 className="mr-2 h-4 w-4" /> Excluir
              </Button>
            </div>
          ) : (
            <Button asChild type="button" size="sm" className="mt-3">
              <Link to="/dashboard/configuracoes/integracoes/meta_whatsapp">Configurar WhatsApp oficial</Link>
            </Button>
          )}
        />
        <RuntimeBadge
          label="WhatsApp por QR Code"
          value={status?.evolution.status ?? "not_configured"}
          detail={
            status
              ? status.evolution.connection.connectedPhoneNumber
                ? `WhatsApp ${formatEvolutionState(status.evolution.connection.state)} · número ${status.evolution.connection.connectedPhoneNumber}`
                : `WhatsApp ${formatEvolutionState(status.evolution.connection.state)}`
              : "Situação ainda não consultada"
          }
          connected={status?.evolution.connection.connected}
          action={status ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {!status.evolution.connection.connected ? <Button type="button" size="sm" onClick={onConnectEvolution} disabled={loading || status.management.canManageInstance !== true}>
                <QrCode className="mr-2 h-4 w-4" />Conectar e gerar QR Code
              </Button> : null}
              <Button type="button" size="sm" variant="outline" disabled={loading || status.management.canManageInstance !== true} onClick={onReplaceEvolution}>
                <RefreshCw className="mr-2 h-4 w-4" />Trocar WhatsApp
              </Button>
              <Button asChild type="button" size="sm" variant="outline">
                <Link to="/dashboard/configuracoes/integracoes/evolution">Configuração completa</Link>
              </Button>
            </div>
          ) : null}
        />
        <div className="rounded-md border p-3">
          <p className="text-xs text-muted-foreground">Respostas da Sofia</p>
          <Badge variant={status?.sofia.inboundCanReply ? "default" : "secondary"} className="mt-2">
            {status?.sofia.inboundCanReply ? "Prontas" : "Pendentes"}
          </Badge>
          <p className="mt-2 text-xs text-muted-foreground">
            {status?.sofia.inboundCanReply
              ? "Pode responder neste canal sem depender de outra automação."
              : "Conecte um número e ative a Sofia para liberar respostas automáticas."}
          </p>
        </div>
      </div>
    </section>
  );
}

function RuntimeBadge({
  label,
  value,
  detail,
  connected,
  action,
}: {
  label: string;
  value: ProviderRuntimeStatus;
  detail?: string;
  connected?: boolean;
  action?: React.ReactNode;
}) {
  const tone = value === "configured"
    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
    : value === "partial"
      ? "bg-amber-50 text-amber-700 border-amber-200"
      : "bg-slate-100 text-slate-700 border-slate-200";

  return (
    <div className="rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <Badge variant="outline" className={cn("mt-2", tone)}>
        {value === "configured" ? "Configurado" : value === "partial" ? "Parcial" : "Não configurado"}
      </Badge>
      {detail ? (
        <p className={cn("mt-2 text-xs", connected === false ? "text-amber-700" : "text-muted-foreground")}>
          {detail}
        </p>
      ) : null}
      {action}
    </div>
  );
}

function buildChannelOptions(
  status: WhatsAppRuntimeStatus | null,
  serverOptions: WhatsAppChannelPreferenceResult["options"] = [],
): ChannelOption[] {
  const metaServer = serverOptions.find((option) => option.provider === "meta_whatsapp");
  const evolutionServer = serverOptions.find((option) => option.provider === "evolution");
  // The server preference endpoint is authoritative for tenant-selectable
  // channels. Runtime Meta configuration alone must not make the tenant UI
  // advertise a channel that the backend will reject.
  const metaAvailable = Boolean(metaServer?.connected === true && (!status || isMetaPhoneOperational(status)));
  const evolutionAvailable = evolutionServer?.connected ?? Boolean(status?.evolution.connection.connected);

  return [
    {
      provider: "meta_whatsapp",
      label: "WhatsApp oficial (Meta)",
      description: "Número oficial verificado na Meta, indicado para operação contínua.",
      available: metaAvailable,
      unavailableReason: !metaAvailable && status?.meta.phone.codeVerificationStatus === "EXPIRED"
        ? "A verificação do número venceu na Meta. Registre o número de novo antes de selecioná-lo."
        : metaServer?.reasonCode
        ? channelReasonMessage(metaServer.reasonCode)
        : status
        ? "O WhatsApp oficial ainda não concluiu a configuração de envio."
        : "A situação da conexão ainda não foi carregada.",
    },
    {
      provider: "evolution",
      label: "WhatsApp por QR Code",
      description: "Número do celular ligado pela leitura do QR Code, para enviar e receber mensagens.",
      available: evolutionAvailable,
      unavailableReason: evolutionServer?.reasonCode
        ? channelReasonMessage(evolutionServer.reasonCode)
        : status?.evolution.configured
        ? "O número por QR Code ainda não está conectado."
        : "A conexão por QR Code ainda não foi preparada.",
    },
  ];
}

function channelReasonMessage(reasonCode?: string): string {
  if (reasonCode === "META_WHATSAPP_VERIFICATION_EXPIRED") {
    return "A verificação do número venceu na Meta. Registre o número de novo antes de selecioná-lo.";
  }
  if (reasonCode === "META_WHATSAPP_NOT_VERIFIED") {
    return "Conclua a verificação do número no WhatsApp Manager antes de selecioná-lo.";
  }
  if (reasonCode === "META_WHATSAPP_STATUS_UNAVAILABLE") {
    return "Não foi possível confirmar a situação do número na Meta. Atualize e tente novamente.";
  }
  if (reasonCode === "META_WHATSAPP_NOT_CONNECTED") {
    return "Conclua ou atualize as credenciais do WhatsApp oficial antes de selecioná-lo.";
  }
  if (reasonCode === "EVOLUTION_NOT_CONNECTED") {
    return "Leia o QR Code e aguarde a confirmação da conexão antes de selecionar este número.";
  }
  return "Este WhatsApp precisa estar conectado antes de ser escolhido.";
}

function channelOptionToConnectionId(provider: SendWhatsAppProvider): string {
  return provider === "meta_whatsapp" ? "backend-meta-cloud" : "backend-evolution-default";
}

function formatEvolutionState(state: WhatsAppRuntimeStatus["evolution"]["connection"]["state"]): string {
  if (state === "open") return "conectado";
  if (state === "connecting") return "aguardando QR Code";
  if (state === "close") return "desconectado";
  return "desconhecido";
}

function isMetaPhoneOperational(status: WhatsAppRuntimeStatus | null): boolean | undefined {
  if (!status?.meta.phone.checked) return undefined;
  return !status.meta.phone.errorCode && status.meta.phone.status === "CONNECTED";
}

function formatMetaPhoneDetail(phone: WhatsAppRuntimeStatus["meta"]["phone"]): string {
  if (!phone.checked) return "Situação do número ainda não consultada";
  if (phone.errorCode) return "Não foi possível consultar o número na Meta. Confira a conexão e atualize.";

  const status = phone.status ? formatMetaPhoneStatus(phone.status) : "em situação não informada";
  const verification = phone.codeVerificationStatus
    ? ` · verificação ${formatMetaVerificationStatus(phone.codeVerificationStatus)}`
    : "";
  const tier = formatMetaLimit(phone.messagingLimitTier);

  return `Número ${status}${verification}${tier}`;
}

function formatMetaPhoneStatus(status: string): string {
  if (status === "CONNECTED") return "conectado";
  if (status === "DISCONNECTED") return "desconectado";
  if (status === "FLAGGED" || status === "RESTRICTED") return "com restrição";
  if (status === "BANNED") return "bloqueado pela Meta";
  if (status === "PENDING") return "aguardando a Meta";
  return "em situação não informada";
}

/** A Meta manda TIER_250, TIER_1K, TIER_UNLIMITED: vira frase; valor novo não aparece. */
function formatMetaLimit(tier: string | undefined): string {
  if (tier === "TIER_UNLIMITED") return " · sem limite de clientes por dia";
  const match = /^TIER_(\d+)(K?)$/u.exec(tier ?? "");
  return match ? ` · até ${(Number(match[1]) * (match[2] ? 1_000 : 1)).toLocaleString("pt-BR")} clientes por dia` : "";
}

function formatMetaVerificationStatus(status: string): string {
  if (status === "EXPIRED") return "vencida (o envio continua)";
  if (status === "VERIFIED") return "verificada";
  if (status === "PENDING") return "pendente";
  if (status === "NOT_VERIFIED") return "não concluída";
  return "não informada";
}

function NewNumberModal({ open, onClose, onConnect }: { open: boolean; onClose: () => void; onConnect: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Conectar número do WhatsApp</DialogTitle>
          <DialogDescription>Use o QR Code para conectar ou reconectar o número configurado nesta empresa.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={() => { onClose(); onConnect(); }}>Conectar por QR Code</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function QueueModal({ open, onClose, queue, add, remove }: { open: boolean; onClose: () => void; queue: string[]; add: (n: string) => void; remove: (n: string) => void }) {
  const [name, setName] = useState("");
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Fila de atribuição</DialogTitle>
          <DialogDescription>Agentes que recebem conversas automaticamente.</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {queue.map((a) => (
            <div key={a} className="flex items-center justify-between rounded-md border p-2 text-sm">
              <span>{a}</span>
              <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => { remove(a); toast("Agente removido"); }}>
                <Trash2 className="h-4 w-4 text-destructive" />
              </Button>
            </div>
          ))}
          <div className="flex gap-2">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nome do agente" />
            <Button onClick={() => { if (name.trim()) { add(name.trim()); setName(""); toast.success("Agente adicionado"); } }}>Adicionar</Button>
          </div>
        </div>
        <DialogFooter><Button onClick={onClose}>Concluir</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function QuickRepliesModal({ open, onClose, replies, add, remove }: { open: boolean; onClose: () => void; replies: { id: string; shortcut: string; message: string }[]; add: (s: string, m: string) => void; remove: (id: string) => void }) {
  const [shortcut, setShortcut] = useState("");
  const [message, setMessage] = useState("");
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Respostas rápidas</DialogTitle>
          <DialogDescription>Crie atalhos para mensagens frequentes.</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {replies.map((r) => (
            <div key={r.id} className="flex items-start justify-between gap-2 rounded-md border p-2 text-sm">
              <div>
                <p className="font-mono text-xs text-primary">{r.shortcut}</p>
                <p className="text-muted-foreground">{r.message}</p>
              </div>
              <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => { remove(r.id); toast("Resposta removida"); }}>
                <Trash2 className="h-4 w-4 text-destructive" />
              </Button>
            </div>
          ))}
          <div className="grid gap-2">
            <Input value={shortcut} onChange={(e) => setShortcut(e.target.value)} placeholder="Atalho (ex: /preco)" />
            <Textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Mensagem" />
            <Button onClick={() => {
              if (!shortcut.trim() || !message.trim()) return toast.error("Preencha atalho e mensagem");
              add(shortcut.trim(), message.trim());
              setShortcut(""); setMessage("");
              toast.success("Resposta adicionada");
            }}>Adicionar resposta</Button>
          </div>
        </div>
        <DialogFooter><Button onClick={onClose}>Concluir</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TestMessageModal({
  open,
  onClose,
  provider,
  channelKey,
  providerLabel,
}: {
  open: boolean;
  onClose: () => void;
  provider?: SendWhatsAppProvider;
  channelKey?: string;
  providerLabel?: string;
}) {
  const [to, setTo] = useState("");
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Awaited<ReturnType<typeof sendTestMessage>>["notice"] | null>(null);
  const close = () => { setNotice(null); onClose(); };
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Enviar mensagem de teste</DialogTitle>
          <DialogDescription>
            Valida o formato da mensagem antes do envio pelo canal ativo
            {providerLabel ? `: ${providerLabel}.` : "."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="Telefone destino" />
          <Textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Mensagem" />
          {/* F7-B1: dentro do diálogo e sempre montado, para o leitor de tela ler o resultado. */}
          <p role={notice?.tone === "error" ? "alert" : "status"} className="text-sm text-foreground">{notice?.text}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close}>Cancelar</Button>
          <Button disabled={sending} onClick={async () => {
            if (!to.trim() || !body.trim()) return toast.error("Preencha destino e mensagem");
            setSending(true);
            setNotice(null);
            try {
              setNotice((await sendTestMessage(to, body, { provider, channelKey })).notice);
            } finally {
              setSending(false);
            }
          }}>Enviar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

