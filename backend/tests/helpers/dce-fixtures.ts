/**
 * F4-M4: dados SINTETICOS da DC-e (CPF/CNPJ de teste com dígito verificador válido; nenhuma pessoa real).
 */
import type { DceAddress, DceDocumentInput, DcePerson, DceResolved } from '../../api/src/fiscal/dce/dce.types.js';

export const DCE_ESTABLISHMENT_ID = '11111111-1111-4111-8111-111111111111';
export const DCE_ISSUER_CNPJ = '12345678000195';
export const DCE_SENDER_CPF = '52998224725';
export const DCE_RECIPIENT_CPF = '11144477735';
export const DCE_SENDER_CNPJ = '11222333000181';
export const DCE_CALCULATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

export const GOIANIA: DceAddress = {
  street: 'Rua SINTETICA das Flores', number: '100', complement: 'Sala 2', district: 'Setor Central', cityIbge: '5208707', cityName: 'Goiânia', uf: 'GO',
  postalCode: '74000000',
};
export const BRASILIA: DceAddress = {
  street: 'Quadra SINTETICA 5', number: 'S/N', complement: null, district: 'Asa Sul', cityIbge: '5300108', cityName: 'Brasília', uf: 'DF', postalCode: '70000000',
};

export function person(overrides: Partial<DcePerson> = {}): DcePerson {
  return {
    partyId: '22222222-2222-4222-8222-222222222222', kind: 'cpf', document: DCE_SENDER_CPF, name: 'Remetente SINTETICO', taxpayer: 'nao_contribuinte',
    address: { ...GOIANIA }, phone: '62999990000', email: null, ...overrides,
  };
}

export function resolved(overrides: Partial<DceResolved> = {}): DceResolved {
  return {
    declarationId: '33333333-3333-4333-8333-333333333333',
    issuer: { establishmentId: DCE_ESTABLISHMENT_ID, cnpj: DCE_ISSUER_CNPJ, name: 'Loja Virtual SINTETICA LTDA', address: { ...GOIANIA } },
    emitterRole: 'marketplace',
    sender: person(),
    recipient: person({
      partyId: '44444444-4444-4444-8444-444444444444', document: DCE_RECIPIENT_CPF, name: 'Destinatario SINTETICO', address: { ...BRASILIA }, phone: null,
    }),
    factDate: '2026-12-10',
    // 2 × R$ 30,00 = 6000; 0,5 × R$ 33,33 = 1666,5 → 1666 (NBR 5891, empate vai para o par).
    items: [
      { description: 'Livro SINTETICO', ncm: '49019900', quantityDec: '2.0000', unitValueCents: 3000, additionalInfo: null },
      { description: 'Caneca SINTETICA', ncm: null, quantityDec: '0.5000', unitValueCents: 3333, additionalInfo: 'Embalagem frágil' },
    ],
    transport: { mode: 'correios', carrierCnpj: null },
    additionalInfo: null,
    marketplaceSite: 'https://loja.sintetica.example',
    ...overrides,
  };
}

export function documentInput(overrides: Partial<DceDocumentInput> = {}): DceDocumentInput {
  return {
    ...resolved(),
    calculationId: DCE_CALCULATION_ID,
    issuedAt: '2026-12-10T14:30:00-03:00',
    environment: 'simulacao',
    ...overrides,
  };
}
