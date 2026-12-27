import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import nodemailer, {
  type SendMailOptions,
  type SentMessageInfo,
  type Transporter,
} from "nodemailer";

import { IntegrationConnectionError } from "./integration-connection.errors.js";
import type {
  IntegrationActorContext,
  IntegrationConnectionService,
} from "./integration-connection.service.js";
import { isPublicIpAddress } from "../security/ip-address-policy.js";
import { emailDomain, senderProofRecord, smtpSenderAllowed } from "../email/sender-policy.js";
import type { TxtResolver } from "../email/domain-check.js";

const RESEND_API_ORIGIN = "https://api.resend.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_SUBJECT_LENGTH = 998;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const EMAIL_PATTERN = /^[^\s@<>,;:"()[\]\\]+@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,63}$/;
const HOST_PATTERN = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

const blockedAddresses = new BlockList();
for (const [network, prefix, family] of [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["2001::", 32, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["2002::", 16, "ipv6"],
] as const) {
  blockedAddresses.addSubnet(network, prefix, family);
}

type JsonRecord = Record<string, unknown>;
type AddressFamily = 4 | 6;

export interface EmailConnectionCredentials {
  apiKey?: string;
  host?: string;
  port?: string;
  secure?: string;
  username?: string;
  password?: string;
  fromEmail: string;
  fromName?: string;
}

export interface EmailSendInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
  idempotencyKey?: string;
}

export interface EmailSendResult {
  id: string;
  accepted: boolean;
  provider: "resend" | "smtp";
}

export interface EmailCredentialValidationResult {
  label: string;
}

export interface ResendValidationOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DnsAddress {
  address: string;
  family: AddressFamily;
}

export type DnsResolver = (hostname: string) => Promise<readonly DnsAddress[]>;

interface MailTransport {
  verify(): Promise<unknown>;
  sendMail(options: SendMailOptions): Promise<SentMessageInfo>;
  close(): void;
}

export interface SmtpValidationOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Empresa que envia: sem ela, só vale o remetente do mesmo domínio da conta SMTP. */
  scope?: { tenantId: string; companyId: string };
  resolve?: DnsResolver;
  /** TXT do domínio do remetente, quando a conta SMTP é de outro domínio. Padrão: DNS público. */
  resolveTxt?: TxtResolver;
  createTransport?: (options: Record<string, unknown>) => MailTransport;
}

export interface EmailIntegrationConsumerOptions
  extends Omit<SmtpValidationOptions, "signal" | "scope"> {
  connections: Pick<
    IntegrationConnectionService,
    "resolveRuntimeCredentialSet" | "recordRuntimeOperation"
  >;
  fetch?: typeof fetch;
}

export async function validateResendCredentials(
  input: Readonly<Record<string, string>>,
  options: ResendValidationOptions = {},
): Promise<EmailCredentialValidationResult> {
  const credentials = parseResendCredentials(input);
  await resendRequest(
    options.fetch ?? fetch,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    credentials.apiKey,
    "/api-keys",
    { method: "GET" },
    options.signal,
    true,
  );
  return { label: credentials.fromEmail };
}

export async function validateSmtpCredentials(
  input: Readonly<Record<string, string>>,
  options: SmtpValidationOptions = {},
): Promise<EmailCredentialValidationResult> {
  const credentials = parseSmtpCredentials(input);
  const transport = await createPinnedSmtpTransport(credentials, options);
  return runSmtpOperation(
    transport,
    options.signal,
    async () => {
      await transport.verify();
      return { label: credentials.fromEmail };
    },
  );
}

