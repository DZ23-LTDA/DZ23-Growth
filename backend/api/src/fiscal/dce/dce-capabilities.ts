/**
 * F4-M4: o papel de quem assina a DC-e só vale se o `open_notas_br` confirmar que a empresa pode emitir naquele papel
 * (Manual DC-e Anexo III: marketplace, emissão própria e transportadora; REQ-F4-111; ONB-181 — `/v2/capacidades` diz o
 * papel por empresa). Sem confirmação: 409 `FISCAL_CAPABILITY_UNAVAILABLE` "credenciamento da DC-e pendente", com o passo
 * do credenciamento do papel. Nada é enviado.
 *
 * A porta é pequena de propósito: o adaptador do provedor (D3b/D5) é quem lê `/v2/capacidades`; aqui só o formato que o
 * DZ23 espera (`papeis` no item `dce`) e o padrão seguro enquanto o provedor não informa (credenciamento pendente).
 */

import { capabilityErrorCode } from '../providers/capability-error-code.js';
import { DCE_CREDENTIAL_STEPS, DCE_EMITTER_ROLES, DceError } from './dce.types.js';

import type { DceScope } from './dce-data.js';
import type { DceEmitterRole } from './dce.types.js';

export interface DceRoleCapabilities {
  /** Papéis em que a empresa pode emitir DC-e neste estabelecimento; `null` = o provedor não informou (pendente). */
  rolesFor(scope: DceScope, establishmentId: string): Promise<readonly DceEmitterRole[] | null>;
}

/** Padrão enquanto o provedor não informa os papéis: nenhum papel credenciado. */
export const pendingDceRoleCapabilities: DceRoleCapabilities = { rolesFor: async () => null };

export function staticDceRoleCapabilities(roles: readonly DceEmitterRole[]): DceRoleCapabilities {
  return { rolesFor: async () => [...roles] };
}

const ROLE_ALIASES: Readonly<Record<string, DceEmitterRole>> = Object.freeze({
  marketplace: 'marketplace', transportadora: 'transportadora', proprio: 'proprio', emissao_propria: 'proprio',
});

/**
 * Lê os papéis do item `dce` de `/v2/capacidades` (campo `papeis`: lista de `marketplace`, `transportadora` e
 * `emissao_propria` ou `proprio`). Campo ausente ou fora da forma = `null` (o provedor não informou). Nome de papel
 * desconhecido é ignorado.
 */
export function dceRolesFromCapabilitiesItem(item: unknown): DceEmitterRole[] | null {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
  const roles = (item as { papeis?: unknown }).papeis;
  if (!Array.isArray(roles)) return null;
  const found = new Set<DceEmitterRole>();
  for (const role of roles) {
    const mapped = typeof role === 'string' ? ROLE_ALIASES[role] : undefined;
    if (mapped) found.add(mapped);
  }
  return DCE_EMITTER_ROLES.filter((role) => found.has(role));
}

/** O que a porta precisa do roteador de emissores (`FiscalProviderRouter.forIssue`): o emissor do modelo e o contexto dele. */
export interface DceEmitterRouter {
  forIssue(scope: DceScope, input: { type: 'dce'; establishmentId: string; cityIbge: null }): Promise<{ providerId: string; client: unknown; context: unknown }>;
}

interface LiveCapabilitiesReader {
  loadCapabilities(context: unknown): Promise<{ dceRoles?: readonly string[] | null }>;
}

const readsLiveCapabilities = (client: unknown): client is LiveCapabilitiesReader =>
  typeof client === 'object' && client !== null && typeof (client as { loadCapabilities?: unknown }).loadCapabilities === 'function';

/**
 * F4-M9 (achado no navegador): os papéis credenciados lidos do emissor do modelo `dce` no estabelecimento — o `open_notas_br`
 * diz em `/v2/capacidades` (ONB-181). Falha fechada: outro emissor, roteador que recusa, emissor fora do ar ou item sem a lista
 * = `null` (credenciamento pendente; nada é enviado).
 */
export function liveDceRoleCapabilities(router: DceEmitterRouter, log: { warn?(payload: { code: string; type: 'dce' }): void } = {}): DceRoleCapabilities {
  return {
    async rolesFor(scope, establishmentId) {
      try {
        const route = await router.forIssue(scope, { type: 'dce', establishmentId, cityIbge: null });
        if (route.providerId !== 'open_notas_br' || !readsLiveCapabilities(route.client)) return null;
        const live = await route.client.loadCapabilities(route.context);
        return live.dceRoles ? dceRolesFromCapabilitiesItem({ papeis: [...live.dceRoles] }) : null;
      } catch (error) {
        // FIX-O15 (item 6 da auditoria): o resultado continua "pendente", mas o log separa emissor fora do ar de papel pendente
        // (só o código do erro: sem corpo, sem credencial).
        log.warn?.({ code: capabilityErrorCode(error), type: 'dce' });
        return null;
      }
    },
  };
}

/** `true` credenciado; `false` o provedor informou e o papel não está; `null` o provedor não informou. */
export async function dceRoleStatus(capabilities: DceRoleCapabilities, scope: DceScope, establishmentId: string, role: DceEmitterRole): Promise<boolean | null> {
  const roles = await capabilities.rolesFor(scope, establishmentId);
  if (roles === null) return null;
  return roles.includes(role);
}

export async function assertDceRoleCredentialed(capabilities: DceRoleCapabilities, scope: DceScope, establishmentId: string, role: DceEmitterRole): Promise<void> {
  if ((await dceRoleStatus(capabilities, scope, establishmentId, role)) === true) return;
  const step = DCE_CREDENTIAL_STEPS[role];
  throw new DceError('FISCAL_CAPABILITY_UNAVAILABLE', `Credenciamento da DC-e pendente: o emissor ainda não confirmou que esta empresa pode emitir a DC-e `
    + `no papel "${role}". Passo a passo (Manual DC-e, Anexo III): ${step} Nada foi enviado.`, { role, step });
}
