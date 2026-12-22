/**
 * F3-FIX10 (pendência de backend da F3-MENU-RAMO): ids dos módulos do menu que a empresa pode FIXAR no menu principal
 * (company_settings.menu_pinned, migração 20261203001804). Fonte única para o servidor validar; o front
 * (src/app/modules/types.ts, `ModuleId`) deve ter os mesmos ids — módulo novo no registro entra aqui também.
 */
export const MENU_MODULE_IDS = [
  'inicio', 'atendimento', 'tarefas', 'agenda', 'clientes', 'vendas', 'produtos', 'estoque', 'caixa', 'compras',
  'financeiro', 'bancos', 'conciliacao', 'cobrancas', 'fluxo-dre', 'pagamentos', 'notas', 'documentos', 'contratos', 'fornecedores', 'ordens-servico', 'comissoes', 'funil',
  'relatorios', 'sofia', 'aprovacoes', 'configuracoes',
] as const;
export type MenuModuleId = (typeof MENU_MODULE_IDS)[number];

/** Teto de itens fixados (o banco recusa mais de 25: company_settings_menu_pinned_check). */
export const MENU_PINNED_MAX = 25;

/** Formato de um id (o mesmo do CHECK do banco). */
export const MENU_MODULE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/u;

const KNOWN: ReadonlySet<string> = new Set(MENU_MODULE_IDS);

export function isMenuModuleId(value: unknown): value is MenuModuleId {
  return typeof value === 'string' && KNOWN.has(value);
}

/** Sem repetidos, na ordem recebida, só ids conhecidos (o que o servidor lê do banco passa por aqui também). */
export function normalizeMenuPinned(values: readonly unknown[]): MenuModuleId[] {
  const seen = new Set<MenuModuleId>();
  for (const value of values) if (isMenuModuleId(value)) seen.add(value);
  return [...seen].slice(0, MENU_PINNED_MAX);
}
