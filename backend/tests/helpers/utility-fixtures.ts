/**
 * F4-M5/M6: apoio dos testes da NFCom e da NFGas (dados SINTETICOS). Motor real (catálogo nacional + reforma, tabelas
 * oficiais de códigos e a tabela `nfcom_cclass` versionada), emissão a partir do ciclo de contrato pela H1 (harness da
 * venda/contrato), cadastros da NFCom e da NFGas em memória. Alíquota interna de ICMS da empresa: SINTETICO (o contador
 * valida); alíquotas legais vêm do catálogo.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { contractCycleOriginId, createContractOriginReader, inMemoryFiscalOriginSources } from '../../api/src/fiscal/origins/index.js';
import { createNfgasComposer, createNfgasOriginEnricher, InMemoryGasRepository } from '../../api/src/fiscal/gas/index.js';
import { createNfcomComposer, createNfcomOriginEnricher, InMemoryNfcomRepository } from '../../api/src/fiscal/telecom/index.js';
import { catalogRepository, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './fiscal-cenarios.js';
import { NOW, matrizSintetica, salesFiscalHarness } from './sales-fiscal-harness.js';

import type { FiscalCodeLookup, FiscalCodeStatus } from '../../api/src/fiscal/tax-engine/index.js';
import type { FiscalPreviewDependencies } from '../../api/src/fiscal/tax-engine/preview.service.js';
import type { FiscalScope } from '../../api/src/fiscal/issuance/index.js';
import type { ScenarioRule, fakePreviewContext } from './fiscal-cenarios.js';

export const NFCOM_RULE = '0c5a0000-0000-4000-8000-00000000b0c0';
export const NFGAS_RULE = '0c5a0000-0000-4000-8000-00000000b0a0';
export const SAO_PAULO = '3550308';
export const BARCODE = '83600000001505000000000000000000000000000000';
export const MATRIZ_ID = '0c5a0000-0000-4000-8000-00000000a001';

/** Emitente com inscrição estadual (a NFCom e a NFGas exigem a IE do emitente — Anexo I, campo 26/28). */
function withStateRegistration(h: Awaited<ReturnType<typeof salesFiscalHarness>>, scope: FiscalScope): void {
  h.establishments.set(MATRIZ_ID, matrizSintetica({ companyId: scope.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
}
const REFORM = { cstIbsCbs: '000', cclasstrib: '000001' };
const ICMS_SP: ScenarioRule = { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 };

/** Linhas da tabela `nfcom_cclass` versionada (data/tabelas-fiscais/nfcom_cclass.csv.gz). */
export function nfcomCclassRows(): Array<{ code: string; validFrom: string; validTo: string | null; attributes: Record<string, unknown> }> {
  const text = gunzipSync(readFileSync(new URL('../../data/tabelas-fiscais/nfcom_cclass.csv.gz', import.meta.url))).toString('utf8');
  const [header, ...lines] = text.split('\n').filter((line) => line !== '');
  const columns = header!.split(';');
  return lines.map((line) => {
    const fields = line.match(/("([^"]|"")*"|[^;]*)(;|$)/gu)!.map((field) => field.replace(/;$/u, '').replace(/^"|"$/gu, '').replace(/""/gu, '"'));
    const of = (name: string) => fields[columns.indexOf(name)] ?? '';
    return { code: of('code'), validFrom: of('valid_from'), validTo: of('valid_to') || null, attributes: of('attributes') ? JSON.parse(of('attributes')) as Record<string, unknown> : {} };
  });
}

/** Tabelas oficiais da C5 + a tabela `nfcom_cclass` versionada. */
export function utilityCodes(): FiscalCodeLookup {
  const official = officialCodeLookup();
  const cclass = nfcomCclassRows();
  return async (type, code, date): Promise<FiscalCodeStatus> => {
    if (type !== 'nfcom_cclass') return official(type, code, date);
    const row = cclass.find((entry) => entry.code === code);
    if (!row) return { status: 'not_found' };
    if (date < row.validFrom || (row.validTo !== null && date >= row.validTo)) return { status: 'not_valid_on', validFrom: row.validFrom, validTo: row.validTo };
    return { status: 'valid', validFrom: row.validFrom, validTo: row.validTo, source: 'IT NFCom 2025.001 v1.01', sourceVersion: '1.01', attributes: row.attributes };
  };
}

/** Motor da C5 (perfil, resolvedor e tabelas) da empresa do harness, com o ICMS interno de SP SINTETICO. */
export function utilityEngine(scope: FiscalScope, context: ReturnType<typeof fakePreviewContext>): FiscalPreviewDependencies {
  const rules = catalogRepository();
  recordScenarioRules(rules, [ICMS_SP], scope);
  return { context, resolver: resolverOf(rules), codes: () => utilityCodes(), clock: { now: () => new Date(NOW) } };
}

/** Harness da NFCom: serviço de internet no catálogo, regra "Serviço de comunicação", contrato com o ciclo gerado. */
export async function telecomHarness(scope: FiscalScope) {
  const h = await salesFiscalHarness(scope);
  withStateRegistration(h, scope);
  h.context.state.operations.set(NFCOM_RULE, operationFor({
    id: NFCOM_RULE, name: 'Serviço de comunicação SINTETICO', documentType: 'nfcom', cfopInternal: '5307', cfopInterstate: null, cfopExport: null,
    icms: { cst: '00' }, pisCofins: { cst: '01' }, ibsCbs: REFORM,
  }));
  const internet = await h.catalog.transaction((tx) => h.catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Internet 100 Mega SINTETICO', sku: 'NET100', unit: 'UN', salePriceCents: 9990,
  }, 'user-dono'));
  const roteador = await h.catalog.transaction((tx) => h.catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Locação de roteador SINTETICO', sku: 'ROT', unit: 'UN', salePriceCents: 1500,
  }, 'user-dono'));
  const repository = new InMemoryNfcomRepository();
  const engine = utilityEngine(scope, h.context);
  const composer = createNfcomComposer({ drafts: h.drafts, engine });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts });
  const reader = createContractOriginReader(sources, { enrichers: [createNfcomOriginEnricher(repository)] });

  let number = 10;
  /** Contrato com a cobrança da competência gerada (venda de origem `contrato`) e os itens pedidos. */
  const cycle = async (competence: string, items: Array<{ itemId: string; quantity: string; unitPriceCents: number }>) => {
    number += 1;
    const contract = await h.contracts.transaction((tx) => h.contracts.create(tx, scope, {
      number, partyId: h.cliente.id, ownerId: 'user-dono', status: 'ativo',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-01-01', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 },
      items: items.map((item) => ({ itemId: item.itemId, description: 'Item SINTETICO', quantity: item.quantity, unitPriceCents: item.unitPriceCents })),
    }, 'user-dono'));
    const sale = await h.store.transaction(scope, (tx) => h.sales.createConfirmedSaleInTransaction(tx, h.salesContext('sistema:cobranca-recorrente'), {
      idempotencyKey: `contrato-${contract.id}-${competence}`, origin: 'contrato', contractId: contract.id, partyId: h.cliente.id, items,
    }));
    const amount = items.reduce((sum, item) => sum + Math.round(Number(item.quantity) * item.unitPriceCents), 0);
    const billing = await h.contracts.transaction((tx) => h.contracts.insertBillingOnce(tx, scope, {
      contractId: contract.id, competence, dueDate: `${competence}-20`, amountCents: amount, salesDocumentId: sale.id,
    }, 'sistema'));
    return { contract, billing: billing!, sale, origin: { kind: 'contrato_ciclo' as const, id: contractCycleOriginId(contract.id, billing!.id) } };
  };

  /** Assinante, perfis dos serviços e a linha digitável da cobrança do ciclo (SINTETICOS). */
  const setup = (cycleOf: { contract: { id: string }; sale: { id: string } }, options: { prepaid?: boolean; fust?: boolean; cClass?: string; noProfileFor?: string; barcode?: string | null } = {}) => {
    const contractId = cycleOf.contract.id;
    if (options.barcode !== null) repository.seedBillingCode(scope, cycleOf.sale.id, options.barcode ?? BARCODE);
    repository.seedSubscriber(scope, { contractId, subscriberCode: 'ASS-001', subscriberType: '3', serviceType: '4', serviceAddressCityIbge: SAO_PAULO,
      mainTerminal: null, mainTerminalUf: null });
    for (const product of [internet, roteador]) {
      if (options.noProfileFor === product.id) continue;
      repository.seedProfile(scope, { productId: product.id, cClass: options.cClass ?? (product.id === internet.id ? '0801201' : '0801401'),
        prepaid: options.prepaid ?? false, unit: '4', fustFunttel: options.fust ?? false });
    }
  };

  const read = (origin: { kind: 'contrato_ciclo'; id: string }) => reader.read(undefined, scope, origin, { actorId: 'user-dono' });
  const compose = async (origin: { kind: 'contrato_ciclo'; id: string }) => composer.compose(undefined, {
    scope, actorId: 'user-dono', origin: await read(origin), type: 'nfcom', purpose: 'normal', establishmentId: MATRIZ_ID,
    knownAt: new Date(NOW),
  });

  return { ...h, internet, roteador, repository, engine, composer, reader, cycle, setup, read, compose };
}

