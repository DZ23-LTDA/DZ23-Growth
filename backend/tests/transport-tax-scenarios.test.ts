import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { calculateTransportTaxes } from '../api/src/fiscal/tax-engine/transport/index.js';
import { OFFICIAL_SOURCE_HOSTS } from '../api/src/fiscal/tax-engine/index.js';
import { catalogEntries } from './helpers/fiscal-cenarios.js';
import { transportDeps, transportInput, transportOperation, transportProfile, transportRepository } from './helpers/transport-tax-fixtures.js';

import type { TransportTaxInput } from '../api/src/fiscal/tax-engine/transport/index.js';

/*
 * F4-M2: cenários de tabela do transporte (SINTETICOS, para o contador validar — PEND-31). Cada cenário traz o porquê, as
 * fontes (ato, artigo, link oficial), as regras da empresa (SINTETICO) e as oficiais do catálogo por id, a entrada e o
 * esperado ao centavo (ou a recusa). Falha se: faltar fonte; um link não for de domínio oficial; uma regra da empresa não
 * for SINTETICO; uma regra oficial citada não existir no catálogo; um centavo divergir.
 * A tabela legível é `evidencias/F04/M2/cenarios-transporte.md` (gerada deste JSON).
 */

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'transporte-cenarios', 'cenarios.SINTETICO.json');
/** Portais oficiais aceitos na documentação dos cenários: a lista da C4 + o Portal do CT-e (fontes da K2). */
const OFFICIAL_HOSTS = [...OFFICIAL_SOURCE_HOSTS, 'www.cte.fazenda.gov.br'];

interface ScenarioPart { partId: string; vBC?: number; cbs?: number; ibsUf?: number; ibsMun?: number; localUf?: string; semGrupo?: boolean }
interface Scenario {
  id: string;
  titulo: string;
  porque: string;
  fontes: Array<{ ato: string; artigo: string; link: string }>;
  regrasEmpresa: Array<{ id: string; taxKind: string; match: Record<string, unknown>; ratePpm: number; baseReductionPpm?: number }>;
  regrasOficiais: string[];
  entrada: {
    documentType?: TransportTaxInput['documentType'];
    factDate?: string;
    establishment?: { uf?: string; cityIbge?: string; profile?: Record<string, unknown> };
    service?: Partial<TransportTaxInput['service']>;
    operation?: { icms?: Record<string, unknown>; ibsCbs?: Record<string, unknown> };
  };
  esperado: { icms: Record<string, unknown>; pis: number; cofins: number; ibsCbs: ScenarioPart[]; vTotDFe: number } | { recusa: { code: string; contem: string } };
}

const file = JSON.parse(readFileSync(FILE, 'utf8')) as { formato: string; cenarios: Scenario[] };

function inputOf(scenario: Scenario): TransportTaxInput {
  const { entrada } = scenario;
  const { profile, ...establishment } = entrada.establishment ?? {};
  return transportInput({
    ...(entrada.documentType ? { documentType: entrada.documentType } : {}),
    ...(entrada.factDate ? { factDate: entrada.factDate } : {}),
    establishment: { ...establishment, profile: transportProfile(profile as never) },
    service: entrada.service ?? {},
    operation: transportOperation({ icms: entrada.operation?.icms as never, ibsCbs: entrada.operation?.ibsCbs as never }),
  });
}

function depsOf(scenario: Scenario) {
  return transportDeps(transportRepository(scenario.regrasEmpresa.map((rule) => [rule.id, {
    taxKind: rule.taxKind, match: rule.match, ratePpm: rule.ratePpm, baseReductionPpm: rule.baseReductionPpm ?? 0,
  }])));
}

describe('F4-M2: cenários do transporte (estrutura)', () => {
  it('arquivo no formato e com cenários', () => {
    expect(file.formato).toBe('dz23-cenarios-transporte/1');
    expect(file.cenarios.length).toBeGreaterThanOrEqual(12);
    expect(new Set(file.cenarios.map((scenario) => scenario.id)).size).toBe(file.cenarios.length);
  });

  it('todo cenário tem porquê e fonte com link oficial (ou vazio para norma técnica sem portal)', () => {
    for (const scenario of file.cenarios) {
      expect(scenario.porque.length, scenario.id).toBeGreaterThan(10);
      expect(scenario.fontes.length, scenario.id).toBeGreaterThan(0);
      for (const fonte of scenario.fontes) {
        if (fonte.link === '') continue;
        expect(OFFICIAL_HOSTS, `${scenario.id}: ${fonte.link}`).toContain(new URL(fonte.link).host);
      }
    }
  });

  it('regras da empresa são SINTETICO e regras oficiais citadas existem no catálogo', () => {
    const ids = new Set(catalogEntries().map((rule) => rule.id));
    for (const scenario of file.cenarios) {
      for (const rule of scenario.regrasEmpresa) expect(rule.id, scenario.id).toMatch(/SINTETICO$/u);
      for (const id of scenario.regrasOficiais) expect(ids.has(id), `${scenario.id}: ${id}`).toBe(true);
    }
  });
});

describe('F4-M2: cenários do transporte (cálculo)', () => {
  it.each(file.cenarios.map((scenario) => [`${scenario.id} ${scenario.titulo}`, scenario] as const))('%s', async (_name, scenario) => {
    const outcome = await calculateTransportTaxes(inputOf(scenario), depsOf(scenario));
    const expected = scenario.esperado;
    if ('recusa' in expected) {
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      const gap = outcome.gaps.find((candidate) => candidate.code === expected.recusa.code);
      expect(gap, JSON.stringify(outcome.gaps)).toBeDefined();
      expect(`${gap!.message} ${(gap!.ruleIds ?? []).join(' ')}`).toContain(expected.recusa.contem);
      return;
    }
    if (!outcome.ok) throw new Error(`${scenario.id} recusou: ${outcome.gaps.map((gap) => gap.message).join(' | ')}`);
    expect(outcome.icms.xml).toEqual(expected.icms);
    const lineOf = (kind: string) => outcome.pisCofins.find((line) => line.taxKind === kind)?.amountCents ?? 0;
    expect(lineOf('pis')).toBe(expected.pis);
    expect(lineOf('cofins')).toBe(expected.cofins);
    expect(outcome.ibsCbs.parts.map((part) => part.partId)).toEqual(expected.ibsCbs.map((part) => part.partId));
    for (const [index, want] of expected.ibsCbs.entries()) {
      const part = outcome.ibsCbs.parts[index]!;
      if (want.semGrupo) {
        expect(part.xml).toBeNull();
        continue;
      }
      const amount = (kind: string) => part.lines.find((line) => line.taxKind === kind)?.amountCents ?? 0;
      expect({ vBC: part.baseCents, cbs: amount('cbs'), ibsUf: amount('ibs_uf'), ibsMun: amount('ibs_mun') })
        .toEqual({ vBC: want.vBC, cbs: want.cbs, ibsUf: want.ibsUf, ibsMun: want.ibsMun });
      if (want.localUf) expect(part.place.uf).toBe(want.localUf);
    }
    expect(outcome.totals.vTotDFe_cents).toBe(expected.vTotDFe);
    // Toda regra oficial citada no cenário foi de fato usada (o cenário não cita fonte decorativa).
    const used = new Set(outcome.rules.map((rule) => rule.id));
    for (const id of scenario.regrasOficiais) expect(used.has(id), `${scenario.id}: ${id} não foi usada`).toBe(true);
  });
});
