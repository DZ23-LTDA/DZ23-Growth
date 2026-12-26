import type { WorkspaceRecordData } from './workspace-records.types.js';

/**
 * FIX-J2 (J2-D3 e J2-D10): favoritos, recentes e preferências do menu são da PESSOA dentro da empresa. Antes havia um registro por
 * empresa: a vendedora via o atalho que a dona abriu, uma sobrescrevia os favoritos da outra e quem só lê nem conseguia guardar os seus.
 *
 * - Registro da pessoa: `recordType = workspace_layout_pessoa`, com `userId`. Só estas rotas o leem ou gravam; as listas de registros o
 *   deixam de fora (`notPersonalLayout` no repositório).
 * - Registro antigo, da empresa (`workspace_layout`): continua guardando o cadastro inicial (`initialOnboarding`), que é da EMPRESA: todos
 *   leem, só quem grava dados da empresa o muda. Os atalhos dele só valem para uma pessoa, e só enquanto ela não tem o seu registro.
 * - De quem eram os atalhos antigos: da pessoa que criou o registro E foi a última a gravar. Só aí dá para saber. Os RECENTES antigos não
 *   passam para ninguém: outra pessoa pode ter gravado no meio, sem rastro, e a lista se refaz sozinha com o uso.
 */
export const COMPANY_LAYOUT_TYPE = 'workspace_layout';
export const PERSONAL_LAYOUT_TYPE = 'workspace_layout_pessoa';

const MAX_FAVORITES = 200;
const MAX_RECENTS = 50;

export type WorkspaceLayout = {
  favorites: WorkspaceRecordData[];
  recents: WorkspaceRecordData[];
  preferences: Record<string, unknown>;
};

export type StoredLayout = { data: WorkspaceRecordData; createdBy: string | null; updatedBy: string | null };

const DEFAULT_PREFERENCES: Readonly<Record<string, unknown>> = Object.freeze({
  showFavorites: true, showRecents: true, recentsLimit: 8, favoritesCollapsed: false, recentsCollapsed: false,
});

const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
/** Atalho é um objeto com caminho; o cadastro inicial gravava ids de módulo (texto) no lugar, que nunca foram atalhos. */
const shortcutsOf = (value: unknown, limit: number): WorkspaceRecordData[] =>
  (Array.isArray(value) ? value.filter((item): item is WorkspaceRecordData => typeof objectOf(item).path === 'string').slice(0, limit) : []);

function withoutOnboarding(preferences: unknown): Record<string, unknown> {
  const { initialOnboarding: _company, ...own } = objectOf(preferences);
  return own;
}

/** De quem são os atalhos do registro antigo, quando dá para saber. `atalhosDe` guarda a resposta antes de outra pessoa mudar o cadastro inicial. */
function legacyOwner(company: StoredLayout | undefined): string | null {
  if (!company) return null;
  if (company.data.atalhosDe !== undefined) return typeof company.data.atalhosDe === 'string' ? company.data.atalhosDe : null;
  return company.createdBy !== null && company.createdBy === company.updatedBy ? company.createdBy : null;
}

/** O que esta pessoa vê: o registro dela; sem ele, o que comprovadamente era dela no registro antigo; e o cadastro inicial da empresa. */
export function layoutForPerson(userId: string, personal: StoredLayout | undefined, company: StoredLayout | undefined): WorkspaceLayout {
  const companyLayout = objectOf(company?.data.layout);
  const initialOnboarding = objectOf(companyLayout.preferences).initialOnboarding;
  const hers = legacyOwner(company) === userId;
  const own = personal ? objectOf(personal.data.layout) : hers ? { ...companyLayout, recents: [] } : {};
  return {
    favorites: shortcutsOf(own.favorites, MAX_FAVORITES),
    recents: shortcutsOf(own.recents, MAX_RECENTS),
    preferences: { ...DEFAULT_PREFERENCES, ...withoutOnboarding(own.preferences), ...(initialOnboarding === undefined ? {} : { initialOnboarding }) },
  };
}

/** Dados pessoais (LGPD): só o que é desta pessoa — sem o cadastro inicial da empresa nem os valores padrão. `undefined` = nada guardado dela. */
export function personalLayoutExport(userId: string, personal: StoredLayout | undefined, company: StoredLayout | undefined): WorkspaceLayout | undefined {
  if (!personal && legacyOwner(company) !== userId) return undefined;
  const own = personal ? objectOf(personal.data.layout) : { ...objectOf(company?.data.layout), recents: [] };
  return { favorites: shortcutsOf(own.favorites, MAX_FAVORITES), recents: shortcutsOf(own.recents, MAX_RECENTS), preferences: withoutOnboarding(own.preferences) };
}

/** O registro antigo da empresa sem os atalhos de quem saiu; `undefined` quando não se sabe se eram dela (aí já não valem para ninguém). */
export function companyLayoutWithoutOwner(userId: string, company: StoredLayout | undefined): WorkspaceRecordData | undefined {
  if (!company || legacyOwner(company) !== userId) return undefined;
  const { initialOnboarding } = objectOf(objectOf(company.data.layout).preferences);
  return { recordType: COMPANY_LAYOUT_TYPE, atalhosDe: null, layout: { favorites: [], recents: [], preferences: initialOnboarding === undefined ? {} : { initialOnboarding } } };
}

/** O registro da pessoa depois da mudança: nunca leva o cadastro inicial, que é da empresa. */
export function personalLayoutData(userId: string, current: WorkspaceLayout, patch: Partial<WorkspaceLayout>): WorkspaceRecordData {
  return {
    recordType: PERSONAL_LAYOUT_TYPE,
    userId,
    layout: {
      favorites: shortcutsOf(patch.favorites ?? current.favorites, MAX_FAVORITES),
      recents: shortcutsOf(patch.recents ?? current.recents, MAX_RECENTS),
      preferences: { ...withoutOnboarding(current.preferences), ...withoutOnboarding(patch.preferences) },
    },
  };
}

/** O registro da empresa com o cadastro inicial novo; `undefined` quando nada muda nele. */
export function companyLayoutWithOnboarding(company: StoredLayout | undefined, patch: Partial<WorkspaceLayout>): WorkspaceRecordData | undefined {
  const next = objectOf(patch.preferences).initialOnboarding;
  if (next === undefined) return undefined;
  const layout = objectOf(company?.data.layout);
  const preferences = objectOf(layout.preferences);
  if (JSON.stringify(preferences.initialOnboarding) === JSON.stringify(next)) return undefined;
  return { recordType: COMPANY_LAYOUT_TYPE, atalhosDe: legacyOwner(company), layout: { ...layout, preferences: { ...preferences, initialOnboarding: next } } };
}