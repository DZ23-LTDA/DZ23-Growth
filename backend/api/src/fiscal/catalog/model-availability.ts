/**
 * F4-M7 (DEC-69, REQ-F4-114 e REQ-F4-115): quais modelos de documento fiscal a empresa vê e pode emitir.
 *
 * O catálogo dos 15 modelos é um só (`backend/shared/src/fiscal-document-models.ts`, D1b); aqui só se junta a ele
 *   - o que o emissor ligado diz que faz (`ProviderCapabilities`, lido do registro de provedores da D5);
 *   - o lugar de cada modelo no ramo e no subtipo da empresa (`modelsForBranch`).
 *
 * Regras:
 *   - NF3e, NFAg, BP-e e GTV-e são "sem motor": nunca emitíveis, nunca numa aba, nunca com capacidade. O emissor não
 *     tem voz nisso (mesmo que listasse o modelo, ele continua "ainda não disponível");
 *   - o ramo só decide o que fica à vista (DEC-63): modelo com motor fora do ramo continua emitível, com lugar "outros";
 *   - sem emissor ligado, o modelo com motor fica "emissor_desligado" (a aba aparece; a emissão responde com clareza).
 *
 * Só funções puras (sem relógio, rede ou banco), mais o `assertModelHasEngine`, que é a mesma recusa 409 do serviço de
 * emissão da D4 (`FiscalIssuanceError`), para a rota e o serviço falarem a mesma coisa.
 */
import {
  FISCAL_DOCUMENT_MODELS,
  FISCAL_MODEL_INFO,
  hasEngine,
  isFiscalDocumentModel,
  modelsForBranch,
} from '../../../../shared/src/fiscal-document-models.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';

import type { BusinessBranch, BusinessSubtype } from '../../../../shared/src/business-branch.js';
import type { FiscalDocumentModel, FiscalIssuableModel } from '../../../../shared/src/fiscal-document-models.js';
import type { ModelCapabilities, ProviderCapabilities, ProviderEventKind } from '../providers/fiscal-provider.port.js';

