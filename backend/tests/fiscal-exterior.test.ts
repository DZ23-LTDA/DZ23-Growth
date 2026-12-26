import { describe, expect, it } from 'vitest';

import { normalizePartyInput } from '../api/src/parties/parties.repository.js';
import { recipientFromParty } from '../api/src/fiscal/origins/origin-mapping.js';
import { partyIdentification } from '../api/src/fiscal/origins/origin-identification.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { FiscalTranslationError } from '../api/src/fiscal/providers/translation/dz23-document.js';
import { focusRequiredFieldProblems } from '../scripts/simuladores/focus-nfe-simulador.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { configFiscal, corpoPublico, simuladorConfere } from './helpers/open-notas-contrato.js';

import type { PartiesRepositoryError, PartyInput } from '../api/src/parties/index.js';
import type { DocumentKind } from '../api/src/fiscal/providers/index.js';

/*
 * F4 (tradutor, ONB-T16): destinatário/tomador no exterior — cadastro de pessoas (código BACEN do país escolhido, NIF ou o
 * motivo de não ter) → documento do DZ23 → NF-e (cPais/xPais/idEstrangeiro, idDest 3) e DPS da NFS-e (NIF/cNaoNIF e endExt)
 * no open_notas_br v2; Focus na NF-e (id_estrangeiro_destinatario, codigo_pais_destinatario, pais_destinatario); simuladores.
 * Fontes: MOC 7.0 Anexo I (E03a idEstrangeiro; E14/E15 cPais/xPais; cMun 9999999, xMun EXTERIOR e UF EX no exterior) e
 * Visão Geral 8.3 (tabela de países do BACEN); DPS v1.01 (TCInfoPessoa: NIF | cNaoNIF; TCEnderExt). Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const REF = 'R'.repeat(31) + '1';
const US = { paisBacen: '2496', nomePais: 'ESTADOS UNIDOS' };

function failure(run: () => unknown): FiscalTranslationError {
  try {
    run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return error;
    throw error;
  }
  throw new Error('esperava FiscalTranslationError');
}

async function failureAsync(run: () => Promise<unknown>): Promise<FiscalTranslationError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return error;
    throw error;
  }
  throw new Error('esperava FiscalTranslationError');
}

function invalidParty(input: PartyInput): PartiesRepositoryError {
  try {
    normalizePartyInput(input, 'dono-1');
  } catch (error) {
    return error as PartiesRepositoryError;
  }
  throw new Error('esperava recusa do cadastro');
}

/** NF-e para cliente no exterior com o país BACEN e o NIF (ou o motivo de não ter). */
function exportDoc(options: { nif?: string | null; motivo?: '0' | '1' | '2' | null; pais?: typeof US | null; modelo?: 'nfe' | 'nfse_nacional' } = {}): Json {
  const doc = dz23Documento({ destinatario: 'exterior', cfop: '7102', ...(options.modelo ? { modelo: options.modelo } : {}) }) as Json;
  const party = doc.identificacao.destinatario;
  if (options.nif !== null) party.nif = options.nif ?? 'NIF-US 123456';
  if (options.motivo) party.motivoSemNif = options.motivo;
  if (options.pais !== null) Object.assign(party.endereco, options.pais ?? US);
  party.endereco.uf = 'NY';
  party.endereco.cidade = 'New York';
  return doc;
}

const envelope = (doc: Json, model: DocumentKind) =>
  toOpenNotasV2(translateDz23ToOpenNotasV2(doc, model), model, { reference: REF, replaces: null, environment: 'simulacao' }) as unknown as Json;
const focus = (doc: Json) => translateDz23ToFocus(doc, 'nfe', { cityName: async () => 'Sao Paulo', rntrc: null }) as Promise<Json>;

const foreignParty = (extra: Partial<PartyInput> = {}): PartyInput => ({
  kind: 'estrangeiro', roles: ['customer'], name: 'Buyer SINTETICO Inc',
  addresses: [{ kind: 'principal', street: 'Main Street', number: '10', city: 'New York', state: 'NY', postalCode: '10001', country: 'US', countryBacen: '2496' }],
  ...extra,
});