export class EmailIntegrationConsumer {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: EmailIntegrationConsumerOptions) {
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async sendResendEmail(
    context: IntegrationActorContext,
    input: EmailSendInput,
  ): Promise<EmailSendResult> {
    return this.auditedSend(context, "resend", async () => {
      const runtime = await this.options.connections.resolveRuntimeCredentialSet(
        context,
        "resend",
      );
      if (!runtime) throw connectionRequired("resend");
      const credentials = parseResendCredentials(runtime.credentials);
      const message = parseMessage(input);
      const payload = await resendRequest(
        this.fetcher,
        this.timeoutMs,
        credentials.apiKey,
        "/emails",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          ...(message.idempotencyKey ? { headers: { "content-type": "application/json", "idempotency-key": message.idempotencyKey } } : {}),
          body: JSON.stringify({
            from: formatSender(credentials),
            to: [message.to],
            subject: message.subject,
            text: message.text,
            ...(message.html ? { html: message.html } : {}),
          }),
        },
      );
      const id = responseId(payload, "RESEND_RESPONSE_INVALID");
      return { id, accepted: true, provider: "resend" };
    });
  }

  async sendSmtpEmail(
    context: IntegrationActorContext,
    input: EmailSendInput,
  ): Promise<EmailSendResult> {
    return this.auditedSend(context, "smtp", async () => {
      const runtime = await this.options.connections.resolveRuntimeCredentialSet(
        context,
        "smtp",
      );
      if (!runtime) throw connectionRequired("smtp");
      const credentials = parseSmtpCredentials(runtime.credentials);
      const message = parseMessage(input);
      const transport = await createPinnedSmtpTransport(credentials, { ...this.options, scope: context });
      const result = await runSmtpOperation(transport, undefined, () =>
        transport.sendMail({
          from: formatSender(credentials),
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
          disableFileAccess: true,
          disableUrlAccess: true,
        }), true);
      const id = typeof result.messageId === "string"
        ? result.messageId.trim()
        : "";
      if (!id || id.length > 998) {
        throw new IntegrationConnectionError(
          "SMTP_RESPONSE_INVALID",
          "SMTP server returned an invalid message response.",
          502,
        );
      }
      const accepted = Array.isArray(result.accepted)
        && result.accepted.some((value: unknown) =>
          String(value).toLowerCase() === message.to.toLowerCase());
      if (!accepted) {
        throw new IntegrationConnectionError(
          "SMTP_RECIPIENT_REJECTED",
          "SMTP server did not accept the recipient.",
          502,
        );
      }
      return { id, accepted: true, provider: "smtp" };
    });
  }

  private async auditedSend(
    context: IntegrationActorContext,
    provider: "resend" | "smtp",
    send: () => Promise<EmailSendResult>,
  ): Promise<EmailSendResult> {
    try {
      const result = await send();
      await this.options.connections.recordRuntimeOperation(
        context,
        provider,
        "send_email",
        "success",
      );
      return result;
    } catch (error) {
      await this.options.connections.recordRuntimeOperation(
        context,
        provider,
        "send_email",
        "failure",
        errorCode(error, provider),
      );
      throw error;
    }
  }
}

interface ParsedResendCredentials extends EmailConnectionCredentials {
  apiKey: string;
}

interface ParsedSmtpCredentials extends EmailConnectionCredentials {
  host: string;
  port: string;
  secure: string;
  username: string;
  password: string;
}

function parseResendCredentials(
  input: Readonly<Record<string, string>>,
): ParsedResendCredentials {
  const apiKey = input.apiKey?.trim() ?? "";
  if (!/^re_[A-Za-z0-9_-]{16,512}$/.test(apiKey)) {
    throw credentialInvalid("resend", "Resend API key is invalid.");
  }
  return {
    apiKey,
    fromEmail: email(input.fromEmail, "sender"),
    ...optionalSenderName(input.fromName),
  };
}

function parseSmtpCredentials(
  input: Readonly<Record<string, string>>,
): ParsedSmtpCredentials {
  const host = smtpHostname(input.host);
  const portNumber = Number(input.port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65_535) {
    throw credentialInvalid("smtp", "SMTP port is invalid.");
  }
  const secure = input.secure?.trim().toLowerCase();
  if (secure !== "true" && secure !== "false") {
    throw credentialInvalid("smtp", "SMTP secure must be true or false.");
  }
  const username = boundedCredential(input.username, "SMTP username", 1, 512);
  const password = boundedCredential(input.password, "SMTP password", 1, 8_192);
  return {
    host,
    port: String(portNumber),
    secure,
    username,
    password,
    fromEmail: email(input.fromEmail, "sender"),
    ...optionalSenderName(input.fromName),
  };
}

