import type { ApiKeyPermission } from "@/types/developer";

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
