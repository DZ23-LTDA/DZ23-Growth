/**
 * F2-G9 — dados do PDF interno do orçamento, pelo cliente HTTP do app (sessão da empresa ativa):
 *
 *   GET /api/sales/documents/:id          (C4; o servidor confere "só os seus" e devolve 404 a quem não vê)
 *   GET /api/parties/:id                  (B3; nome do cliente — quem não vê clientes não pede: "Cliente")
 *   GET /api/companies/:id/settings       (cabeçalho da empresa — sem permissão: nome da sessão)
 *   GET /api/sales/rules                  (R-F6-73; rodapé do orçamento — aberta a quem vê vendas)
 *
 * Só a leitura do documento é obrigatória; as outras completam o cabeçalho e caem para o padrão em
 * qualquer erro, para que o PDF saia mesmo com perfil restrito (o servidor já filtrou o documento).
 */
import { api } from "@/lib/api";
import { CompanySettingsApiClient } from "@/services/company-settings.service";

import { quotePdfFromSalesDocument, type QuotePdfCompany, type QuotePdfDocument } from "./quote-pdf";
import type { SalesDocument } from "../../../backend/shared/src/sales";

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) return (value as { data: T }).data;
  return value as T;
}

async function optional<T>(load: () => Promise<T>): Promise<T | undefined> {
  try {
    return await load();
  } catch {
    return undefined;
  }
}

export interface QuotePdfSession {
  companyId: string;
  /** Nome da empresa na sessão (quando as configurações não podem ser lidas). */
  companyName: string;
  logoUrl?: string;
  /** O perfil vê clientes (ou fornecedores)? Sem isso o nome não é pedido: o servidor recusaria. */
  canSeeParty: boolean;
}

const LOGO_MAX_BYTES = 2_000_000;

/** Logo da marca: só PNG ou JPEG, até 2 MB; qualquer falha devolve `undefined` (PDF sem logo). */
async function loadLogo(url: string | undefined): Promise<QuotePdfCompany["logo"]> {
  if (!url) return undefined;
  try {
    const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!response.ok) return undefined;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > LOGO_MAX_BYTES) return undefined;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { bytes, format: "png" };
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return { bytes, format: "jpg" };
    return undefined;
  } catch {
    return undefined;
  }
}

export async function loadQuotePdfData(documentId: string, session: QuotePdfSession): Promise<{ document: QuotePdfDocument; company: QuotePdfCompany }> {
  const doc = unwrap<SalesDocument>(await api.get(`/api/sales/documents/${encodeURIComponent(documentId)}`));
  const [party, settings, salesRules, logo] = await Promise.all([
    session.canSeeParty ? optional(async () => unwrap<{ name?: string }>(await api.get(`/api/parties/${encodeURIComponent(doc.partyId)}`))) : undefined,
    optional(() => CompanySettingsApiClient.get(session.companyId)),
    optional(async () => unwrap<{ rules?: { quoteFooter?: string } }>(await api.get("/api/sales/rules"))),
    loadLogo(session.logoUrl),
  ]);
  const name = settings?.tradeName?.trim() || settings?.legalName?.trim() || session.companyName.trim() || "Empresa";
  const footer = salesRules?.rules?.quoteFooter?.trim();
  const company: QuotePdfCompany = {
    name,
    ...(settings?.cnpj ? { document: settings.cnpj } : {}),
    ...(settings?.email ? { email: settings.email } : {}),
    ...(settings?.phone ? { phone: settings.phone } : {}),
    ...(settings?.city ? { city: settings.city } : {}),
    ...(settings?.state ? { state: settings.state } : {}),
    ...(footer ? { footer } : {}),
    ...(logo ? { logo } : {}),
  };
  return { document: quotePdfFromSalesDocument(doc, party?.name?.trim() || "Cliente"), company };
}
