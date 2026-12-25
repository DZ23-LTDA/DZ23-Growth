import { menuEntries } from "../../src/app/modules/registry";
import { FISCAL_SETUP_PATH, fiscalDocumentPath } from "../../src/features/fiscal/paths";
import { F5_SEED_SERVICE_ORDER_ID } from "./f5-seed";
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
  /** Caminho absoluto, sem a consulta ("/dashboard/vendas"). É o que a URL da página tem de ter depois de abrir. */
  path: string;
  /**
   * F5-J1: endereço para abrir a tela: o `path` e, nas abas de Compras, Estoque, Caixa e Relatórios, a consulta `?aba=`. Igual ao `path` nas
   * demais. Quem abre a rota usa `url`; quem confere o endereço de chegada compara o `pathname` com `path`.
   */
  url: string;
  /** "menu" quando vem do registro; "extra" para as telas acrescentadas aqui. */
  origin: "menu" | "extra";
}

/**
 * F5-J1: as abas de Compras, Estoque e Caixa (valor de `?aba=`, na ordem da tela). O menu não ganha item novo por causa delas
 * (DEC-63); cada aba é uma tela com `aba` na URL. A lista é conferida contra as abas de verdade em `src/test/e2e-main-routes.test.ts`:
 * aba nova sem entrada aqui falha lá. Arquivo sem importar as telas de propósito (ver `f5-seed.ts`).
 */
export const F5_PURCHASE_TAB_IDS = ["pedidos", "cotacoes", "recebimentos", "notas", "devolucoes"] as const;
export const F5_INVENTORY_TAB_IDS = ["saldos", "movimentos", "lotes", "transferencias", "reservas", "inventario", "producao", "indicadores"] as const;
export const F5_POS_TAB_IDS = ["venda", "vendas", "turno", "pendencias", "cartoes", "fiscal", "avancado", "terminais"] as const;

/** F6-J1: as abas de Relatórios e um relatório aberto de cada domínio da Biblioteca (o item do menu continua um só, DEC-63). */
export const F6_REPORT_TAB_IDS = ["visao-geral", "biblioteca", "meus-relatorios", "visoes-salvas", "exportacoes", "envios"] as const;
export const F6_OPEN_REPORT_KEYS = ["dre_gerencial", "fluxo_caixa", "vendas", "indicadores", "compras", "estoque", "cmv", "contratos", "resumo_operacional"] as const;

const tabRoutes = (prefix: string, label: string, path: string, tabs: readonly string[]): MainRoute[] =>
  tabs.map((tab) => ({ id: `${prefix}-${tab}`, label: `${label} › ${tab}`, path, url: `${path}?aba=${tab}`, origin: "extra" as const }));

const openReportRoutes = (keys: readonly string[]): MainRoute[] => keys.map((key) => ({
  id: `relatorio-${key}`, label: `Relatórios › ${key}`, path: "/dashboard/relatorios", url: `/dashboard/relatorios?aba=biblioteca&relatorio=${key}`, origin: "extra" as const,
}));

const extra = (route: Omit<MainRoute, "url" | "origin">): MainRoute => ({ ...route, url: route.path, origin: "extra" });

