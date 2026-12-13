/**
 * Junção O4 da F4 (D4 + C5 + M1 + M4): despachante ÚNICO de origem e de compositor da emissão v2 (`POST
 * /api/fiscal/v2/documents`). Não repete regra: só junta as peças que cada tarefa entregou.
 *
 *  - Origem: cada `origin.kind` vai ao leitor da tarefa dona (M1: `prestacao_transporte`; M4: `declaracao_conteudo`;
 *    M3: `manifesto`; H1: `venda`, `contrato_ciclo` e `pdv`, com o rascunho por modelo da H1 antes da base da C5); o que não tem leitor próprio vai à origem manual da D4, que responde 409
 *    FISCAL_ORIGIN_KIND_NOT_AVAILABLE para os tipos que ainda não chegaram (`dispatchFiscalOriginReaders`, M4).
 *  - Compositor por modelo: CT-e, CT-e OS e CT-e Simplificado → compositor do transporte (M1, `routeComposerByModel`);
 *    DC-e → compositor da DC-e (M4, `withDceComposer`); MDF-e → compositor do manifesto (M3, `withMdfeComposer`); NFCom e NFGas →
 *    compositores da M5/M6 (`withUtilityComposers`, ciclo do contrato); todo o resto → o compositor tributário da C5.
 *
 * Fica fora de `issuance/index.ts` de propósito: importa `transport/` e `dce/`, que importam tipos da emissão.
 */
import { dispatchFiscalOriginReaders, withDceComposer } from '../dce/index.js';
import { withUtilityComposers } from '../gas/nfgas-composer.js';
import { withMdfeComposer } from '../manifest/mdfe-composer.js';
import { routeComposerByModel } from '../transport/index.js';
import { withOriginDrafts } from '../origins/origin-composer.js';
import { manualFiscalOriginReader } from './manual-origin.js';

import type { OriginDraftDependencies } from '../origins/origin-composer.js';
import type { FiscalDocumentComposer, FiscalOriginKind, FiscalOriginReader } from './fiscal-document.types.js';

export interface FiscalIssuanceRoutingParts {
  /** Leitores por tipo de origem, além da manual (M1, M4, M3 e H1: venda, contrato_ciclo e pdv). */
  origins: Partial<Record<Exclude<FiscalOriginKind, 'manual'>, FiscalOriginReader>>;
  /** Padrão: a origem manual da D4. */
  manual?: FiscalOriginReader;
  /** Compositor do CT-e, CT-e OS e CT-e Simplificado (M1). */
  transport: FiscalDocumentComposer;
  /** Compositor da DC-e (M4). */
  dce: FiscalDocumentComposer;
  /** Compositor do MDF-e (M3): sem tributo, só o corpo do manifesto. */
  mdfe: FiscalDocumentComposer;
  /** F4-M5/M6: compositores da NFCom e da NFGas (ciclo do contrato). Sem eles, os dois modelos seguem para a base. */
  nfcom?: FiscalDocumentComposer;
  nfgas?: FiscalDocumentComposer;
  /** Compositor dos outros modelos (C5: prévia de impostos, mesmo `previewHash`). */
  base: FiscalDocumentComposer;
  /**
   * F4-H1: venda, ciclo do contrato e venda do PDV — o rascunho fiscal por modelo (itens do grupo, destinatário, regra de
   * operação, lacunas) montado antes da base da C5. Sem ele, essas origens chegam à base sem `payload.fiscal` (422).
   */
  originDrafts?: OriginDraftDependencies;
}

export interface FiscalIssuanceRouting {
  origins: FiscalOriginReader;
  composer: FiscalDocumentComposer;
}

export function fiscalIssuanceRouting(parts: FiscalIssuanceRoutingParts): FiscalIssuanceRouting {
  return {
    origins: dispatchFiscalOriginReaders(parts.origins, parts.manual ?? manualFiscalOriginReader()),
    composer: withMdfeComposer(withDceComposer(routeComposerByModel(parts.transport, withUtilityComposers(
      parts.originDrafts ? withOriginDrafts(parts.base, parts.originDrafts) : parts.base, { nfcom: parts.nfcom, nfgas: parts.nfgas })), parts.dce), parts.mdfe),
  };
}