describe('cadastro de pessoas: país BACEN e NIF', () => {
  it('guarda o código BACEN do endereço e o NIF (ou o motivo) da pessoa estrangeira', () => {
    const party = normalizePartyInput(foreignParty({ foreignTaxId: 'NIF-US 123456' }), 'dono-1');
    expect(party.addresses[0]).toMatchObject({ country: 'US', countryBacen: '2496' });
    expect(party).toMatchObject({ foreignTaxId: 'NIF-US 123456', foreignTaxIdAbsenceReason: null });
    expect(normalizePartyInput(foreignParty({ foreignTaxIdAbsenceReason: '1' }), 'dono-1')).toMatchObject({ foreignTaxId: null, foreignTaxIdAbsenceReason: '1' });
  });

  it('recusa código BACEN fora da forma (a existência na tabela é do Postgres: f4-exterior.integration), que não bate com o Brasil, NIF de pessoa brasileira, NIF com o motivo e motivo fora da lista', () => {
    const bad = (countryBacen: string, country: string) => invalidParty(foreignParty({ addresses: [{ kind: 'principal', country, countryBacen }] }));
    expect(bad('249', 'US')).toMatchObject({ code: 'PARTY_INVALID', field: 'addresses[0].countryBacen' });
    expect(bad('2496', 'BR')).toMatchObject({ code: 'PARTY_INVALID', field: 'addresses[0].countryBacen' });
    expect(bad('1058', 'US')).toMatchObject({ code: 'PARTY_INVALID', field: 'addresses[0].countryBacen' });
    expect(invalidParty({ kind: 'pf', roles: ['customer'], name: 'Pessoa SINTETICO', foreignTaxId: 'X1' })).toMatchObject({ field: 'foreignTaxId' });
    expect(invalidParty(foreignParty({ foreignTaxId: 'X1', foreignTaxIdAbsenceReason: '1' }))).toMatchObject({ field: 'foreignTaxIdAbsenceReason' });
    expect(invalidParty(foreignParty({ foreignTaxIdAbsenceReason: '3' as never }))).toMatchObject({ field: 'foreignTaxIdAbsenceReason' });
  });

  it('a origem leva o país BACEN, o nome do país e o NIF ao documento do DZ23', () => {
    const recipient = recipientFromParty({
      id: '0c5a0000-0000-4000-8000-00000000d0e1', kind: 'estrangeiro', name: 'Buyer SINTETICO Inc', taxpayerIndicator: 'nao_contribuinte',
      foreignTaxId: 'NIF-US 123456',
      addresses: [{ kind: 'principal', street: 'Main Street', number: '10', district: 'Downtown', city: 'New York', state: 'NY', postalCode: '10001', country: 'US',
        countryBacen: '2496', countryName: 'ESTADOS UNIDOS' }],
    });
    expect(recipient.kind).toBe('exterior');
    expect(partyIdentification(recipient)).toMatchObject({
      documento: null, nif: 'NIF-US 123456',
      endereco: { pais: 'US', paisBacen: '2496', nomePais: 'ESTADOS UNIDOS', cidade: 'New York', uf: 'NY', cep: '10001' },
    });
  });
});

