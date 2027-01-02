/**
 * F4-D5 (adendo DEC-69, REQ-F4-100/004/031/033): roteador de provedores fiscais POR DOCUMENTO (modelo + estabelecimento
 * + perfil fiscal do estabelecimento).
 *
 * Regras:
 *   - o `open_notas_br` é o emissor PADRÃO de todos os modelos com motor;
 *   - a Focus NFe (PONTE, F4-FOCUS-PONTE) só é escolhida quando (a) o perfil do estabelecimento tem
 *     `fiscalProviderOverride = 'focus_nfe'` (C2; ligado só com `fiscal_setup.approve` + prévia + confirmação do dono) e o
 *     modelo está na lista `fiscalProviderModels` (`null` = todos os modelos), (b) o modelo está em
 *     `capabilities().documentTypes` da Focus e (c) a conexão da Focus da empresa está validada; modelo fora da lista segue
 *     no `open_notas_br` — trocar é só configuração (versão nova do perfil), sem reescrever nada;
 *   - NUNCA troca sozinho: erro, falta de conexão ou falta de capacidade do provedor escolhido viram recusa clara
 *     (409), jamais a nota indo para o outro provedor (sem failover automático);
 *   - consulta, cancelamento e eventos vão SEMPRE ao provedor e ao ambiente que emitiram (`forDocument`), mesmo depois
 *     de a reserva mudar;
 *   - ambiente: provedor em modo simulador → `simulacao`; serviço real → o `emissionEnvironment` do perfil (padrão
 *     `homologacao`; produção só depois de `fiscal_setup.approve` com confirmação, I5/C2);
 *   - credencial por empresa (`integration_connections`, cifrada), decifrada só para a chamada e só do provedor
 *     escolhido; o roteador nunca emite, consulta nem verifica saúde.
 *
 * Interface: a mesma `FiscalProviderResolver` da D4 (`fiscal/issuance/fiscal-document.types.ts`), estruturalmente — a
 * D4 recebe este roteador por injeção (`registerFiscalDocumentRoutes(app, { providers })` e
 * `useFiscalRecheckProviders(() => router)` no worker).
 */
import { DOCUMENT_KINDS } from './fiscal-provider.port.js';
import { NFSE_MUNICIPAL_SEM_EMISSOR, ProviderError } from './provider-errors.js';

import type { EmitterDeclaration } from './capability-error-code.js';
import type {
  DocumentKind,
  FiscalEnvironment,
  FiscalProviderClientV2,
  FiscalProviderId,
  ProviderContext,
  ProviderCredential,
} from './fiscal-provider.port.js';

export type FiscalRoutingScope = { tenantId: string; companyId: string };

/** Provedores montados no servidor (`registry.ts`). `null` = desligado neste ambiente. */
export interface FiscalProviderSource {
  get(id: FiscalProviderId): FiscalProviderClientV2 | null;
  /** O adaptador fala com o simulador local (sem valor fiscal)? */
  isSimulator(id: FiscalProviderId): boolean;
}

/** Conexão da empresa com o provedor (integration_connections). `null` = sem conexão validada (status `connected`). */
export interface FiscalProviderConnections {
  credential(scope: FiscalRoutingScope, providerId: FiscalProviderId): Promise<ProviderCredential | null>;
}

export interface FiscalRoutingEstablishment {
  id: string;
  cnpj: string;
  active: boolean;
  /** R27-B0: UF do cadastro (o open_notas_br a exige na inutilização). */
  uf?: string | null;
}

export interface FiscalRoutingEstablishments {
  find(scope: FiscalRoutingScope, establishmentId: string): Promise<FiscalRoutingEstablishment | null>;
}

/** O que o roteador lê do perfil fiscal do estabelecimento (C2), na data de hoje do estabelecimento. */
export interface FiscalRoutingProfile {
  fiscalProviderOverride: 'focus_nfe' | null;
  /** F4-FOCUS-PONTE: modelos que vão à reserva (`null`/ausente = todos). */
  fiscalProviderModels?: readonly DocumentKind[] | null;
  emissionEnvironment: 'homologacao' | 'producao';
}

