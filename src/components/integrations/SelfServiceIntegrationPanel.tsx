import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { integrationBaseUrlError } from "@/components/integrations/integration-base-url";
import { useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, Eye, EyeOff, KeyRound, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  useIntegrationConnectionMutations,
  useIntegrationConnectionState,
} from "@/services/integration-connections.service";
import type { SelfServiceProviderId } from "@/services/integration-connections.service";
import type { IntegrationProvider } from "@/types/integrations";
import { integrationConnectionErrorMessage } from "./integration-error-message";

interface Props {
  provider: IntegrationProvider & { id: SelfServiceProviderId };
}

const PROVIDER_STEPS: Partial<Record<SelfServiceProviderId, string[]>> = {
  evolution: [
    "No servidor da Evolution API da sua empresa, copie a chave global (AUTHENTICATION_API_KEY).",
    "Informe a URL pública HTTPS do servidor, por exemplo https://evolution.suaempresa.com.br.",
    "O DZ23 consultará as instâncias do servidor antes de cifrar e salvar a chave.",
  ],
  deepseek: ["Abra API Keys na plataforma DeepSeek.", "Crie uma chave dedicada ao DZ23.", "Cole a chave e valide o acesso real aos modelos."],
  // F4-J2 (DEC-69): emissor fiscal principal. O endereço do serviço é do servidor; aqui entra só a chave da empresa.
  open_notas_br: [
    "Você não precisa fazer nada: o DZ23 liga o emissor desta empresa sozinho. Use esta tela só se a sua empresa já tem uma chave própria.",
    "Cadastre antes a matriz (CNPJ) em Configurações fiscais: a chave é conferida contra o CNPJ dela.",
    "Tenha em mãos a chave própria da sua empresa no emissor.",
    "Cole a chave abaixo e clique em Validar e conectar. Depois, envie o certificado A1 em Configurações fiscais.",
  ],
  ollama_cloud: [
    "Entre em ollama.com, abra Settings › Keys e crie uma chave dedicada ao DZ23.",
    "Escolha o modelo de nuvem que a Sofia deve usar como alternativa ao DeepSeek.",
    "Informe o modelo e a chave. O DZ23 confirmará o acesso antes de conectar.",
  ],
  resend: [
    "No Resend, adicione e valide o domínio que será usado para enviar seus e-mails.",
    "Abra API Keys, crie uma chave com permissão de envio e copie-a.",
    "Informe a chave e um remetente do domínio validado. O DZ23 testará tudo antes de salvar.",
  ],
  smtp: [
    "No painel do seu provedor de e-mail, procure por SMTP ou Configuração de aplicativos.",
    "Copie servidor, porta, usuário e senha de aplicativo. Para Gmail ou Microsoft, use uma senha de aplicativo quando exigido.",
    "Informe o remetente autorizado. O DZ23 abrirá uma conexão segura e fará um teste antes de salvar.",
  ],
};

const PROVIDERS_REQUIRING_BASE_URL = new Set<SelfServiceProviderId>([
  "evolution",
]);

function isValidApiToken(value: string): boolean {
  const normalized = value.trim();
  return normalized.length >= 16
    && normalized.length <= 8192
    && Array.from(normalized).every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 33 && code <= 126;
    });
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RNTRC_PATTERN = /^\d{8}$/;
const SMTP_HOST_PATTERN = /^(?=.{1,253}$)(?!-)(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,63}$/;