/** Recusa 409 `FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE` para modelo sem motor; 400 `FISCAL_DOCUMENT_TYPE_INVALID` para o que nem é modelo. */
export function assertModelHasEngine(model: FiscalDocumentModel): void {
  if (!isFiscalDocumentModel(model)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', undefined, { type: String(model) });
  if (!hasEngine(model)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE', undefined, { type: model });
}

export const MODEL_AVAILABILITIES = ['disponivel', 'emissor_desligado', 'emissor_sem_o_modelo', 'ainda_nao_disponivel'] as const;
export type ModelAvailability = (typeof MODEL_AVAILABILITIES)[number];

/** Lugar do modelo para a empresa: principal e "mais" vêm do ramo; "outros" = emitível, mas fora do ramo; null = sem motor. */
export type ModelPlacement = 'principal' | 'mais' | 'outros';

export interface FiscalModelAvailability {
  model: FiscalDocumentModel;
  label: string;
  engine: 'open_notas_br' | 'sem_motor';
  availability: ModelAvailability;
  /** Pode ser emitido agora (tem motor, o emissor está ligado e oferece o modelo). Nunca é verdade para modelo sem motor. */
  emittable: boolean;
  placement: ModelPlacement | null;
  /** Lido do emissor ligado; null quando o modelo é sem motor, o emissor está desligado ou não oferece o modelo. */
  capabilities: ModelCapabilities | null;
  /** Frase para a pessoa ler quando o modelo não está disponível; null quando está. */
  message: string | null;
}

export interface DescribeFiscalModelsInput {
  branch: BusinessBranch | null;
  subtype: BusinessSubtype | null;
  /** Capacidades do emissor ligado (open_notas_br); null = emissor desligado neste servidor. */
  capabilities: ProviderCapabilities | null;
}

const NOT_YET = 'Ainda não disponível no DZ23 (arquitetura pronta, sem emissor). Nenhuma nota deste modelo pode ser emitida.';
const PROVIDER_OFF = 'O emissor fiscal está desligado neste servidor. Nada é enviado; peça ao administrador para ligar o emissor.';
const PROVIDER_WITHOUT_MODEL = 'O emissor fiscal não oferece este modelo para esta empresa. Nada é enviado.';

/**
 * F4-SRV-TELAS (C4): o que a tela pode oferecer na nota deste modelo, lido das capacidades do emissor que atende o modelo.
 * `eventXml` = o emissor registra eventos neste modelo (o XML de cada evento é guardado pelo DZ23, G1). Sem capacidade
 * (emissor desligado ou sem o modelo): tudo falso.
 */
export interface FiscalModelActions {
  cancel: boolean;
  correctionLetter: boolean;
  voidNumbers: boolean;
  pdf: boolean;
  eventXml: boolean;
  /**
   * F4-E4: a nota deste modelo pode ser DEVOLVIDA (NF-e e NFC-e: a devolução sai em NF-e finalidade 4, então vale a
   * capacidade da NF-e no emissor que atende NF-e).
   */
  returnNote: boolean;
  /** F4-E4: a nota deste modelo pode receber NF-e COMPLEMENTAR (só NF-e; finalidade 2). */
  complementary: boolean;
  /** FIX-O9 (item 12): comprovante de entrega (110180) do CT-e e do CT-e Simplificado, se o emissor oferece. */
  deliveryProof: boolean;
  /** FIX-O9 (item 12): cancelar o comprovante de entrega (110181), se o emissor oferece (a Focus não documenta). */
  cancelDeliveryProof: boolean;
  /** FIX-O9 (item 12): encerrar o MDF-e (110112). */
  close: boolean;
  /** FIX-O9 (item 12): incluir condutor no MDF-e (110114). */
  includeDriver: boolean;
  /** FIX-O9 (item 12): incluir DF-e no MDF-e (110115). */
  includeDfe: boolean;
}

const DELIVERY_PROOF_MODELS: ReadonlySet<string> = new Set(['cte', 'cte_simplificado']);

/**
 * `returnCapabilities` = capacidades da NF-e no emissor que a atende (a devolução e a complementar saem em NF-e); sem elas,
 * as duas ações ficam falsas.
 */
export function modelActions(capabilities: ModelCapabilities | null, model?: string, returnCapabilities?: ModelCapabilities | null): FiscalModelActions {
  const finalities = returnCapabilities?.finalities ?? [];
  const returnNote = capabilities !== null && (model === 'nfe' || model === 'nfce') && finalities.includes('devolucao');
  const complementary = capabilities !== null && model === 'nfe' && finalities.includes('complementar');
  if (!capabilities) {
    return { cancel: false, correctionLetter: false, voidNumbers: false, pdf: false, eventXml: false, returnNote: false, complementary: false,
      deliveryProof: false, cancelDeliveryProof: false, close: false, includeDriver: false, includeDfe: false };
  }
  // FIX-O9 (item 12): eventos do transporte só no modelo que os tem (o emissor diz se oferece), para a tela não adivinhar.
  const event = (kind: ProviderEventKind, applies: boolean) => applies && capabilities.events.includes(kind);
  const proofModel = model === undefined || DELIVERY_PROOF_MODELS.has(model);
  const mdfe = model === undefined || model === 'mdfe';
  return {
    cancel: capabilities.events.includes('cancelamento'),
    correctionLetter: capabilities.events.includes('carta_correcao'),
    voidNumbers: capabilities.voidNumbers.available,
    pdf: capabilities.pdf,
    eventXml: capabilities.events.length > 0,
    returnNote,
    complementary,
    deliveryProof: event('comprovante_entrega', proofModel),
    cancelDeliveryProof: event('cancelamento_comprovante_entrega', proofModel),
    close: event('encerramento', mdfe),
    includeDriver: event('inclusao_condutor', mdfe),
    includeDfe: event('inclusao_dfe', mdfe),
  };
}

export function describeFiscalModels(input: DescribeFiscalModelsInput): FiscalModelAvailability[] {
  const { primary, more } = modelsForBranch(input.branch, input.subtype);
  const placementOf = (model: FiscalIssuableModel): ModelPlacement => (primary.includes(model) ? 'principal' : more.includes(model) ? 'mais' : 'outros');
  return FISCAL_DOCUMENT_MODELS.map((model): FiscalModelAvailability => {
    const info = FISCAL_MODEL_INFO[model];
    if (!hasEngine(model)) {
      return { model, label: info.label, engine: 'sem_motor', availability: 'ainda_nao_disponivel', emittable: false, placement: null, capabilities: null, message: NOT_YET };
    }
    const issuable = model as FiscalIssuableModel;
    const placement = placementOf(issuable);
    if (input.capabilities === null) {
      return { model, label: info.label, engine: 'open_notas_br', availability: 'emissor_desligado', emittable: false, placement, capabilities: null, message: PROVIDER_OFF };
    }
    const offered = (input.capabilities.documentTypes as readonly string[]).includes(model);
    if (!offered) {
      return { model, label: info.label, engine: 'open_notas_br', availability: 'emissor_sem_o_modelo', emittable: false, placement, capabilities: null, message: PROVIDER_WITHOUT_MODEL };
    }
    const own = (input.capabilities.byModel as Partial<Record<string, ModelCapabilities>>)[model];
    return {
      model, label: info.label, engine: 'open_notas_br', availability: 'disponivel', emittable: true, placement,
      capabilities: own ? structuredClone(own) : null, message: null,
    };
  });
}
