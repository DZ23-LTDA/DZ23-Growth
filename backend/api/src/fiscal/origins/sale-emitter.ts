/**
 * R27 (REV-B6, achados 2 e 8): o emissor escolhido aceita a nota desta venda? Perguntado ANTES de confirmar e cobrar, com o mesmo roteador da
 * emissão. Só responde o que já se sabe sem montar a nota: emissor ligado, modelo que ele faz e o que ele declara para 2027. O resto continua
 * conferido na emissão. Não deu para perguntar = não confirma sozinho: a pessoa fica sabendo e decide.
 */
import { ProviderError } from '../providers/provider-errors.js';
import { NFSE_SEM_CLASSIFICACAO } from '../providers/open-notas/v2/contrato/nfse.js';
import { usesCsosn } from '../providers/translation/dz23-document.js';

import type { SaleFiscalBlockReason } from '../../sales/sale-price.port.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalProviderRouter } from '../providers/router.js';
import type { OriginDocumentType } from './origin.types.js';

export interface SaleEmitterQuestion {
  model: OriginDocumentType;
  establishmentId: string;
  /** Código do regime tributário do perfil na data do fato. */
  crt: string;
  /** Dia em que a nota sai (AAAA-MM-DD). */
  issuedOn: string;
}

export interface SaleEmitterAnswer {
  /** `null` = nenhum emissor atende. */
  providerId: FiscalProviderId | null;
  /** Ambiente em que a nota sairia; `null` = nenhum emissor atende. */
  environment: FiscalEnvironment | null;
  /** `null` = nada que impeça. */
  reason: SaleFiscalBlockReason | null;
}

export interface SaleEmitterPort { ask(scope: FiscalScope, question: SaleEmitterQuestion): Promise<SaleEmitterAnswer> }

interface Declares { loadCapabilities(context: unknown): Promise<{ nfeSemPisCofinsDesde: string | null; nfseComConteudoFiscal: boolean }> }
const declares = (client: unknown): client is Declares => typeof (client as Partial<Declares> | null)?.loadCapabilities === 'function';

const OTHER_SYSTEM = 'Se confirmar mesmo assim, a venda é cobrada e a nota precisa sair por outro sistema autorizado. Na dúvida, fale com o seu contador.';
const reason = (code: string, model: string, message: string, nextStep: string): SaleFiscalBlockReason => ({ code, model, message, nextStep });

function refusedRoute(error: ProviderError, model: string): SaleFiscalBlockReason {
  if (error.code === 'FISCAL_PROVIDER_NOT_CONNECTED') {
    return reason(error.code, model, 'A nota desta venda não vai sair: o emissor de notas da empresa não está ligado.', `Ligue o emissor em Configurações fiscais. ${OTHER_SYSTEM}`);
  }
  if (error.code === 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE') {
    return reason(error.code, model, 'A nota desta venda não vai sair: o emissor da empresa não faz este tipo de nota.', OTHER_SYSTEM);
  }
  return unconfirmed(model);
}

const unconfirmed = (model: string) => reason('FISCAL_EMITTER_UNCONFIRMED', model, 'Não deu para confirmar agora se o emissor aceita a nota desta venda.',
  `Espere alguns minutos e tente de novo. ${OTHER_SYSTEM}`);

/** `router` é lido na hora: na subida da API as vendas são registradas antes dos emissores. */
export function liveSaleEmitter(router: () => Pick<FiscalProviderRouter, 'forIssue'>): SaleEmitterPort {
  return {
    async ask(scope, { model, establishmentId, crt, issuedOn }) {
      let providerId: FiscalProviderId | null = null;
      let environment: FiscalEnvironment | null = null;
      try {
        const route = await router().forIssue(scope, { type: model, establishmentId, cityIbge: null });
        ({ providerId, environment } = route);
        if (providerId !== 'open_notas_br') return { providerId, environment, reason: null };
        if (model === 'nfse_nacional') {
          const ready = declares(route.client) && (await route.client.loadCapabilities(route.context)).nfseComConteudoFiscal;
          return { providerId, environment, reason: ready ? null : reason('FISCAL_EMITTER_NOT_READY', model, `A nota de serviço desta venda não vai sair pelo DZ23: ${NFSE_SEM_CLASSIFICACAO}.`,
            'Se confirmar mesmo assim, a venda é cobrada e a nota precisa ser emitida no site nacional da NFS-e (nfse.gov.br). Na dúvida, fale com o seu contador.') };
        }
        // Simples e MEI mandam o CST da regra, zerado; o regime normal só tem nota se o emissor aceitar a NF-e sem PIS e COFINS.
        if (model !== 'nfe' || usesCsosn(crt)) return { providerId, environment, reason: null };
        const since = declares(route.client) ? (await route.client.loadCapabilities(route.context)).nfeSemPisCofinsDesde : null;
        return { providerId, environment, reason: since !== null && since <= issuedOn ? null : reason('FISCAL_EMITTER_NOT_READY', model,
          'A nota desta venda não vai sair: o PIS e a COFINS acabaram, e o emissor de notas ainda não informou que aceita a nota sem eles.', OTHER_SYSTEM) };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        return { providerId, environment, reason: refusedRoute(error, model) };
      }
    },
  };
}