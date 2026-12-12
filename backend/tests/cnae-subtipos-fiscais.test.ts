import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  normalizeCompanySettingsPatch,
  subtypeBelongsToBranch,
} from '../api/src/companies/settings/company-settings.validation.js';
import { BRANCH_SUBTYPES, BUSINESS_SUBTYPES, suggestBranchFromCnae } from '../shared/src/business-branch.js';
import { CNAE_BRANCH_RULES, findCnaeBranchRule } from '../shared/src/cnae-branch-table.js';

/*
 * F4-M7 (PEND-56): subtipos de ramo para transporte, telecomunicações e gás canalizado, derivados do CNAE. Todo
 * prefixo usado pelas regras novas precisa existir na tabela oficial do IBGE/CONCLA (CNAE 2.3, API de dados do IBGE,
 * baixada em evidencias/F04/M7/fontes com sha256). O teste lê o recorte guardado em fixtures (copiado sem alteração do
 * original) e, quando o original está nesta máquina, confere o sha256 dele.
 */
type Recorte = {
  fonte: string;
  url: string;
  arquivoOriginal: string;
  sha256DoOriginal: string;
  classes: Array<{ classe: string; codigo4: string; descricao: string; divisao: string }>;
};
const recorte = JSON.parse(readFileSync(new URL('./fixtures/cnae-ibge-recorte-m7.json', import.meta.url), 'utf8')) as Recorte;

const NEW_SUBTYPES = ['transporte_carga', 'transporte_passageiros', 'telecom', 'gas_canalizado'] as const;
const rulesOf = (subtype: string) => CNAE_BRANCH_RULES.filter((rule) => rule.subtype === subtype);
const prefixesOf = (subtype: string) => rulesOf(subtype).flatMap((rule) => [...rule.prefixes]);

describe('F4-M7: subtipos novos nas tabelas de ramo', () => {
  it('transporte_carga, transporte_passageiros e telecom são de serviços; gas_canalizado é de indústria', () => {
    for (const subtype of ['transporte_carga', 'transporte_passageiros', 'telecom'] as const) {
      expect(BRANCH_SUBTYPES.servicos, subtype).toContain(subtype);
      expect(subtypeBelongsToBranch('servicos', subtype)).toBe(true);
      expect(subtypeBelongsToBranch('comercio', subtype)).toBe(false);
    }
    expect(BRANCH_SUBTYPES.industria).toContain('gas_canalizado');
    expect(subtypeBelongsToBranch('industria', 'gas_canalizado')).toBe(true);
    expect(subtypeBelongsToBranch('servicos', 'gas_canalizado')).toBe(false);
    for (const subtype of NEW_SUBTYPES) expect(BUSINESS_SUBTYPES).toContain(subtype);
  });

  it('os subtipos antigos continuam onde estavam (a lista só cresce)', () => {
    expect(BRANCH_SUBTYPES.comercio).toEqual(['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual']);
    expect(BRANCH_SUBTYPES.servicos.slice(0, 4)).toEqual(['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais']);
    expect(BRANCH_SUBTYPES.industria[0]).toBe('fabricacao_leve');
    expect(BRANCH_SUBTYPES.misto).toEqual([]);
  });

  it('a validação das configurações aceita o subtipo novo no ramo certo e recusa no errado', () => {
    expect(normalizeCompanySettingsPatch({ businessBranch: 'servicos', businessSubtype: 'telecom' }))
      .toEqual({ businessBranch: 'servicos', businessSubtype: 'telecom' });
    expect(normalizeCompanySettingsPatch({ businessBranch: 'industria', businessSubtype: 'gas_canalizado' }))
      .toEqual({ businessBranch: 'industria', businessSubtype: 'gas_canalizado' });
    expect(() => normalizeCompanySettingsPatch({ businessSubtype: 'transporte_ar' })).toThrow();
  });
});