export interface FiscalRoutingProfiles {
  /** `null` = estabelecimento sem perfil (vale o padrão: open_notas_br em homologação). */
  current(scope: FiscalRoutingScope, establishmentId: string): Promise<FiscalRoutingProfile | null>;
  /** Os perfis de hoje de vários estabelecimentos já lidos, numa leitura só (quem não tem perfil fica de fora). */
  currentOf?(scope: FiscalRoutingScope, establishments: ReadonlyArray<{ id: string; timeZone: string }>): Promise<Map<string, FiscalRoutingProfile>>;
}

export interface FiscalProviderRouterDeps {
  providers: FiscalProviderSource;
  connections: FiscalProviderConnections;
  establishments: FiscalRoutingEstablishments;
  profiles: FiscalRoutingProfiles;
  /**
   * FIX-O9 (item 10): RNTRC do transportador no cadastro do ESTABELECIMENTO (`transport/carrier-settings.ts`). Na Focus, ele
   * vence o RNTRC da conexão (cadastro antigo, global da empresa), que continua valendo quando o estabelecimento não tem.
   * FIX-O10 (3): lido só nos modelos de transporte (`CARRIER_RNTRC_KINDS`); erro na leitura propaga (falha fechada).
   */
  carrier?: { rntrc(scope: FiscalRoutingScope, establishmentId: string): Promise<string | null> };
}

export interface ResolvedFiscalProviderRoute {
  client: FiscalProviderClientV2;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  /** Contexto da chamada (credencial decifrada só para ela). */
  context: ProviderContext;
}

export interface FiscalProviderRouter {
  forIssue(scope: FiscalRoutingScope, input: { type: DocumentKind; establishmentId: string; cityIbge: string | null }): Promise<ResolvedFiscalProviderRoute>;
  /** Consulta, cancelamento e eventos: SEMPRE o provedor e o ambiente que emitiram. */
  forDocument(
    scope: FiscalRoutingScope,
    doc: { providerId: FiscalProviderId; environment: FiscalEnvironment; establishmentId: string; type: DocumentKind },
  ): Promise<ResolvedFiscalProviderRoute>;
}

export const DEFAULT_ROUTING_PROFILE: FiscalRoutingProfile = Object.freeze({ fiscalProviderOverride: null, fiscalProviderModels: null, emissionEnvironment: 'homologacao' });

const PROVIDER_LABEL: Readonly<Record<FiscalProviderId, string>> = Object.freeze({
  open_notas_br: 'emissor fiscal',
  focus_nfe: 'Focus NFe (ponte)',
});

/**
 * Provedor escolhido pelo perfil para o modelo (DEC-69 + F4-FOCUS-PONTE). Puro: sem conexão nem capacidade (o roteador
 * confere depois). Sem modelo: o provedor da reserva para todos os modelos.
 */
export function chooseFiscalProvider(profile: FiscalRoutingProfile | null, type?: DocumentKind): FiscalProviderId {
  if (profile?.fiscalProviderOverride !== 'focus_nfe') return 'open_notas_br';
  const models = profile.fiscalProviderModels ?? null;
  return models === null || type === undefined || models.includes(type) ? 'focus_nfe' : 'open_notas_br';
}

/** FIX-O10 (3): modelos de transporte, os únicos com o RNTRC do transportador (CT-e, CT-e OS, CT-e Simplificado e MDF-e). */
export const CARRIER_RNTRC_KINDS: ReadonlySet<DocumentKind> = new Set<DocumentKind>(['cte', 'cteos', 'cte_simplificado', 'mdfe']);