function parseMessage(input: EmailSendInput): EmailSendInput {
  const to = email(input.to, "recipient");
  const subject = cleanHeader(input.subject, "Email subject", MAX_SUBJECT_LENGTH);
  const text = boundedBody(input.text, "Email text", MAX_TEXT_BYTES);
  const html = input.html === undefined
    ? undefined
    : boundedBody(input.html, "Email HTML", MAX_HTML_BYTES);
  const idempotencyKey = input.idempotencyKey?.trim();
  if (idempotencyKey && !/^[A-Za-z0-9._:-]{16,128}$/u.test(idempotencyKey))
    throw new IntegrationConnectionError('EMAIL_IDEMPOTENCY_KEY_INVALID', 'Email idempotency key is invalid.', 400);
  return { to, subject, text, ...(html ? { html } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) };
}

function formatSender(credentials: EmailConnectionCredentials): string {
  return credentials.fromName
    ? `"${credentials.fromName.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}" <${credentials.fromEmail}>`
    : credentials.fromEmail;
}

async function createPinnedSmtpTransport(
  credentials: ParsedSmtpCredentials,
  options: SmtpValidationOptions,
): Promise<MailTransport> {
  // Vale ao conectar e em todo envio; a empresa não manda e-mail em nome do domínio de outra.
  const { username, fromEmail } = credentials;
  if (!await smtpSenderAllowed({ username, fromEmail, scope: options.scope, resolveTxt: options.resolveTxt })) {
    const proof = options.scope && senderProofRecord({ ...options.scope, domain: emailDomain(fromEmail) ?? "" });
    throw new IntegrationConnectionError(
      "SMTP_SENDER_DOMAIN_NOT_VERIFIED",
      "O remetente precisa ser do mesmo domínio da conta SMTP, ou de um domínio seu com SPF e DMARC válidos"
        + (proof ? ` e o registro TXT ${proof.name} com o valor ${proof.value}.` : "."),
      400,
    );
  }
  const addresses = await resolvePublicAddresses(
    credentials.host,
    options.resolve ?? defaultResolver,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const selected = addresses[0];
  if (!selected) throw smtpUnsafe();
  const create = options.createTransport
    ?? ((transportOptions: Record<string, unknown>) =>
      nodemailer.createTransport(transportOptions) as Transporter);
  return create({
    host: selected.address,
    port: Number(credentials.port),
    secure: credentials.secure === "true",
    requireTLS: credentials.secure !== "true",
    auth: {
      user: credentials.username,
      pass: credentials.password,
    },
    tls: {
      servername: credentials.host,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
    connectionTimeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    greetingTimeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    socketTimeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

async function runSmtpOperation<T>(
  transport: MailTransport,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
  sending = false,
): Promise<T> {
  if (signal?.aborted) {
    transport.close();
    throw smtpTimeout();
  }
  const abort = (): void => transport.close();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await operation();
  } catch (error) {
    if (signal?.aborted) throw smtpTimeout(error);
    if (sending && !smtpSurelyNotSent(error)) {
      throw new IntegrationConnectionError(
        "SMTP_DELIVERY_UNCERTAIN",
        "SMTP connection failed before the server confirmed the message.",
        504,
        { cause: error },
      );
    }
    throw new IntegrationConnectionError(
      "SMTP_REQUEST_REJECTED",
      "SMTP server rejected the operation.",
      400,
      { cause: error },
    );
  } finally {
    signal?.removeEventListener("abort", abort);
    transport.close();
  }
}

/** Erros do nodemailer que acontecem antes de a mensagem ser entregue ao servidor. */
const SMTP_NOT_SENT_CODES: ReadonlySet<unknown> = new Set(["EAUTH", "EENVELOPE", "EDNS", "ETLS", "EREQUIRETLS"]);
const SMTP_NOT_SENT_TIMEOUTS: ReadonlySet<unknown> = new Set(["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"]);

/**
 * FIX-F6-W5: o servidor com certeza NÃO aceitou a mensagem? Só quando ele respondeu recusando (4xx/5xx) ou quando a falha é de
 * antes do envio (nome, conexão, TLS, senha, envelope). Conexão que cai ou tempo que esgota sem resposta é dúvida: a mensagem
 * pode ter sido aceita, e quem chama não pode registrar "não saiu".
 */
function smtpSurelyNotSent(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return (typeof error.responseCode === "number" && error.responseCode >= 400)
    || SMTP_NOT_SENT_CODES.has(error.code) || SMTP_NOT_SENT_TIMEOUTS.has(error.timeoutType) || error.syscall === "connect";
}

async function resolvePublicAddresses(
  hostname: string,
  resolver: DnsResolver,
  timeoutMs: number,
): Promise<readonly DnsAddress[]> {
  let addresses: readonly DnsAddress[];
  try {
    addresses = await Promise.race([
      resolver(hostname),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(smtpTimeout()), timeoutMs);
        timer.unref();
      }),
    ]);
  } catch (error) {
    if (error instanceof IntegrationConnectionError) throw error;
    throw new IntegrationConnectionError(
      "SMTP_HOST_UNREACHABLE",
      "SMTP host could not be resolved.",
      400,
      { cause: error },
    );
  }
  if (
    addresses.length === 0
    || addresses.some(({ address, family }) =>
      !isPublicAddress(address, family))
  ) {
    throw smtpUnsafe();
  }
  return addresses;
}

async function defaultResolver(hostname: string): Promise<readonly DnsAddress[]> {
  if (isIP(hostname)) {
    return [{ address: hostname, family: isIP(hostname) as AddressFamily }];
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  return addresses.flatMap(({ address, family }) =>
    family === 4 || family === 6 ? [{ address, family }] : []);
}

function smtpHostname(value?: string): string {
  const hostname = value?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  if (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
    || (!HOST_PATTERN.test(hostname) && isIP(hostname) === 0)
  ) {
    throw smtpUnsafe();
  }
  return hostname;
}

function isPublicAddress(address: string, family: AddressFamily): boolean {
  if (isIP(address) !== family) return false;
  // Lista própria (mais estrita: recusa 64:ff9b::/96 e 2002::/16 inteiros) e a regra comum de
  // ip-address-policy.ts, que cobre IPv4 embutido em IPv6 (::ffff:0:a.b.c.d, ::a.b.c.d).
  return !blockedAddresses.check(address, family === 4 ? "ipv4" : "ipv6") && isPublicIpAddress(address);
}

async function resendRequest(
  fetcher: typeof fetch,
  timeoutMs: number,
  apiKey: string,
  path: string,
  init: RequestInit,
  callerSignal?: AbortSignal,
  allowRestrictedKey = false,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timeout])
    : timeout;
  let response: Response;
  try {
    response = await fetcher(new URL(path, RESEND_API_ORIGIN), {
      ...init,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
        "user-agent": "DZ23-Resend/1.0",
        ...init.headers,
      },
      redirect: "error",
      signal,
    });
  } catch (error) {
    throw new IntegrationConnectionError(
      timeout.aborted ? "RESEND_REQUEST_TIMEOUT" : "RESEND_UNREACHABLE",
      timeout.aborted
        ? "Resend request timed out."
        : "Resend could not be reached.",
      timeout.aborted ? 504 : 502,
      { cause: error },
    );
  }
  const payload = await readLimitedJson(response);
  if (
    allowRestrictedKey
    && response.status === 401
    && isRecord(payload)
    && payload.name === "restricted_api_key"
  ) {
    return payload;
  }
  if (!response.ok) {
    throw new IntegrationConnectionError(
      response.status === 401
        ? "RESEND_CREDENTIAL_REJECTED"
        : response.status === 403
          ? "RESEND_PERMISSION_DENIED"
        : response.status === 429
          ? "RESEND_RATE_LIMITED"
          : "RESEND_REQUEST_REJECTED",
      "Resend rejected the API request.",
      response.status === 401 || response.status === 403
        ? 400
        : response.status === 429
          ? 429
          : 502,
    );
  }
  return payload;
}