describe('F4-M7: CNAE → ramo e subtipo fiscal', () => {
  it('CNAE 4930 vira servicos/transporte_carga; 61 vira servicos/telecom; 3520 vira industria/gas_canalizado', () => {
    expect(suggestBranchFromCnae('4930202')).toMatchObject({ branch: 'servicos', subtype: 'transporte_carga', confidence: 'alta' });
    expect(suggestBranchFromCnae('4930-2/01')).toMatchObject({ branch: 'servicos', subtype: 'transporte_carga' });
    expect(suggestBranchFromCnae('6110801')).toMatchObject({ branch: 'servicos', subtype: 'telecom', confidence: 'alta' });
    expect(suggestBranchFromCnae('6190699')).toMatchObject({ branch: 'servicos', subtype: 'telecom' });
    expect(suggestBranchFromCnae('3520401')).toMatchObject({ branch: 'industria', subtype: 'gas_canalizado', confidence: 'alta' });
    expect(suggestBranchFromCnae('3520402')).toMatchObject({ branch: 'industria', subtype: 'gas_canalizado' });
  });

  it('o motivo mostrado ao dono cita o CNAE formatado e a atividade', () => {
    expect(suggestBranchFromCnae('4930-2/01')?.reason).toMatch(/^CNAE 4930-2\/01 — transporte rodoviário de carga/iu);
    expect(suggestBranchFromCnae('6110801')?.reason).toMatch(/telecomunicações/iu);
    expect(suggestBranchFromCnae('3520401')?.reason).toMatch(/gás/iu);
  });

  it.each(['4921301', '4922101', '4929901'])('%s (transporte rodoviário coletivo de passageiros) → transporte_passageiros', (cnae) => {
    expect(suggestBranchFromCnae(cnae)).toMatchObject({ branch: 'servicos', subtype: 'transporte_passageiros' });
  });

  it.each(['4911600', '4930201', '4940000', '5011401', '5012202', '5021101', '5120000', '5250801'])('%s (transporte de carga) → transporte_carga', (cnae) => {
    expect(suggestBranchFromCnae(cnae)).toMatchObject({ branch: 'servicos', subtype: 'transporte_carga' });
  });

  it.each(['4923001', '4924800', '4912401', '5022001', '5111100', '5211701', '5223100', '5231101', '5232000'])(
    '%s (táxi, escolar, metrô, armazenagem, estacionamento, porto etc.) continua "servicos_gerais": não emite CT-e',
    (cnae) => {
      expect(suggestBranchFromCnae(cnae)).toMatchObject({ branch: 'servicos', subtype: 'servicos_gerais' });
    },
  );

  it('o que já era sugerido não muda: 62 segue serviços profissionais; 3511 e 3600 seguem sem sugestão; 47 e 10 idem', () => {
    expect(suggestBranchFromCnae('6201501')).toMatchObject({ branch: 'servicos', subtype: 'servicos_profissionais' });
    expect(suggestBranchFromCnae('6311900')).toMatchObject({ branch: 'servicos', subtype: 'servicos_profissionais' });
    expect(suggestBranchFromCnae('3511501')).toBeNull();
    expect(suggestBranchFromCnae('3600601')).toBeNull();
    expect(suggestBranchFromCnae('4712100')).toMatchObject({ branch: 'comercio', subtype: 'alimentacao_varejo' });
    expect(suggestBranchFromCnae('1091101')).toMatchObject({ branch: 'industria', subtype: 'fabricacao_leve' });
  });

  it('transporte com comércio como secundário vira misto (regra de sempre), sem subtipo', () => {
    expect(suggestBranchFromCnae('4930202', ['4712100'])).toMatchObject({ branch: 'misto', subtype: null, confidence: 'media' });
  });

  it('a regra do subtipo vem antes da regra geral de serviços (a primeira que casa vence)', () => {
    const general = CNAE_BRANCH_RULES.findIndex((rule) => rule.subtype === 'servicos_gerais');
    for (const subtype of ['transporte_carga', 'transporte_passageiros', 'telecom'] as const) {
      for (const rule of rulesOf(subtype)) expect(CNAE_BRANCH_RULES.indexOf(rule), subtype).toBeLessThan(general);
    }
    expect(findCnaeBranchRule('4930202')?.subtype).toBe('transporte_carga');
  });
});

describe('F4-M7 (PEND-56): todo prefixo novo existe na tabela oficial do IBGE/CONCLA', () => {
  const classes = recorte.classes;

  it('o recorte guardado vem do serviço de dados oficial do IBGE e cita o arquivo original com o sha256', () => {
    expect(recorte.url).toBe('https://servicodados.ibge.gov.br/api/v2/cnae/classes');
    expect(recorte.sha256DoOriginal).toMatch(/^[0-9a-f]{64}$/u);
    expect(classes.length).toBeGreaterThan(30);
    for (const entry of classes) expect(entry.classe.startsWith(entry.codigo4)).toBe(true);
  });

  it('o original, quando está nesta máquina, tem o sha256 anotado e contém cada classe do recorte', () => {
    if (!existsSync(recorte.arquivoOriginal)) return;
    const bytes = readFileSync(recorte.arquivoOriginal);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(recorte.sha256DoOriginal);
    const official = JSON.parse(bytes.toString('utf8')) as Array<{ id: string; descricao: string }>;
    const byId = new Map(official.map((entry) => [entry.id, entry.descricao]));
    for (const entry of classes) expect(byId.get(entry.classe), entry.classe).toBe(entry.descricao);
  });

  it.each(NEW_SUBTYPES)('%s: cada prefixo (classe de 4 dígitos ou divisão de 2) casa com ao menos uma classe oficial', (subtype) => {
    const prefixes = prefixesOf(subtype);
    expect(prefixes.length, subtype).toBeGreaterThan(0);
    for (const prefix of prefixes) {
      expect([2, 4], `${subtype}: ${prefix}`).toContain(prefix.length);
      expect(classes.some((entry) => entry.classe.startsWith(prefix)), `${subtype}: prefixo ${prefix} não existe na tabela oficial`).toBe(true);
    }
  });

  it('prefixo de 2 dígitos só onde a divisão inteira é do mesmo assunto (61 = telecomunicações)', () => {
    for (const subtype of NEW_SUBTYPES) {
      for (const prefix of prefixesOf(subtype).filter((entry) => entry.length === 2)) {
        expect(subtype).toBe('telecom');
        expect(prefix).toBe('61');
        const inDivision = classes.filter((entry) => entry.divisao === prefix);
        expect(inDivision.length).toBe(7);
        for (const entry of inDivision) expect(entry.descricao).toMatch(/TELECOMUNICA|TELEVIS/u);
      }
    }
  });

  it('as classes de carga e de passageiros têm a descrição oficial esperada', () => {
    const description = (code4: string) => classes.find((entry) => entry.codigo4 === code4)?.descricao ?? '';
    for (const code of ['4911', '4930', '4940', '5011', '5012', '5021', '5120']) expect(description(code), code).toMatch(/CARGA|CABOTAGEM|LONGO CURSO|DUTOVI/u);
    expect(description('5250')).toMatch(/ORGANIZAÇÃO DO TRANSPORTE DE CARGA/u);
    for (const code of ['4921', '4922', '4929']) expect(description(code), code).toMatch(/PASSAGEIROS/u);
    expect(description('3520')).toMatch(/GÁS/u);
  });
});
