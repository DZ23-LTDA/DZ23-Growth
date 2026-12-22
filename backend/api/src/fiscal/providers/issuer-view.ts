/**
 * F4-SRV-TELAS (D): descreve, SEM emitir, qual emissor e em que ambiente a nota de um modelo sairia no estabelecimento —
 * a mesma escolha do roteador da D5 (`chooseFiscalProvider` sobre o perfil vigente, ponte da Focus por modelo) e o mesmo
 * ambiente (simulador → `simulacao`; serviço real → o do perfil). Não decifra credencial nem fala com o emissor: a conexão
 * da empresa continua conferida na emissão (409 FISCAL_PROVIDER_NOT_CONNECTED com a próxima ação).
 */

import { NFSE_MUNICIPAL_SEM_EMISSOR } from './provider-errors.js';
import { DEFAULT_ROUTING_PROFILE, chooseFiscalProvider } from './router.js';

import type { DocumentKind, FiscalEnvironment, FiscalProviderId } from './fiscal-provider.port.js';
import type { FiscalProviderSource, FiscalRoutingProfiles, FiscalRoutingScope } from './router.js';

export interface FiscalIssuerView {
  id: FiscalProviderId;
  label: string;
  environment: FiscalEnvironment;
  simulated: boolean;
  /** Ligado neste servidor e oferece o modelo. */
  available: boolean;
  /** O que fazer quando não está disponível; null quando está. */
  message: string | null;
}

export const FISCAL_ISSUER_LABEL: Readonly<Record<FiscalProviderId, string>> = Object.freeze({
  open_notas_br: 'Emissor fiscal (open_notas_br)',
  focus_nfe: 'Focus NFe (ponte)',
});

export function createFiscalIssuerDescriber(deps: { providers: FiscalProviderSource; profiles: FiscalRoutingProfiles }) {
  return async (scope: FiscalRoutingScope, input: { type: DocumentKind; establishmentId: string }): Promise<FiscalIssuerView> => {
    const profile = (await deps.profiles.current(scope, input.establishmentId)) ?? DEFAULT_ROUTING_PROFILE;
    const id = chooseFiscalProvider(profile, input.type);
    const client = deps.providers.get(id);
    const simulated = client !== null && deps.providers.isSimulator(id);
    const environment: FiscalEnvironment = simulated ? 'simulacao' : profile.emissionEnvironment;
    if (!client) {
      return { id, label: FISCAL_ISSUER_LABEL[id], environment, simulated, available: false,
        message: `O ${FISCAL_ISSUER_LABEL[id]} está desligado neste servidor. Nada será enviado; peça ao administrador para ligar o emissor.` };
    }
    if (!client.capabilities().documentTypes.includes(input.type)) {
      return { id, label: FISCAL_ISSUER_LABEL[id], environment, simulated, available: false,
        message: id === 'open_notas_br' && input.type === 'nfse' ? NFSE_MUNICIPAL_SEM_EMISSOR
          : `O ${FISCAL_ISSUER_LABEL[id]} não emite este modelo. Em Configurações fiscais, ajuste o emissor deste modelo.` };
    }
    return { id, label: FISCAL_ISSUER_LABEL[id], environment, simulated, available: true, message: null };
  };
}