export function SelfServiceIntegrationPanel({ provider }: Props) {
  const companyZone = useCompanyZone();
  const connectionQuery = useIntegrationConnectionState(provider.id);
  const { connection } = connectionQuery;
  const mutations = useIntegrationConnectionMutations(provider.id);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl ?? "");
  const baseUrlError = PROVIDERS_REQUIRING_BASE_URL.has(provider.id) ? integrationBaseUrlError(baseUrl) : undefined;
  const [visible, setVisible] = useState(false);
  const [fromEmail, setFromEmail] = useState("");
  const [fromName, setFromName] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("587");
  const [smtpSecure, setSmtpSecure] = useState(false);
  const [smtpUsername, setSmtpUsername] = useState("");
  const [ollamaModel, setOllamaModel] = useState("");
  const [rntrc, setRntrc] = useState("");
  const [emailTo, setEmailTo] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailText, setEmailText] = useState("");
  const steps = PROVIDER_STEPS[provider.id] ?? [
    `Abra o painel oficial da ${provider.name}.`,
    `Crie uma chave com as permissões necessárias para ${provider.shortDescription.toLowerCase()}`,
    "Cole a chave abaixo e clique em Validar e conectar.",
  ];
  const busy = mutations.connect.isPending
    || mutations.test.isPending
    || mutations.disconnect.isPending
    || mutations.sendEmail.isPending;

  if (connectionQuery.isError) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Status da integração indisponível</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>O servidor não confirmou se esta conta está conectada. As credenciais existentes não foram alteradas.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => { void connectionQuery.refetch(); }}>
            <RefreshCw className="h-3.5 w-3.5" /> Consultar novamente
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  if (connection?.managed) {
    return (
      <Alert>
        <CheckCircle2 className="h-4 w-4" />
        <AlertTitle>Emissor ligado pelo DZ23</AlertTitle>
        <AlertDescription>
          O DZ23 cuida do emissor de notas desta empresa. Não há chave para informar, trocar ou remover aqui. A situação do emissor, o certificado digital e os dados fiscais ficam em Configurações fiscais.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-primary/20 bg-primary/[0.035] p-4">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="font-semibold">Como conectar {provider.name}</h3>
          {provider.advancedApiKey?.helpUrl ? (
            <a
              href={provider.advancedApiKey.helpUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
            >
              Abrir painel oficial <ExternalLink className="h-3.5 w-3.5" />
            </a>
          ) : null}
        </div>
        <ol className="space-y-2 text-sm text-muted-foreground">
          {steps.map((step, index) => (
            <li key={step} className="flex gap-2">
              <span className="font-semibold text-primary">{index + 1}.</span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
      </div>

      {connection ? (
        <div className={`flex flex-wrap items-center gap-3 rounded-xl border p-4 ${connection.status === "pending_verification" ? "border-amber-200 bg-amber-50 text-amber-950" : connection.status === "error" ? "border-red-200 bg-red-50 text-red-950" : "border-emerald-200 bg-emerald-50 text-emerald-950"}`}>
          {connection.status === "error" ? <AlertTriangle className="h-5 w-5 text-red-600" /> : <CheckCircle2 className="h-5 w-5 text-emerald-600" />}
          <div className="mr-auto">
            <p className="font-semibold">{connection.status === "pending_verification" ? "Aguardando webhook de teste" : connection.status === "error" ? "A integração precisa de atenção" : "Integração conectada"}</p>
            <p className="text-xs">Última validação: {formatInstant(connection.lastTestedAt, companyZone, "completo")}</p>
            {connection.status === "error" ? <p className="mt-1 text-xs">Teste novamente. Se a credencial foi trocada ou revogada, informe a nova credencial abaixo.</p> : null}
            {(provider.id === "ollama_cloud" || provider.id === "evolution") && connection.baseUrl ? (
              <p className="mt-1 break-all text-xs">Servidor: {connection.baseUrl}</p>
            ) : null}
          </div>
          {connection.status !== "pending_verification" ? <Button
            variant="outline"
            disabled={busy}
            onClick={() => mutations.test.mutate(undefined, {
              onSuccess: () => toast.success(`${provider.name} validada com sucesso.`),
              onError: (error) => toast.error(integrationConnectionErrorMessage(error)),
            })}
          >
            {mutations.test.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Testar agora
          </Button> : null}
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => mutations.disconnect.mutate(undefined, {
              onSuccess: () => toast.success(`${provider.name} desconectada.`),
              onError: () => toast.error("Não foi possível desconectar a integração."),
            })}
          >
            <Trash2 className="h-4 w-4" /> Desconectar
          </Button>
        </div>
      ) : null}

      <div className="space-y-4 rounded-xl border p-4">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-primary" />
          <h3 className="font-semibold">{connection ? "Trocar credencial" : "Credencial da sua conta"}</h3>
        </div>
        {provider.id === "evolution" ? (
          <div className="space-y-2">
            <Label htmlFor="integration-base-url">URL pública da Evolution API</Label>
            <Input
              id="integration-base-url"
              type="url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://evolution.suaempresa.com.br"
              autoComplete="url"
            />
            <p className="text-xs text-muted-foreground">
              O endereço precisa ser HTTPS e público. Redes internas e localhost são recusados.
            </p>
            {baseUrlError ? <p role="alert" className="text-xs font-medium text-destructive">{baseUrlError}</p> : null}
          </div>
) : provider.id === "resend" ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="resend-from-email">E-mail remetente</Label>
              <Input
                id="resend-from-email"
                type="email"
                value={fromEmail}
                onChange={(event) => setFromEmail(event.target.value)}
                placeholder="atendimento@suaempresa.com.br"
                autoComplete="email"
              />
              <p className="text-xs text-muted-foreground">
                O domínio após o @ precisa estar verificado no Resend.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="resend-from-name">Nome do remetente (opcional)</Label>
              <Input
                id="resend-from-name"
                value={fromName}
                onChange={(event) => setFromName(event.target.value)}
                placeholder="Equipe da sua empresa"
                maxLength={100}
                autoComplete="organization"
              />
            </div>
          </>
        ) : provider.id === "smtp" ? (
          <>
            <div className="grid gap-4 sm:grid-cols-[1fr_9rem]">
              <div className="space-y-2">
                <Label htmlFor="smtp-host">Servidor SMTP</Label>
                <Input
                  id="smtp-host"
                  value={smtpHost}
                  onChange={(event) => setSmtpHost(event.target.value)}
                  placeholder="smtp.suaempresa.com.br"
                  autoComplete="off"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="smtp-port">Porta</Label>
                <Input
                  id="smtp-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={smtpPort}
                  onChange={(event) => setSmtpPort(event.target.value)}
                  inputMode="numeric"
                />
              </div>
            </div>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm">
              <input
                type="checkbox"
                checked={smtpSecure}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setSmtpSecure(checked);
                  if (smtpPort === "587" || smtpPort === "465") setSmtpPort(checked ? "465" : "587");
                }}
                className="mt-0.5 h-4 w-4 rounded border-input"
              />
              <span>
                <span className="block font-medium">Usar TLS direto (normalmente porta 465)</span>
                <span className="text-muted-foreground">
                  Deixe desmarcado para STARTTLS, normalmente porta 587.
                </span>
              </span>
            </label>
            <div className="space-y-2">
              <Label htmlFor="smtp-username">Usuário SMTP</Label>
              <Input
                id="smtp-username"
                value={smtpUsername}
                onChange={(event) => setSmtpUsername(event.target.value)}
                placeholder="atendimento@suaempresa.com.br"
                autoComplete="username"
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="smtp-from-email">E-mail remetente</Label>
                <Input
                  id="smtp-from-email"
                  type="email"
                  value={fromEmail}
                  onChange={(event) => setFromEmail(event.target.value)}
                  placeholder="atendimento@suaempresa.com.br"
                  autoComplete="email"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="smtp-from-name">Nome do remetente (opcional)</Label>
                <Input
                  id="smtp-from-name"
                  value={fromName}
                  onChange={(event) => setFromName(event.target.value)}
                  placeholder="Equipe da sua empresa"
                  maxLength={100}
                  autoComplete="organization"
                />
              </div>
            </div>
          </>
        ) : provider.id === "ollama_cloud" ? (
          <>
            <div className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">
              <p className="font-medium">Alternativa da Sofia</p>
              <p className="mt-1 text-sky-900/80">
                A Sofia usa primeiro o DeepSeek e recorre ao Ollama Cloud desta empresa quando ele não estiver disponível.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="ollama-model">Modelo</Label>
              <Input
                id="ollama-model"
                value={ollamaModel}
                onChange={(event) => setOllamaModel(event.target.value)}
                placeholder="gpt-oss:120b"
                autoComplete="off"
                maxLength={200}
              />
              <p className="text-xs text-muted-foreground">
                Use exatamente o nome do modelo exibido no catálogo do Ollama Cloud.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="ollama-bearer-token">Chave de API do Ollama Cloud</Label>
              <div className="flex gap-2">
                <Input
                  id="ollama-bearer-token"
                  type={visible ? "text" : "password"}
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder="Cole a chave com pelo menos 16 caracteres"
                  autoComplete="off"
                />
                <Button type="button" variant="outline" size="icon" onClick={() => setVisible((value) => !value)} aria-label="Mostrar ou ocultar token">
                  {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                A chave é cifrada pelo DZ23, nunca volta para o navegador e é enviada somente ao Ollama Cloud.
              </p>
            </div>
          </>
        ) : null}
        {provider.id !== "ollama_cloud" ? <div className="space-y-2">
          <Label htmlFor={`integration-key-${provider.id}`}>
            {provider.id === "smtp"
              ? "Senha SMTP ou senha de aplicativo"
              : provider.advancedApiKey?.label ?? "API Key ou token"}
          </Label>
          <div className="flex gap-2">
            <Input
              id={`integration-key-${provider.id}`}
              type={visible ? "text" : "password"}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={
                provider.id === "smtp"
                  ? "Cole a senha SMTP"
                  : provider.advancedApiKey?.placeholder ?? "Cole sua credencial aqui"
              }
              autoComplete={provider.id === "smtp" ? "current-password" : "off"}
            />
            <Button type="button" variant="outline" size="icon" onClick={() => setVisible((value) => !value)} aria-label="Mostrar ou ocultar credencial">
              {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            A credencial é validada pelo provedor e armazenada criptografada. Ela não volta para o navegador.
          </p>
        </div> : null}
        {provider.id === "focus_nfe" ? (
          <div className="space-y-2">
            <Label htmlFor="focus-nfe-rntrc">RNTRC do transportador (opcional)</Label>
            <Input
              id="focus-nfe-rntrc"
              value={rntrc}
              onChange={(event) => setRntrc(event.target.value)}
              placeholder="00000000"
              inputMode="numeric"
              maxLength={8}
              autoComplete="off"
            />
            <p className="text-xs text-muted-foreground">
              Só para emitir CT-e e MDF-e pela Focus NFe. São os 8 dígitos do registro na ANTT; fica guardado criptografado.
            </p>
          </div>
        ) : null}
        <Button
          disabled={
            busy
            || apiKey.trim().length < (provider.id === "ollama_cloud" ? 16 : 8)
            || (provider.id === "ollama_cloud" && (
              !isValidApiToken(apiKey)
              || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(ollamaModel.trim())
            ))
            || (provider.id === "resend" && (
              !/^re_[A-Za-z0-9_-]{8,256}$/.test(apiKey.trim())
              || !EMAIL_PATTERN.test(fromEmail.trim())
            ))
            || (provider.id === "smtp" && (
              !SMTP_HOST_PATTERN.test(smtpHost.trim())
              || !Number.isInteger(Number(smtpPort))
              || Number(smtpPort) < 1
              || Number(smtpPort) > 65535
              || smtpUsername.trim().length < 2
              || !EMAIL_PATTERN.test(fromEmail.trim())
            ))
            || (PROVIDERS_REQUIRING_BASE_URL.has(provider.id) && (!baseUrl.trim() || Boolean(baseUrlError)))
            || (provider.id === "focus_nfe" && rntrc.trim() !== "" && !RNTRC_PATTERN.test(rntrc.trim()))
          }
          onClick={() => {
            mutations.connect.mutate(
            provider.id === "resend"
              ? {
                  credentials: {
                    apiKey: apiKey.trim(),
                    fromEmail: fromEmail.trim(),
                    ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
                  },
                }
              : provider.id === "smtp"
                ? {
                    credentials: {
                      host: smtpHost.trim().toLowerCase(),
                      port: Number(smtpPort),
                      secure: smtpSecure,
                      username: smtpUsername.trim(),
                      password: apiKey,
                      fromEmail: fromEmail.trim(),
                      ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
                    },
                  }
                : provider.id === "ollama_cloud"
                  ? {
                      credentials: {
                        model: ollamaModel.trim(),
                        bearerToken: apiKey.trim(),
                      },
                    }
                  : provider.id === "focus_nfe" && rntrc.trim()
                    ? { credentials: { apiKey: apiKey.trim(), rntrc: rntrc.trim() } }
                  : {
                      apiKey: apiKey.trim(),
                      ...(baseUrl.trim() ? { baseUrl: baseUrl.trim().replace(/\/+$/, "") } : {}),
                    },
            {
            onSuccess: () => {
              setApiKey("");
              setOllamaModel("");
              setRntrc("");
              toast.success(`${provider.name} validada e conectada.`);
            },
            onError: (error) => toast.error(integrationConnectionErrorMessage(error)),
            });
          }}
        >
          {mutations.connect.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
          Validar e conectar
        </Button>
      </div>

      {(provider.id === "resend" || provider.id === "smtp") && connection ? (
        <div className="space-y-4 rounded-xl border p-4">
          <div>
            <h3 className="font-semibold">Enviar e-mail</h3>
            <p className="text-sm text-muted-foreground">
              Este é um envio real pelo provedor conectado. Use um destinatário que possa confirmar o recebimento.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${provider.id}-email-to`}>Destinatário</Label>
            <Input
              id={`${provider.id}-email-to`}
              type="email"
              value={emailTo}
              onChange={(event) => setEmailTo(event.target.value)}
              placeholder="cliente@empresa.com.br"
              autoComplete="email"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${provider.id}-email-subject`}>Assunto</Label>
            <Input
              id={`${provider.id}-email-subject`}
              value={emailSubject}
              onChange={(event) => setEmailSubject(event.target.value)}
              maxLength={200}
              placeholder="Assunto da mensagem"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${provider.id}-email-text`}>Mensagem</Label>
            <Textarea
              id={`${provider.id}-email-text`}
              value={emailText}
              onChange={(event) => setEmailText(event.target.value)}
              maxLength={20_000}
              rows={7}
              placeholder="Escreva a mensagem que será enviada..."
            />
            <p className="text-xs text-muted-foreground">
              O DZ23 envia texto simples para manter compatibilidade e evitar conteúdo inseguro.
            </p>
          </div>
          <Button
            disabled={
              busy
              || !EMAIL_PATTERN.test(emailTo.trim())
              || !emailSubject.trim()
              || !emailText.trim()
            }
            onClick={() => mutations.sendEmail.mutate(
              {
                to: emailTo.trim(),
                subject: emailSubject.trim(),
                text: emailText.trim(),
              },
              {
                onSuccess: (result) => {
                  setEmailSubject("");
                  setEmailText("");
                  toast.success(
                    result.accepted
                      ? `E-mail aceito pelo ${result.provider === "resend" ? "Resend" : "servidor SMTP"} para entrega.`
                      : "O provedor não aceitou o e-mail.",
                  );
                },
                onError: () => toast.error(
                  "O provedor não aceitou o envio. Confira remetente, destinatário e permissões da conta.",
                ),
              },
            )}
          >
            {mutations.sendEmail.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Enviar e-mail
          </Button>
        </div>
      ) : null}
    </div>
  );
}