async function readLimitedJson(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw responseTooLarge();
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw responseTooLarge();
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new IntegrationConnectionError(
      "RESEND_RESPONSE_INVALID",
      "Resend returned malformed JSON.",
      502,
      { cause: error },
    );
  }
}

function responseId(value: unknown, code: string): string {
  if (!isRecord(value) || typeof value.id !== "string") {
    throw new IntegrationConnectionError(code, "Email provider returned an invalid response.", 502);
  }
  const id = value.id.trim();
  if (id.length < 1 || id.length > 998) {
    throw new IntegrationConnectionError(code, "Email provider returned an invalid response.", 502);
  }
  return id;
}

function email(value: string | undefined, label: string): string {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized.length > 254 || !EMAIL_PATTERN.test(normalized)) {
    throw new IntegrationConnectionError(
      "EMAIL_INPUT_INVALID",
      `Email ${label} address is invalid.`,
      400,
    );
  }
  return normalized;
}

function optionalSenderName(value: string | undefined): { fromName?: string } {
  if (value === undefined) return {};
  return { fromName: cleanHeader(value, "Email sender name", 200) };
}

function cleanHeader(value: string, label: string, maxLength: number): string {
  const normalized = value.trim();
  if (
    normalized.length < 1
    || normalized.length > maxLength
    || hasControlCharacter(normalized)
  ) {
    throw new IntegrationConnectionError(
      "EMAIL_INPUT_INVALID",
      `${label} is invalid.`,
      400,
    );
  }
  return normalized;
}

