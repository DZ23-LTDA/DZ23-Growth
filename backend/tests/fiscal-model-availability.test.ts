import { describe, expect, it } from 'vitest';

import { assertModelHasEngine, describeFiscalModels } from '../api/src/fiscal/catalog/index.js';
import { FiscalIssuanceError } from '../api/src/fiscal/issuance/index.js';
import { BRANCH_SUBTYPES, BUSINESS_BRANCHES } from '../shared/src/business-branch.js';
import {
  FISCAL_DOCUMENT_MODELS,
  FISCAL_MODEL_INFO,
  hasEngine,
  modelsForBranch,
  modelsWithEngine,
} from '../shared/src/fiscal-document-models.js';

import type { ProviderCapabilities } from '../api/src/fiscal/providers/index.js';
import type { BusinessBranch, BusinessSubtype } from '../shared/src/business-branch.js';

/*
 * F4-M7 (DEC-69, REQ-F4-114 e REQ-F4-115): catálogo de modelos por ramo e subtipo. Os quatro modelos sem motor
 * (nf3e, nfag, bpe, gtve) nunca são emitíveis e nunca aparecem como aba; o resto aparece conforme o ramo e o
 * subtipo, sem bloquear nada (DEC-63: o ramo só decide o que fica à vista).
 */
const SEM_MOTOR = ['nf3e', 'nfag', 'bpe', 'gtve'] as const;

function everyBranchAndSubtype(): Array<[BusinessBranch | null, BusinessSubtype | null]> {
  const pairs: Array<[BusinessBranch | null, BusinessSubtype | null]> = [[null, null]];
  for (const branch of BUSINESS_BRANCHES) {
    pairs.push([branch, null]);
    for (const subtype of BRANCH_SUBTYPES[branch]) pairs.push([branch, subtype]);
  }
  return pairs;
}

const capabilitiesOf = (documentTypes: ProviderCapabilities['documentTypes']): ProviderCapabilities => ({
  documentTypes, cancel: true, correctionLetter: false, voidNumbers: true, manifest: false, receivedDistribution: false,
  contingency: 'nenhuma', webhook: true,
  byModel: Object.fromEntries(documentTypes.map((model) => [model, {
    events: ['cancelamento'], voidNumbers: { available: true, until: null }, received: false, contingency: [], pdf: true,
  }])),
});

describe('F4-M7: modelsForBranch (ramo e subtipo → o que fica à vista)', () => {
  it('comércio e indústria: NF-e e NFC-e no principal', () => {
    expect(modelsForBranch('comercio', 'varejo')).toEqual({ primary: ['nfe', 'nfce'], more: [] });
    expect(modelsForBranch('comercio', null)).toEqual({ primary: ['nfe', 'nfce'], more: [] });
    expect(modelsForBranch('industria', 'fabricacao_leve')).toEqual({ primary: ['nfe', 'nfce'], more: [] });
    expect(modelsForBranch('industria', null)).toEqual({ primary: ['nfe', 'nfce'], more: [] });
  });

  it('serviços: NFS-e municipal e Nacional no principal', () => {
    expect(modelsForBranch('servicos', 'servicos_profissionais')).toEqual({ primary: ['nfse', 'nfse_nacional'], more: [] });
    expect(modelsForBranch('servicos', null)).toEqual({ primary: ['nfse', 'nfse_nacional'], more: [] });
  });

  it('transporte de carga: CT-e e MDF-e no principal; CT-e Simplificado e DC-e em "mais"', () => {
    expect(modelsForBranch('servicos', 'transporte_carga')).toEqual({ primary: ['cte', 'mdfe'], more: ['cte_simplificado', 'dce'] });
  });

  it('transporte de passageiros: CT-e OS; telecom: NFCom; gás canalizado: NFGas', () => {
    expect(modelsForBranch('servicos', 'transporte_passageiros')).toEqual({ primary: ['cteos'], more: [] });
    expect(modelsForBranch('servicos', 'telecom')).toEqual({ primary: ['nfcom'], more: [] });
    expect(modelsForBranch('industria', 'gas_canalizado')).toEqual({ primary: ['nfgas'], more: [] });
  });

  it('loja virtual: DC-e em "mais", além da NF-e e da NFC-e', () => {
    expect(modelsForBranch('comercio', 'loja_virtual')).toEqual({ primary: ['nfe', 'nfce'], more: ['dce'] });
  });

  it('misto e ramo não definido: os quatro modelos de nota comum', () => {
    expect(modelsForBranch('misto', null)).toEqual({ primary: ['nfe', 'nfce', 'nfse', 'nfse_nacional'], more: [] });
    expect(modelsForBranch(null, null)).toEqual({ primary: ['nfe', 'nfce', 'nfse', 'nfse_nacional'], more: [] });
  });

  it('subtipo que não é do ramo é ignorado (vale o padrão do ramo)', () => {
    expect(modelsForBranch('comercio', 'telecom')).toEqual({ primary: ['nfe', 'nfce'], more: [] });
    expect(modelsForBranch('servicos', 'varejo')).toEqual({ primary: ['nfse', 'nfse_nacional'], more: [] });
    expect(modelsForBranch('misto', 'transporte_carga')).toEqual({ primary: ['nfe', 'nfce', 'nfse', 'nfse_nacional'], more: [] });
  });

  it('modelsForBranch nunca devolve modelo sem motor, nem repete modelo, em nenhuma combinação', () => {
    for (const [branch, subtype] of everyBranchAndSubtype()) {
      const { primary, more } = modelsForBranch(branch, subtype);
      const all = [...primary, ...more];
      expect(new Set(all).size, `${branch}/${subtype}`).toBe(all.length);
      expect(primary.length, `${branch}/${subtype}`).toBeGreaterThan(0);
      for (const model of all) {
        expect(SEM_MOTOR as readonly string[], `${branch}/${subtype}: ${model}`).not.toContain(model);
        expect(hasEngine(model), `${branch}/${subtype}: ${model}`).toBe(true);
      }
    }
  });

  it('o resultado não pode ser alterado por quem chama (cada chamada devolve listas novas)', () => {
    const first = modelsForBranch('comercio', null);
    first.primary.push('cte');
    expect(modelsForBranch('comercio', null).primary).toEqual(['nfe', 'nfce']);
  });
});

