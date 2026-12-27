import type { ApiKeyPermission, DeveloperEnvironment } from "@/types/developer";

/** Nome que a pessoa lê; o valor enviado ao servidor não muda. */
export const ENVIRONMENT_NAME: Record<DeveloperEnvironment, string> = { production: "Dados reais", sandbox: "Teste" };

export const ALL_PERMISSIONS: ApiKeyPermission[] = [
  "contacts:read",
  "contacts:write",
  "products:read",
  "products:write",
  "deals:read",
  "deals:write",
  "invoices:read",
  "invoices:write",
  "whatsapp:send",
  "webhooks:manage",
  "modules:read",
  "reports:read",
  "gym:checkin",
  "sofia:message",
];