/** Harness da NFGas: gás canalizado no catálogo, regra "Fornecimento de gás", unidade consumidora com medidor. */
export async function gasHarness(scope: FiscalScope) {
  const h = await salesFiscalHarness(scope);
  withStateRegistration(h, scope);
  h.context.state.operations.set(NFGAS_RULE, operationFor({
    id: NFGAS_RULE, name: 'Fornecimento de gás SINTETICO', documentType: 'nfgas', cfopInternal: '5652', cfopInterstate: null, cfopExport: null,
    icms: { cst: '00' }, pisCofins: { cst: '01' }, ibsCbs: REFORM,
  }));
  const gas = await h.catalog.transaction((tx) => h.catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Gás natural canalizado SINTETICO', sku: 'GASNAT', unit: 'M3', salePriceCents: 520, fiscal: { ncm: '27112100', origin: 0 },
  }, 'user-dono'));
  const repository = new InMemoryGasRepository();
  const engine = utilityEngine(scope, h.context);
  const composer = createNfgasComposer({ drafts: h.drafts, engine });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts });
  const reader = createContractOriginReader(sources, { enrichers: [createNfgasOriginEnricher(repository)] });

  let number = 40;
  const cycle = async (competence: string, quantity: string) => {
    number += 1;
    const items = [{ itemId: gas.id, quantity, unitPriceCents: 520 }];
    const contract = await h.contracts.transaction((tx) => h.contracts.create(tx, scope, {
      number, partyId: h.cliente.id, ownerId: 'user-dono', status: 'ativo',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-01-01', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 },
      items: items.map((item) => ({ ...item, description: 'Gás SINTETICO' })),
    }, 'user-dono'));
    const sale = await h.store.transaction(scope, (tx) => h.sales.createConfirmedSaleInTransaction(tx, h.salesContext('sistema:cobranca-recorrente'), {
      idempotencyKey: `contrato-${contract.id}-${competence}`, origin: 'contrato', contractId: contract.id, partyId: h.cliente.id, items,
    }));
    const billing = await h.contracts.transaction((tx) => h.contracts.insertBillingOnce(tx, scope, {
      contractId: contract.id, competence, dueDate: `${competence}-20`, amountCents: Math.round(Number(quantity) * 520), salesDocumentId: sale.id,
    }, 'sistema'));
    return { contract, billing: billing!, sale, origin: { kind: 'contrato_ciclo' as const, id: contractCycleOriginId(contract.id, billing!.id) } };
  };

  const read = (origin: { kind: 'contrato_ciclo'; id: string }) => reader.read(undefined, scope, origin, { actorId: 'user-dono' });
  const compose = async (origin: { kind: 'contrato_ciclo'; id: string }) => composer.compose(undefined, {
    scope, actorId: 'user-dono', origin: await read(origin), type: 'nfgas', purpose: 'normal', establishmentId: MATRIZ_ID,
    knownAt: new Date(NOW),
  });

  return { ...h, gas, repository, engine, composer, reader, cycle, read, compose };
}