const EXTRA_ROUTES: readonly MainRoute[] = [
  extra({ id: "usuarios-e-perfis", label: "Usuários e perfis", path: ACCESS_PROFILES_PATH }),
  extra({ id: "auditoria", label: "Auditoria", path: AUDIT_PATH }),
  extra({ id: "onboarding", label: "Onboarding", path: "/onboarding" }),
  extra({ id: "venda-nova", label: "Nova venda", path: "/dashboard/vendas/novo" }),
  extra({ id: "config-vendas", label: "Configurações › Vendas", path: SALES_SETTINGS_PATH }),
  extra({ id: "importar-dados", label: "Importar dados", path: IMPORT_DATA_PATH }),
  extra({ id: "privacidade-titulares", label: "Pedidos de titulares", path: PRIVACY_REQUESTS_PATH }),
  // F3-J1: as cinco telas do financeiro (Contas bancárias, Conciliação, Cobranças, Fluxo e DRE, Pagamentos em lote) vêm do menu
  // (`menuEntries()`); aqui entra a página pública da cobrança, que não está no menu (o token é o mesmo de `PUBLIC_CHARGE_TOKEN` em owner-session.ts, que a API simulada atende).
  extra({ id: "cobranca-publica", label: "Cobrança (página pública do cliente)", path: "/cobranca/cobranca-publica-de-teste-0123456789-abcdef" }),
  // F4-J1: o fiscal. A lista (`/dashboard/fiscal`) vem do menu (id "notas"); aqui entram o detalhe de uma nota do seed da API simulada
  // (`FISCAL_SEED_DOCUMENT_ID`) e as Configurações fiscais, que ficam dentro de Configurações. Reforma Tributária, recebidas, transporte,
  // NFCom, NFGás e DC-e são abas da própria lista (`?aba=`) e só aparecem para o ramo que usa (DEC-63), então não são rotas à parte.
  extra({ id: "nota-fiscal-detalhe", label: "Nota fiscal (detalhe)", path: fiscalDocumentPath(FISCAL_SEED_DOCUMENT_ID) }),
  extra({ id: "config-fiscal", label: "Configurações › Fiscal", path: FISCAL_SETUP_PATH }),
  // F5-J1: compras, estoque, caixa, ordens de serviço e agenda. As cinco telas (e a lista de OS e a Agenda) vêm do menu; entram aqui cada aba
  // de Compras, Estoque e Caixa (`?aba=`), o detalhe de uma OS do seed da API simulada (`F5_SEED_SERVICE_ORDER_ID`) e as três
  // Configurações da F5 (depósitos, caixa e agenda), que ficam dentro de Configurações e não são item de menu (DEC-63).
  ...tabRoutes("compras", "Compras", "/dashboard/compras", F5_PURCHASE_TAB_IDS),
  ...tabRoutes("estoque", "Estoque", "/dashboard/estoque", F5_INVENTORY_TAB_IDS),
  ...tabRoutes("caixa", "Caixa", "/dashboard/caixa", F5_POS_TAB_IDS),
  extra({ id: "os-detalhe", label: "Ordem de serviço (detalhe)", path: `/dashboard/ordens-de-servico/${F5_SEED_SERVICE_ORDER_ID}` }),
  extra({ id: "config-estoque", label: "Configurações › Estoque", path: "/dashboard/configuracoes/estoque" }),
  extra({ id: "config-caixa", label: "Configurações › Caixa", path: "/dashboard/configuracoes/caixa" }),
  extra({ id: "config-agenda", label: "Configurações › Agenda", path: "/dashboard/configuracoes/agenda" }),
  // F6-J1: cada aba de Relatórios e um relatório aberto de cada domínio, com o seed de `f6-fixtures.ts`.
  ...tabRoutes("relatorios", "Relatórios", "/dashboard/relatorios", F6_REPORT_TAB_IDS),
  ...openReportRoutes(F6_OPEN_REPORT_KEYS),
];

/** Todas as rotas principais, sem repetição de endereço (`url`), na ordem do menu e depois as extras. */
export function mainRoutes(): MainRoute[] {
  const fromMenu: MainRoute[] = menuEntries().map((entry) => ({
    id: entry.id,
    label: entry.label,
    path: entry.path,
    url: entry.path,
    origin: "menu",
  }));
  const seen = new Set<string>();
  return [...fromMenu, ...EXTRA_ROUTES].filter((route) => {
    if (seen.has(route.url)) return false;
    seen.add(route.url);
    return true;
  });
}

/** Só os caminhos (sem a consulta das abas e sem repetir), para quem precisa de uma lista simples (scripts, I3). */
export function mainRoutePaths(): string[] {
  return [...new Set(mainRoutes().map((route) => route.path))];
}