/** FIX-O10 (5): qual emissor o roteador vai escolher para o modelo no estabelecimento (sem conexão nem credencial). */
export interface FiscalEmitterChoice {
  providerFor(scope: FiscalRoutingScope, establishmentId: string, type: DocumentKind): Promise<FiscalProviderId>;
  /**
   * FIX-O11: a conexão da Focus da empresa traz o RNTRC do transportador (a reserva do `withCarrier` quando o estabelecimento
   * não tem cadastro)? Só sim/não: o número não sai do roteador. Ausente = não se sabe (o portão não conta com ela).
   */
  focusConnectionHasRntrc?(scope: FiscalRoutingScope): Promise<boolean>;
  /**
   * FIX-O15 (R-F4-31; ONB-T29): o open_notas_br declara, nas capacidades dele, ter o RNTRC deste estabelecimento no cofre?
   * Só sim/não, lido na hora (`liveOpenNotasRntrc`); FIX-O16: leitura que falha = `EMITTER_UNAVAILABLE` (o portão bloqueia com
   * mensagem própria). Ausente = a montagem não sabe perguntar (testes).
   */
  openNotasRntrcConfigured?(scope: FiscalRoutingScope, establishmentId: string, type: DocumentKind): Promise<EmitterDeclaration>;
}

/**
 * A MESMA escolha do roteador (`chooseFiscalProvider` sobre o perfil de hoje do estabelecimento). Com as conexões do conjunto
 * montado na subida (`app.fiscalProviders.connections`), diz também se a conexão da Focus tem RNTRC (FIX-O11).
 */
export function emitterChoiceFromProfiles(
  profiles: FiscalRoutingProfiles, connections?: FiscalProviderConnections,
  openNotasRntrc?: (scope: FiscalRoutingScope, establishmentId: string, type: DocumentKind) => Promise<EmitterDeclaration>,
): FiscalEmitterChoice {
  return {
    providerFor: async (scope, establishmentId, type) => chooseFiscalProvider(await profiles.current(scope, establishmentId), type),
    ...(openNotasRntrc ? { openNotasRntrcConfigured: openNotasRntrc } : {}),
    ...(connections
      ? { focusConnectionHasRntrc: async (scope: FiscalRoutingScope) => Boolean((await connections.credential(scope, 'focus_nfe'))?.registrations?.rntrc) }
      : {}),
  };
}

function notConnected(providerId: FiscalProviderId, what: 'emitir' | 'consultar'): ProviderError {
  const message = providerId === 'open_notas_br'
    ? `A emissão de notas está pronta, aguardando a conexão do emissor fiscal. Conecte o emissor em Configurações fiscais${what === 'consultar' ? ' para consultar esta nota' : ''}. Nada foi enviado.`
      + (what === 'emitir' ? ' Enquanto isso, a Focus NFe pode servir de ponte para este modelo (escolha em Configurações fiscais, com confirmação).' : '')
    : `A Focus NFe (ponte) está escolhida para este modelo, mas a conexão da Focus NFe desta empresa não está validada. Conecte a Focus NFe em Configurações fiscais ou tire o modelo da ponte${what === 'consultar' ? ' (a nota emitida na Focus só é consultada na Focus)' : ''}. Nada foi enviado.`;
  return new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', { message });
}

function switchedOff(providerId: FiscalProviderId): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
    message: `O ${PROVIDER_LABEL[providerId]} está desligado neste servidor. Nada foi enviado; peça ao administrador para ligar o emissor.`,
  });
}

function establishmentRejected(): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_REJECTED', {
    message: 'Estabelecimento não encontrado ou desativado nesta empresa. Nada foi enviado; confira o estabelecimento em Configurações fiscais.',
  });
}

function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === 'string' && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

