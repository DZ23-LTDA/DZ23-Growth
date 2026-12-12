import { menuEntries } from "../../src/app/modules/registry";
import { FISCAL_SETUP_PATH, fiscalDocumentPath } from "../../src/features/fiscal/paths";
import { FISCAL_SEED_DOCUMENT_ID } from "./fiscal-seed";
import {
  ACCESS_PROFILES_PATH,
  AUDIT_PATH,
  IMPORT_DATA_PATH,
  PRIVACY_REQUESTS_PATH,
  SALES_SETTINGS_PATH,
} from "../../src/pages/settings/settings-navigation";

/**
 * Rotas principais do app de empresa (F1-I2, reaproveitada pela I3).
 *
 * A lista nasce do registro único (`menuEntries()`): item novo no menu entra aqui sozinho. Por cima
 * vêm as telas que não estão no menu lateral mas fazem parte do primeiro dia do dono:
 * Configurações > Usuários e perfis, Configurações > Auditoria e o Onboarding. F2-J1: as telas da F2
 * fora do menu lateral (formulário único de vendas e as três de Configurações) entram também.
 */
export interface MainRoute {
  /** Identificador estável, bom para nome de teste e de arquivo. */
  id: string;
  /** Nome que a pessoa vê no menu. */
  label: string;
  /** Caminho absoluto ("/dashboard/vendas"). */
  path: string;
  /** "menu" quando vem do registro; "extra" para as telas acrescentadas aqui. */
  origin: "menu" | "extra";
}

const EXTRA_ROUTES: readonly MainRoute[] = [
  { id: "usuarios-e-perfis", label: "Usuários e perfis", path: ACCESS_PROFILES_PATH, origin: "extra" },
  { id: "auditoria", label: "Auditoria", path: AUDIT_PATH, origin: "extra" },
  { id: "onboarding", label: "Onboarding", path: "/onboarding", origin: "extra" },
  { id: "venda-nova", label: "Nova venda", path: "/dashboard/vendas/novo", origin: "extra" },
  { id: "config-vendas", label: "Configurações › Vendas", path: SALES_SETTINGS_PATH, origin: "extra" },
  { id: "importar-dados", label: "Importar dados", path: IMPORT_DATA_PATH, origin: "extra" },
  { id: "privacidade-titulares", label: "Pedidos de titulares", path: PRIVACY_REQUESTS_PATH, origin: "extra" },
  // F3-J1: as cinco telas do financeiro (Contas bancárias, Conciliação, Cobranças, Fluxo e DRE, Pagamentos em lote) vêm do menu
  // (`menuEntries()`); aqui entra a página pública da cobrança, que não está no menu (o token é o mesmo de `PUBLIC_CHARGE_TOKEN` em owner-session.ts, que a API simulada atende).
  { id: "cobranca-publica", label: "Cobrança (página pública do cliente)", path: "/cobranca/cobranca-publica-de-teste-0123456789-abcdef", origin: "extra" },
  // F4-J1: o fiscal. A lista (`/dashboard/fiscal`) vem do menu (id "notas"); aqui entram o detalhe de uma nota do seed da API simulada
  // (`FISCAL_SEED_DOCUMENT_ID`) e as Configurações fiscais, que ficam dentro de Configurações. Reforma Tributária, recebidas, transporte,
  // NFCom, NFGás e DC-e são abas da própria lista (`?aba=`) e só aparecem para o ramo que usa (DEC-63), então não são rotas à parte.
  { id: "nota-fiscal-detalhe", label: "Nota fiscal (detalhe)", path: fiscalDocumentPath(FISCAL_SEED_DOCUMENT_ID), origin: "extra" },
  { id: "config-fiscal", label: "Configurações › Fiscal", path: FISCAL_SETUP_PATH, origin: "extra" },
];

/** Todas as rotas principais, sem repetição de caminho, na ordem do menu e depois as extras. */
export function mainRoutes(): MainRoute[] {
  const fromMenu: MainRoute[] = menuEntries().map((entry) => ({
    id: entry.id,
    label: entry.label,
    path: entry.path,
    origin: "menu",
  }));
  const seen = new Set<string>();
  return [...fromMenu, ...EXTRA_ROUTES].filter((route) => {
    if (seen.has(route.path)) return false;
    seen.add(route.path);
    return true;
  });
}

/** Só os caminhos, para quem precisa de uma lista simples (scripts, I3). */
export function mainRoutePaths(): string[] {
  return mainRoutes().map((route) => route.path);
}