describe('NF-e para o exterior', () => {
  it('open_notas_br v2: idDest 3, dest com idEstrangeiro e enderDest com cMun 9999999, xMun EXTERIOR, UF EX, cPais e xPais', () => {
    const body = envelope(exportDoc(), 'nfe');
    expect(body.documento.ide.idDest).toBe('3');
    expect(body.documento.dest).toEqual({
      idEstrangeiro: 'NIF-US 123456', xNome: 'Cliente Pessoa SINTETICO', indIEDest: '9', email: 'cliente@sintetico.invalid',
      enderDest: { xLgr: 'Main Street SINTETICO', nro: '10', xBairro: 'Downtown', cMun: '9999999', xMun: 'EXTERIOR', UF: 'EX', cPais: '2496', xPais: 'ESTADOS UNIDOS' },
    });
    const corpo = corpoPublico(body, 'nfe');
    expect(corpo).toMatchObject({ idDest: '3', destinatario: { idEstrangeiro: 'NIF-US 123456', codigo_municipio: '9999999', municipio: 'EXTERIOR', uf: 'EX' } });
    expect(() => simuladorConfere(corpo, 'nfe')).not.toThrow();
  });

  it('sem NIF, com o motivo no cadastro: idEstrangeiro vazio (o leiaute aceita); sem NIF nem motivo, ou sem o país BACEN: recusa com o campo', () => {
    expect(envelope(exportDoc({ nif: null, motivo: '1' }), 'nfe').documento.dest.idEstrangeiro).toBe('');
    expect(failure(() => translateDz23ToOpenNotasV2(exportDoc({ nif: null }), 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING',
      field: 'identificacao.destinatario.nif' });
    expect(failure(() => translateDz23ToOpenNotasV2(exportDoc({ pais: null }), 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING',
      field: 'identificacao.destinatario.endereco.paisBacen' });
  });

  it('Focus: id_estrangeiro_destinatario, codigo_pais_destinatario e pais_destinatario, sem UF (tabela de campos da Focus)', async () => {
    const body = await focus(exportDoc());
    expect(body).toMatchObject({ local_destino: '3', id_estrangeiro_destinatario: 'NIF-US 123456', codigo_pais_destinatario: '2496', pais_destinatario: 'ESTADOS UNIDOS',
      logradouro_destinatario: 'Main Street SINTETICO' });
    expect(body.uf_destinatario).toBeUndefined();
    expect(body.cnpj_destinatario).toBeUndefined();
    expect(focusRequiredFieldProblems('nfe', body)).toEqual([]);
    expect((await failureAsync(() => focus(exportDoc({ nif: null, motivo: '1' })))).reason).toBe('FISCAL_TRANSLATION_UNSUPPORTED');
  });

  it('simuladores: NF-e para o exterior sem cPais (open_notas_br) ou sem codigo_pais_destinatario (Focus) é recusada', async () => {
    const body = envelope(exportDoc(), 'nfe');
    delete body.documento.dest.enderDest.cPais;
    expect(() => simuladorConfere(corpoPublico(body, 'nfe'), 'nfe')).toThrow();
    const focusBody = await focus(exportDoc());
    delete focusBody.codigo_pais_destinatario;
    expect(focusRequiredFieldProblems('nfe', focusBody).map((problem) => problem.campo)).toContain('codigo_pais_destinatario');
  });
});

describe('NFS-e Nacional (DPS) para tomador no exterior', () => {
  it('open_notas_br v2: toma com NIF e end.endExt (cPais ISO, cEndPost, xCidade, xEstProvReg)', () => {
    const body = envelope(exportDoc({ modelo: 'nfse_nacional' }), 'nfse_nacional');
    expect(body.documento.toma).toEqual({
      NIF: 'NIF-US 123456', xNome: 'Cliente Pessoa SINTETICO', email: 'cliente@sintetico.invalid',
      end: { endExt: { cPais: 'US', cEndPost: '10001', xCidade: 'New York', xEstProvReg: 'NY' }, xLgr: 'Main Street SINTETICO', nro: '10', xBairro: 'Downtown' },
    });
    // R27-B0: a NFS-e do contrato publicado não tem campo para o tomador no exterior: recusada antes de sair, nunca sem o dado.
    expect(() => corpoPublico(body, 'nfse_nacional', { configFiscal: configFiscal('3550308', false) }))
      .toThrow(expect.objectContaining({ providerCode: 'PEDIDO_INVALIDO', details: expect.arrayContaining([expect.objectContaining({ campo: expect.stringContaining('documento.toma') })]) }));
  });

  it('sem NIF, o motivo vai em cNaoNIF; sem a cidade: recusa; Focus recusa o tomador no exterior', async () => {
    expect(envelope(exportDoc({ modelo: 'nfse_nacional', nif: null, motivo: '2' }), 'nfse_nacional').documento.toma.cNaoNIF).toBe('2');
    const noCity = exportDoc({ modelo: 'nfse_nacional' });
    noCity.identificacao.destinatario.endereco.cidade = null;
    expect(failure(() => translateDz23ToOpenNotasV2(noCity, 'nfse_nacional'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING',
      field: 'identificacao.destinatario.endereco.cidade' });
    const municipal = exportDoc({ modelo: 'nfse_nacional' });
    municipal.modelo = 'nfse';
    expect((await failureAsync(() => translateDz23ToFocus(municipal, 'nfse', { cityName: async () => 'Sao Paulo', rntrc: null }))).reason)
      .toBe('FISCAL_TRANSLATION_UNSUPPORTED');
  });
});