export function createFiscalProviderRouter(deps: FiscalProviderRouterDeps): FiscalProviderRouter {
  const context = (scope: FiscalRoutingScope, establishment: FiscalRoutingEstablishment, environment: FiscalEnvironment, credential: ProviderCredential): ProviderContext => ({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    establishmentId: establishment.id,
    emitterCnpj: establishment.cnpj,
    ...(establishment.uf ? { emitterUf: establishment.uf } : {}),
    environment,
    credential,
  });
  // FIX-O9 (item 10): a Focus põe o RNTRC do emitente no corpo; o do cadastro do estabelecimento vence o da conexão.
  // R27-B0: o contrato publicado do open_notas_br também recebe o RNTRC no pedido: o do cadastro vai na credencial dos dois emissores.
  // FIX-O10 (3): só os modelos de transporte leem o cadastro (NF-e, NFC-e, NFS-e etc. não dependem dele); erro na leitura
  // PROPAGA (falha fechada): nunca emitir CT-e/MDF-e com o RNTRC da conexão porque o do estabelecimento não pôde ser lido.
  // FIX-O11: o portão do CT-e/MDF-e (`rntrcSatisfied`) mede a Focus por esta MESMA ordem (cadastro, depois a conexão).
  const withCarrier = async (
    scope: FiscalRoutingScope, type: DocumentKind, establishmentId: string, credential: ProviderCredential,
  ): Promise<ProviderCredential> => {
    if (!deps.carrier || !CARRIER_RNTRC_KINDS.has(type)) return credential;
    const rntrc = await deps.carrier.rntrc(scope, establishmentId);
    return rntrc ? { ...credential, registrations: { ...(credential.registrations ?? {}), rntrc } } : credential;
  };

  return {
    async forIssue(scope, input) {
      if (!isDocumentKind(input.type)) {
        throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
          message: `O modelo "${String(input.type)}" não tem emissor no DZ23. Nada foi enviado.`,
        });
      }
      const establishment = await deps.establishments.find(scope, input.establishmentId);
      if (!establishment || !establishment.active) throw establishmentRejected();
      const profile = (await deps.profiles.current(scope, establishment.id)) ?? DEFAULT_ROUTING_PROFILE;
      const providerId = chooseFiscalProvider(profile, input.type);
      const client = deps.providers.get(providerId);
      if (!client) throw switchedOff(providerId);
      if (!client.capabilities().documentTypes.includes(input.type)) {
        throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
          message: providerId === 'focus_nfe'
            ? `A ${PROVIDER_LABEL.focus_nfe} não emite o modelo "${input.type}": ele só sai pelo emissor fiscal. Nada foi enviado; em Configurações fiscais, tire este modelo da lista da Focus NFe (ou desligue a ponte) para emiti-lo pelo emissor fiscal.`
            : input.type === 'nfse' ? NFSE_MUNICIPAL_SEM_EMISSOR
            : `O ${PROVIDER_LABEL.open_notas_br} não oferece o modelo "${input.type}" para esta empresa. Nada foi enviado.`,
        });
      }
      const credential = await deps.connections.credential(scope, providerId);
      if (!credential) throw notConnected(providerId, 'emitir');
      const environment: FiscalEnvironment = deps.providers.isSimulator(providerId) ? 'simulacao' : profile.emissionEnvironment;
      return { client, providerId, environment, context: context(scope, establishment, environment, await withCarrier(scope, input.type, establishment.id, credential)) };
    },

    async forDocument(scope, doc) {
      const client = deps.providers.get(doc.providerId);
      if (!client) throw switchedOff(doc.providerId);
      // A nota é consultada no mesmo "mundo" em que nasceu: simulação só no simulador, real só no serviço real.
      const simulator = deps.providers.isSimulator(doc.providerId);
      if ((doc.environment === 'simulacao') !== simulator) {
        throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
          message: doc.environment === 'simulacao'
            ? 'Esta nota foi emitida no simulador (sem valor fiscal) e o simulador não está ligado neste servidor. Nada foi consultado.'
            : `Esta nota foi emitida em ${doc.environment} e o ${PROVIDER_LABEL[doc.providerId]} deste servidor está no simulador. Nada foi consultado.`,
        });
      }
      const establishment = await deps.establishments.find(scope, doc.establishmentId);
      if (!establishment) throw establishmentRejected();
      const credential = await deps.connections.credential(scope, doc.providerId);
      if (!credential) throw notConnected(doc.providerId, 'consultar');
      return {
        client, providerId: doc.providerId, environment: doc.environment,
        context: context(scope, establishment, doc.environment, await withCarrier(scope, doc.type, establishment.id, credential)),
      };
    },
  };
}