function boundedBody(value: string, label: string, maxBytes: number): string {
  const normalized = value.trim();
  if (
    normalized.length < 1
    || Buffer.byteLength(normalized, "utf8") > maxBytes
    || normalized.includes("\u0000")
  ) {
    throw new IntegrationConnectionError(
      "EMAIL_INPUT_INVALID",
      `${label} is invalid.`,
      400,
    );
  }
  return normalized;
}

function boundedCredential(
  value: string | undefined,
  label: string,
  minLength: number,
  maxLength: number,
): string {
  const normalized = value?.trim() ?? "";
  if (
    normalized.length < minLength
    || normalized.length > maxLength
    || hasUnsafeCredentialCharacter(normalized)
  ) {
    throw credentialInvalid("smtp", `${label} is invalid.`);
  }
  return normalized;
}

function credentialInvalid(provider: "resend" | "smtp", message: string): IntegrationConnectionError {
  return new IntegrationConnectionError(
    `${provider.toUpperCase()}_CREDENTIAL_INVALID`,
    message,
    400,
  );
}

function connectionRequired(provider: "resend" | "smtp"): IntegrationConnectionError {
  return new IntegrationConnectionError(
    `${provider.toUpperCase()}_CONNECTION_REQUIRED`,
    `Connect ${provider === "smtp" ? "SMTP" : "Resend"} for this company before sending email.`,
    409,
  );
}

function smtpUnsafe(): IntegrationConnectionError {
  return new IntegrationConnectionError(
    "SMTP_HOST_UNSAFE",
    "SMTP host must resolve exclusively to public network addresses.",
    400,
  );
}

function smtpTimeout(cause?: unknown): IntegrationConnectionError {
  return new IntegrationConnectionError(
    "SMTP_REQUEST_TIMEOUT",
    "SMTP request timed out.",
    504,
    cause ? { cause } : undefined,
  );
}

function responseTooLarge(): IntegrationConnectionError {
  return new IntegrationConnectionError(
    "RESEND_RESPONSE_TOO_LARGE",
    "Resend response exceeded the allowed size.",
    502,
  );
}

function errorCode(error: unknown, provider: "resend" | "smtp"): string {
  return error instanceof IntegrationConnectionError
    ? error.code
    : `${provider.toUpperCase()}_OPERATION_FAILED`;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });
}

function hasUnsafeCredentialCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code === 0 || code === 10 || code === 13;
  });
}