describe('F4-M7: assertModelHasEngine (nf3e, nfag, bpe e gtve → 409)', () => {
  it.each(SEM_MOTOR)('%s → 409 FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE', (model) => {
    let error: unknown;
    try { assertModelHasEngine(model); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(FiscalIssuanceError);
    expect(error).toMatchObject({ code: 'FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE', statusCode: 409, details: { type: model } });
  });

  it('os 11 modelos com motor passam', () => {
    const withEngine = modelsWithEngine();
    expect(withEngine).toHaveLength(11);
    for (const model of withEngine) expect(() => assertModelHasEngine(model)).not.toThrow();
  });

  it('texto que não é modelo do catálogo → 400 FISCAL_DOCUMENT_TYPE_INVALID', () => {
    expect(() => assertModelHasEngine('nfe-de-mentira' as never)).toThrowError(expect.objectContaining({ code: 'FISCAL_DOCUMENT_TYPE_INVALID', statusCode: 400 }));
  });
});

describe('F4-M7: describeFiscalModels (o que a tela e a API mostram)', () => {
  const all = capabilitiesOf(modelsWithEngine() as ProviderCapabilities['documentTypes']);

  it('lista os 15 modelos na ordem do catálogo; os 4 sem motor com engine sem_motor, sem emissão e sem lugar nas abas', () => {
    const items = describeFiscalModels({ branch: 'servicos', subtype: 'transporte_carga', capabilities: all });
    expect(items.map((item) => item.model)).toEqual([...FISCAL_DOCUMENT_MODELS]);
    for (const model of SEM_MOTOR) {
      const item = items.find((entry) => entry.model === model)!;
      expect(item).toMatchObject({
        engine: 'sem_motor', availability: 'ainda_nao_disponivel', emittable: false, placement: null, capabilities: null,
      });
      expect(item.message).toMatch(/ainda não disponível/iu);
      expect(item.label).toBe(FISCAL_MODEL_INFO[model].label);
    }
  });

  it('modelo com motor e emissor ligado: disponível, com as capacidades lidas do emissor e o lugar do ramo', () => {
    const items = describeFiscalModels({ branch: 'servicos', subtype: 'transporte_carga', capabilities: all });
    const by = (model: string) => items.find((item) => item.model === model)!;
    expect(by('cte')).toMatchObject({ engine: 'open_notas_br', availability: 'disponivel', emittable: true, placement: 'principal', message: null });
    expect(by('cte').capabilities?.events).toEqual(['cancelamento']);
    expect(by('mdfe').placement).toBe('principal');
    expect(by('cte_simplificado').placement).toBe('mais');
    expect(by('dce').placement).toBe('mais');
    // Fora do ramo continua emitível (DEC-63: o ramo não bloqueia), só não fica à vista.
    expect(by('nfe')).toMatchObject({ availability: 'disponivel', emittable: true, placement: 'outros' });
    expect(by('nfcom').placement).toBe('outros');
  });

  it('sem emissor ligado: modelos com motor ficam "emissor_desligado" e não emitíveis; os sem motor não mudam', () => {
    const items = describeFiscalModels({ branch: 'comercio', subtype: null, capabilities: null });
    for (const item of items.filter((entry) => hasEngine(entry.model))) {
      expect(item).toMatchObject({ availability: 'emissor_desligado', emittable: false, capabilities: null });
      expect(item.message).toBeTruthy();
    }
    expect(items.find((item) => item.model === 'nf3e')!.availability).toBe('ainda_nao_disponivel');
    // O lugar no ramo vale mesmo com o emissor desligado (a aba aparece, a emissão responde com clareza).
    expect(items.find((item) => item.model === 'nfe')!.placement).toBe('principal');
  });

  it('emissor que não oferece o modelo: "emissor_sem_o_modelo" e não emitível', () => {
    const items = describeFiscalModels({ branch: 'comercio', subtype: null, capabilities: capabilitiesOf(['nfe', 'nfce']) });
    expect(items.find((item) => item.model === 'nfe')).toMatchObject({ availability: 'disponivel', emittable: true });
    expect(items.find((item) => item.model === 'nfgas')).toMatchObject({ availability: 'emissor_sem_o_modelo', emittable: false, capabilities: null });
  });

  it('modelo sem motor nunca é emitível, qualquer que seja o que o emissor diga', () => {
    const lying = { ...all, documentTypes: [...all.documentTypes, ...SEM_MOTOR] } as unknown as ProviderCapabilities;
    for (const [branch, subtype] of everyBranchAndSubtype()) {
      const items = describeFiscalModels({ branch, subtype, capabilities: lying });
      for (const model of SEM_MOTOR) expect(items.find((item) => item.model === model)!.emittable, `${branch}/${subtype}`).toBe(false);
    }
  });
});
