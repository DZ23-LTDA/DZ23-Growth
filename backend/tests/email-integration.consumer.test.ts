import { describe, expect, it, vi } from "vitest";

import {
  EmailIntegrationConsumer,
  validateResendCredentials,
  validateSmtpCredentials,
  type DnsResolver,
} from "../api/src/integration-connections/email-integration.consumer.js";
import type {
  IntegrationActorContext,
  IntegrationConnectionService,
} from "../api/src/integration-connections/index.js";

const context: IntegrationActorContext = {
  tenantId: "tenant_1",
  companyId: "company_1",
  actorId: "user_1",
};
const resendCredentials = {
  apiKey: "re_1234567890abcdefghijklmnop",
  fromEmail: "contato@dz23.com.br",
  fromName: "DZ23",
};
const smtpCredentials = {
  host: "smtp.example.com",
  port: "587",
  secure: "false",
  username: "mailer@example.com",
  password: "customer-smtp-secret",
  fromEmail: "contato@example.com",
  fromName: "Empresa Cliente",
};

function json(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function connections(
  provider: "resend" | "smtp",
  credentials: Readonly<Record<string, string>> | null,
): IntegrationConnectionService {
  return {
    resolveRuntimeCredentialSet: vi.fn(async (_context, requested) =>
      requested === provider && credentials ? { credentials } : undefined),
    recordRuntimeOperation: vi.fn(async () => undefined),
  } as unknown as IntegrationConnectionService;
}

const publicDns: DnsResolver = vi.fn(async () => [
  { address: "93.184.216.34", family: 4 as const },
]);

describe("email credential validation", () => {
  it("validates Resend against its official API without exposing the key", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ data: [] }));
    await expect(
      validateResendCredentials(resendCredentials, { fetch: fetcher }),
    ).resolves.toEqual({ label: "contato@dz23.com.br" });

    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      "https://api.resend.com/api-keys",
    );
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: expect.objectContaining({
        authorization: `Bearer ${resendCredentials.apiKey}`,
      }),
    });

    const error = await validateResendCredentials(resendCredentials, {
      fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(
        json({ message: `invalid ${resendCredentials.apiKey}` }, { status: 401 }),
      ),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "RESEND_CREDENTIAL_REJECTED" });
    expect(JSON.stringify(error)).not.toContain(resendCredentials.apiKey);
  });

  it("accepts a valid Resend sending-only key without requiring full account access", async () => {
    await expect(
      validateResendCredentials(resendCredentials, {
        fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(
          json(
            {
              name: "restricted_api_key",
              message: "This API key is restricted to only send emails.",
            },
            { status: 401 },
          ),
        ),
      }),
    ).resolves.toEqual({ label: resendCredentials.fromEmail });
  });

  it("pins SMTP to a resolved public IP and verifies TLS authentication", async () => {
    const verify = vi.fn(async () => true);
    const close = vi.fn();
    const createTransport = vi.fn(() => ({
      verify,
      sendMail: vi.fn(),
      close,
    }));
    await expect(
      validateSmtpCredentials(smtpCredentials, {
        resolve: publicDns,
        createTransport,
      }),
    ).resolves.toEqual({ label: smtpCredentials.fromEmail });

    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "93.184.216.34",
        port: 587,
        secure: false,
        requireTLS: true,
        auth: {
          user: smtpCredentials.username,
          pass: smtpCredentials.password,
        },
        tls: expect.objectContaining({
          servername: smtpCredentials.host,
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
        }),
      }),
    );
    expect(verify).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    "127.0.0.1",
    "10.0.0.5",
    "169.254.169.254",
    "192.168.1.10",
    "203.0.113.5",
    "::1",
    "::ffff:127.0.0.1",
    "fd00::1",
    // F0-B6: mesma regra de ip-address-policy.ts (CGNAT e IPv4 embutido em IPv6).
    "100.64.1.1",
    "::ffff:a00:1",
    "::ffff:0:a00:1",
    "::a00:1",
    "64:ff9b::a00:1",
    "2002:c0a8:101::1",
  ])("blocks SMTP DNS resolution to non-public address %s", async (address) => {
    const family = address.includes(":") ? 6 as const : 4 as const;
    const createTransport = vi.fn();
    await expect(
      validateSmtpCredentials(smtpCredentials, {
        resolve: async () => [{ address, family }],
        createTransport,
      }),
    ).rejects.toMatchObject({ code: "SMTP_HOST_UNSAFE", statusCode: 400 });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("blocks mixed public/private DNS answers to prevent rebinding", async () => {
    await expect(
      validateSmtpCredentials(smtpCredentials, {
        resolve: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
        createTransport: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "SMTP_HOST_UNSAFE" });
  });
});

describe("EmailIntegrationConsumer", () => {
  const message = {
    to: "cliente@example.com",
    subject: "Pedido confirmado",
    text: "Seu pedido foi confirmado.",
    html: "<p>Seu pedido foi confirmado.</p>",
  };

  const smtpFailure = (service: ReturnType<typeof connections>, fields: Record<string, unknown>) => new EmailIntegrationConsumer({
    connections: service,
    resolve: publicDns,
    createTransport: () => ({ verify: vi.fn(), sendMail: async () => { throw Object.assign(new Error("falha SINTETICO"), fields); }, close: vi.fn() }),
  }).sendSmtpEmail(context, message);

  it("sends through Resend and records a safe operation result", async () => {
    const service = connections("resend", resendCredentials);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      json({ id: "email_123" }),
    );
    const consumer = new EmailIntegrationConsumer({
      connections: service,
      fetch: fetcher,
    });

    await expect(consumer.sendResendEmail(context, { ...message, idempotencyKey: 'controlled-email-0001' })).resolves.toEqual({
      id: "email_123",
      accepted: true,
      provider: "resend",
    });
    const request = fetcher.mock.calls[0]?.[1];
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      "https://api.resend.com/emails",
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      from: '"DZ23" <contato@dz23.com.br>',
      to: ["cliente@example.com"],
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
    expect(new Headers(request?.headers).get('idempotency-key')).toBe('controlled-email-0001');
    expect(service.recordRuntimeOperation).toHaveBeenCalledWith(
      context,
      "resend",
      "send_email",
      "success",
    );
  });

  it("sends through pinned SMTP and only reports provider acceptance", async () => {
    const service = connections("smtp", smtpCredentials);
    const sendMail = vi.fn(async () => ({
      messageId: "<message-1@example.com>",
      accepted: ["cliente@example.com"],
      rejected: [],
    }));
    const close = vi.fn();
    const consumer = new EmailIntegrationConsumer({
      connections: service,
      resolve: publicDns,
      createTransport: vi.fn(() => ({
        verify: vi.fn(),
        sendMail,
        close,
      })),
    });

    await expect(consumer.sendSmtpEmail(context, message)).resolves.toEqual({
      id: "<message-1@example.com>",
      accepted: true,
      provider: "smtp",
    });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: '"Empresa Cliente" <contato@example.com>',
      to: "cliente@example.com",
      disableFileAccess: true,
      disableUrlAccess: true,
    }));
    expect(close).toHaveBeenCalledOnce();
    expect(service.recordRuntimeOperation).toHaveBeenCalledWith(
      context,
      "smtp",
      "send_email",
      "success",
    );
  });

  it("fails closed without a connection and audits provider failures", async () => {
    const absent = connections("resend", null);
    await expect(
      new EmailIntegrationConsumer({ connections: absent }).sendResendEmail(
        context,
        message,
      ),
    ).rejects.toMatchObject({
      code: "RESEND_CONNECTION_REQUIRED",
      statusCode: 409,
    });
    expect(absent.recordRuntimeOperation).toHaveBeenCalledWith(
      context,
      "resend",
      "send_email",
      "failure",
      "RESEND_CONNECTION_REQUIRED",
    );

    const rejected = connections("smtp", smtpCredentials);
    await expect(
      new EmailIntegrationConsumer({
        connections: rejected,
        resolve: publicDns,
        createTransport: () => ({
          verify: vi.fn(),
          sendMail: vi.fn(async () => ({
            messageId: "message-2",
            accepted: [],
            rejected: ["cliente@example.com"],
          })),
          close: vi.fn(),
        }),
      }).sendSmtpEmail(context, message),
    ).rejects.toMatchObject({ code: "SMTP_RECIPIENT_REJECTED" });
    expect(rejected.recordRuntimeOperation).toHaveBeenCalledWith(
      context,
      "smtp",
      "send_email",
      "failure",
      "SMTP_RECIPIENT_REJECTED",
    );
  });

  // FIX-F6-W5: o servidor pode ter aceitado a mensagem antes de a conexão cair; dizer "recusado" faria o registro mentir.
  it.each([
    ["tempo esgotado depois de conectar", { code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT", command: "CONN" }],
    ["conexão fechada sem resposta", { code: "ECONNECTION", command: "CONN" }],
    ["conexão derrubada no meio", { code: "ESOCKET", originalCode: "ECONNRESET", syscall: "read", command: "CONN" }],
    ["erro sem código", {}],
  ])("SMTP: %s → dúvida (504), nunca recusa", async (_name, fields) => {
    const service = connections("smtp", smtpCredentials);
    await expect(smtpFailure(service, fields)).rejects.toMatchObject({ code: "SMTP_DELIVERY_UNCERTAIN", statusCode: 504 });
    expect(service.recordRuntimeOperation).toHaveBeenCalledWith(context, "smtp", "send_email", "failure", "SMTP_DELIVERY_UNCERTAIN");
  });

  it.each([
    ["mensagem recusada depois do DATA", { code: "EMESSAGE", responseCode: 554, command: "DATA" }],
    ["servidor ocupado", { code: "ECONNECTION", responseCode: 421, command: "CONN" }],
    ["destinatário recusado", { code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }],
    ["senha recusada", { code: "EAUTH", responseCode: 535, command: "AUTH PLAIN" }],
    ["nem conectou: recusada", { code: "ESOCKET", originalCode: "ECONNREFUSED", syscall: "connect", command: "CONN" }],
    ["nem conectou: tempo esgotado", { code: "ETIMEDOUT", timeoutType: "CONNECT_TIMEOUT", command: "CONN" }],
    ["sem saudação", { code: "ETIMEDOUT", timeoutType: "GREETING_TIMEOUT", command: "CONN" }],
    ["TLS falhou", { code: "ETLS", command: "STARTTLS" }],
  ])("SMTP: %s → recusado (400)", async (_name, fields) => {
    await expect(smtpFailure(connections("smtp", smtpCredentials), fields)).rejects.toMatchObject({ code: "SMTP_REQUEST_REJECTED", statusCode: 400 });
  });

  it("SMTP: a conferência da conexão continua 400 no tempo esgotado (nada é enviado)", async () => {
    await expect(validateSmtpCredentials(smtpCredentials, {
      resolve: publicDns,
      createTransport: () => ({ verify: async () => { throw Object.assign(new Error("x"), { code: "ETIMEDOUT", timeoutType: "SOCKET_TIMEOUT" }); }, sendMail: vi.fn(), close: vi.fn() }),
    })).rejects.toMatchObject({ code: "SMTP_REQUEST_REJECTED", statusCode: 400 });
  });

  it("rejects header injection and oversized bodies before sending", async () => {
    const service = connections("resend", resendCredentials);
    const fetcher = vi.fn<typeof fetch>();
    const consumer = new EmailIntegrationConsumer({
      connections: service,
      fetch: fetcher,
    });
    await expect(
      consumer.sendResendEmail(context, {
        ...message,
        subject: "Invoice\r\nBcc: attacker@example.com",
      }),
    ).rejects.toMatchObject({ code: "EMAIL_INPUT_INVALID" });
    await expect(
      consumer.sendResendEmail(context, {
        ...message,
        text: "x".repeat(512 * 1024 + 1),
      }),
    ).rejects.toMatchObject({ code: "EMAIL_INPUT_INVALID" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
