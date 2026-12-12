import { describe, expect, it } from 'vitest';

import { suggestBranchFromCnae } from '../shared/src/business-branch.js';

/**
 * Ramo sugerido pelo CNAE (F1-A2). A sugestão só muda ordem e destaque (DEC-63);
 * quando o CNAE não permite sugerir com segurança, devolve `null` e o dono escolhe.
 */
describe('suggestBranchFromCnae — tabela por divisão e exceções por classe', () => {
  it.each([
    ['4712100', 'comercio', 'alimentacao_varejo', 'alta'],
    ['4520001', 'servicos', 'assistencia_tecnica', 'alta'],
    ['6201501', 'servicos', 'servicos_profissionais', 'alta'],
    ['1091101', 'industria', 'fabricacao_leve', 'alta'],
    ['4721102', 'comercio', 'alimentacao_varejo', 'alta'],
    ['4791000', 'comercio', 'loja_virtual', 'alta'],
    ['9511800', 'servicos', 'assistencia_tecnica', 'alta'],
    ['4781400', 'comercio', 'varejo', 'alta'],
    ['4511101', 'comercio', 'varejo', 'alta'],
    ['4639701', 'comercio', 'atacado', 'alta'],
    ['4120400', 'servicos', 'obras_instalacoes', 'alta'],
    ['6920601', 'servicos', 'servicos_profissionais', 'alta'],
    ['9602501', 'servicos', 'servicos_gerais', 'alta'],
    // F4-M7: transporte rodoviário de carga ganhou subtipo próprio (antes caía em "servicos_gerais").
    ['4930202', 'servicos', 'transporte_carga', 'alta'],
    ['6110801', 'servicos', 'telecom', 'alta'],
    ['3520401', 'industria', 'gas_canalizado', 'alta'],
  ] as const)('%s → %s/%s/%s', (cnae, branch, subtype, confidence) => {
    const result = suggestBranchFromCnae(cnae);
    expect(result).not.toBeNull();
    expect(result?.branch).toBe(branch);
    expect(result?.subtype).toBe(subtype);
    expect(result?.confidence).toBe(confidence);
  });

  it('alimentação (5611/5612/5620) é misto', () => {
    expect(suggestBranchFromCnae('5611201')?.branch).toBe('misto');
    expect(suggestBranchFromCnae('5612100')?.branch).toBe('misto');
    expect(suggestBranchFromCnae('5620104')?.branch).toBe('misto');
    expect(suggestBranchFromCnae('5611201')?.subtype).toBeNull();
  });

  it.each(['0111301', '0500301', '3511501', '3900500'])('%s (agro, extração, utilidades) → escolha manual', (cnae) => {
    expect(suggestBranchFromCnae(cnae)).toBeNull();
  });

  it('aceita o código com máscara e cita o CNAE formatado no motivo', () => {
    const result = suggestBranchFromCnae('4712-1/00');
    expect(result?.branch).toBe('comercio');
    expect(result?.reason).toContain('CNAE 4712-1/00');
    expect(result?.reason).toMatch(/comércio/i);
  });

  it.each(['', '   ', 'abc', '47', '471210000', '4712-1/0X'])('código inválido %j → null', (cnae) => {
    expect(suggestBranchFromCnae(cnae)).toBeNull();
  });
});

describe('suggestBranchFromCnae — CNAEs secundários', () => {
  it('comércio com secundário de serviço vira misto, confiança média, motivo cita os dois', () => {
    const result = suggestBranchFromCnae('4781400', ['9511800']);
    expect(result?.branch).toBe('misto');
    expect(result?.confidence).toBe('media');
    expect(result?.subtype).toBeNull();
    expect(result?.reason).toContain('4781-4/00');
    expect(result?.reason).toContain('9511-8/00');
  });

  it('serviço com secundário de indústria vira misto', () => {
    const result = suggestBranchFromCnae('6201501', ['1091101']);
    expect(result?.branch).toBe('misto');
    expect(result?.confidence).toBe('media');
  });

  it('secundário do mesmo lado, sem ramo ou inválido não muda o resultado', () => {
    expect(suggestBranchFromCnae('4781400', ['4639701'])).toEqual(suggestBranchFromCnae('4781400'));
    expect(suggestBranchFromCnae('4781400', ['0111301', 'lixo', ''])).toEqual(suggestBranchFromCnae('4781400'));
    expect(suggestBranchFromCnae('4781400', [])).toEqual(suggestBranchFromCnae('4781400'));
  });

  it('comércio com secundário de indústria continua comércio', () => {
    expect(suggestBranchFromCnae('4781400', ['1091101'])?.branch).toBe('comercio');
  });

  it('principal sem ramo continua null mesmo com secundário', () => {
    expect(suggestBranchFromCnae('0111301', ['4781400'])).toBeNull();
  });
});
