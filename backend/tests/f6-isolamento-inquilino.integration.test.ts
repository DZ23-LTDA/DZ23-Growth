import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { extractText } from 'unpdf';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { buildApp } from '../api/src/app.js';
import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import { BillingRepositoryFactory, createBillingPlanFeatures } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { RedisService } from '../api/src/redis/index.js';
import { REPORT_DATASETS } from '../api/src/reports/builder/datasets/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { StorageService } from '../api/src/storage/index.js';
import { businessToday } from '../shared/src/business-date.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StoredObject } from '../api/src/storage/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

await awayFromMidnight();

/*
 * F6-H3 (REQ-F6-026 a 030, 036 e 037): matriz de acesso e isolamento dos relatórios contra o app REAL (`buildApp`, sem nenhum repositório de
 * memória): vínculo, perfil, unidade, plano, módulo, trilha, relatório e exportação lidos do Postgres como dz23_app, com RLS forçado. Só o
 * armazenamento de arquivos é local (o CI não tem MinIO).
 *
 *   Empresas: ALFA e GAMA no mesmo inquilino; BETA noutro. As três têm o MESMO cenário, com números, nomes e ids próprios.
 *   Vigia permanente: TODA resposta deste arquivo (corpo, cabeçalhos, nome do arquivo, CSV, XLSX e PDF abertos) é varrida atrás de qualquer id,
 *   nome ou valor de outra empresa. Os ids e valores saem do banco (toda tabela com `company_id`), não de lista. O que a pessoa mandou no pedido
 *   não conta.
 *
 *   1. matriz: rota × situação do registro × perfil, com o DONO em toda rota. As rotas saem do app montado: rota sem linha reprova;
 *   2. ataque: id de outra empresa em caminho, corpo e consulta responde igual ao id que não existe (status, corpo, cabeçalhos e número de
 *      consultas no banco); destinatário e chave de repetição de outra empresa; troca de empresa; perfil rebaixado; pessoa removida;
 *   3. não interferência: muda-se SÓ o dado proibido e toda resposta de quem não pode vê-lo tem de continuar igual, em toda visão, comparação,
 *      conjunto do construtor e arquivo (outra empresa, outra unidade, outro dono, outro centro de custo, custo e contagem cega).
 * Com H3_SAIDA=<pasta>, grava a matriz e as medidas de tempo. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;

/* ------------------------------------------------------------------------------------------------
 * Pessoas
 * ---------------------------------------------------------------------------------------------- */

type Perfil = { papel: string; preset?: PresetProfileKey; grants?: readonly AccessGrant[]; centros?: readonly string[]; contas?: readonly string[]; unidades?: readonly string[] };
const de = (preset: PresetProfileKey): AccessGrant[] => PRESET_PROFILES[preset].grants.map((grant) => ({ ...grant, actions: [...grant.actions] }));
const ver = (...resources: AccessGrant['resource'][]): AccessGrant[] => resources.map((resource) => ({ resource, actions: ['view'], ownOnly: false }));
const meus = (...resources: AccessGrant['resource'][]): AccessGrant[] => resources.map((resource) => ({ resource, actions: ['view'], ownOnly: true }));
const PESSOAS = {
  dono: { papel: 'company_owner', preset: 'dono' },
  administrador: { papel: 'manager', preset: 'administrador' },
  financeiro: { papel: 'financial', preset: 'financeiro' },
  financeiro_cc1: { papel: 'financial', grants: de('financeiro'), centros: ['CC1'] },
  financeiro_conta1: { papel: 'financial', grants: de('financeiro'), contas: ['conta'] },
  contador: { papel: 'accountant', preset: 'contador' },
  vendedora: { papel: 'sales', preset: 'vendedor' },
  comprador: { papel: 'operator', preset: 'comprador' },
  estoquista: { papel: 'operator', preset: 'estoquista' },
  caixa: { papel: 'operator', preset: 'operador_caixa' },
  tecnico: { papel: 'operator', preset: 'tecnico' },
  atendente: { papel: 'operator', preset: 'atendente' },
  leitura: { papel: 'viewer', preset: 'somente_leitura' },
  // Personalizados difíceis.
  so_exportar: { papel: 'operator', grants: [...ver('reports', 'sales')] },
  so_custo: { papel: 'operator', grants: [...ver('reports', 'inventory', 'purchases')], unidades: ['U1', 'U2'] },
  carteira: { papel: 'operator', grants: [{ resource: 'reports', actions: ['view', 'create', 'edit', 'delete'], ownOnly: true }, ...meus('sales', 'customers', 'pos', 'contracts', 'finance_receivables', 'tasks', 'inbox')] },
  uma_unidade: { papel: 'operator', grants: ver('reports', 'inventory', 'pos', 'purchases', 'sales'), unidades: ['U1'] },
  sem_unidade: { papel: 'operator', grants: ver('reports', 'inventory', 'pos', 'purchases', 'sales') },
  sem_custo: { papel: 'operator', grants: ver('reports', 'inventory', 'pos', 'products', 'sales'), unidades: ['U1', 'U2'] },
  estoque_meus: { papel: 'operator', grants: [...ver('reports'), { resource: 'inventory', actions: ['view', 'edit'], ownOnly: true }], unidades: ['U1', 'U2'] },
  vazio: { papel: 'operator', grants: [] },
} as const satisfies Record<string, Perfil>;
type Pessoa = keyof typeof PESSOAS;
const COLUNAS = Object.keys(PESSOAS) as Pessoa[];
function grantsDe(quem: Pessoa): readonly AccessGrant[] {
  const perfil: Perfil = PESSOAS[quem];
  return perfil.preset ? de(perfil.preset) : perfil.grants ?? [];
}
const EMPRESAS = ['ALFA', 'BETA', 'GAMA'] as const;
type Empresa = (typeof EMPRESAS)[number];
/** Em BETA e GAMA bastam as pessoas que atacam ALFA; `ponte` trabalha em ALFA e em GAMA. */
const PESSOAS_DE: Readonly<Record<Empresa, readonly Pessoa[]>> = { ALFA: COLUNAS, BETA: ['dono', 'administrador', 'carteira'], GAMA: ['dono', 'administrador', 'carteira'] };
type Quem = `${Empresa}:${Pessoa | 'ponte'}`;

/* ------------------------------------------------------------------------------------------------
 * Armazenamento local e leitura dos arquivos
 * ---------------------------------------------------------------------------------------------- */

class ArmazenamentoLocal implements ObjectStorageClient, SignedUrlService {
  readonly objetos = new Map<string, Uint8Array>();
  async connect() { /* nada a abrir */ }
  async disconnect() { /* nada a fechar */ }
  async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objetos.set(input.key, Buffer.from(input.body)); }
  async getObject(_bucket: string, key: string): Promise<StoredObject> { return { key, body: this.objetos.get(key) ?? new Uint8Array() }; }
  async deleteObject(_bucket: string, key: string) { this.objetos.delete(key); }
  async listObjects() { return [...this.objetos.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { return `https://armazenamento.sintetico.test/${input.key}?envio`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { return `https://armazenamento.sintetico.test/${input.key}?nome=${encodeURIComponent(input.contentDisposition ?? '')}`; }
}

/** O texto de todas as partes do XLSX (cabeçalho local do ZIP: 30 bytes, nome, extra e o conteúdo comprimido). */
function textoDoXlsx(zip: Buffer): string {
  const partes: string[] = [];
  for (let at = 0; at + 30 < zip.length && zip.readUInt32LE(at) === 0x04034b50;) {
    const tamanho = zip.readUInt32LE(at + 18);
    const inicio = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    const bruto = zip.subarray(inicio, inicio + tamanho);
    partes.push((zip.readUInt16LE(at + 8) === 8 ? inflateRawSync(bruto) : bruto).toString('utf8'));
    at = inicio + tamanho;
  }
  return partes.join('\n');
}
async function abrir(tipo: string, corpo: Buffer): Promise<string> {
  if (tipo.startsWith('application/pdf')) return (await extractText(new Uint8Array(corpo), { mergePages: true })).text.replace(/\s+/gu, ' ');
  return tipo.includes('spreadsheetml') ? textoDoXlsx(corpo) : corpo.toString('utf8');
}

/* ------------------------------------------------------------------------------------------------
 * Texto das respostas
 * ---------------------------------------------------------------------------------------------- */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const INSTANTE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?|\d{2}\/\d{2}\/\d{4},?(?: às)? \d{2}:\d{2}(?::\d{2})?/gu;
const RESUMO = /[0-9a-f]{64}/giu;
/** Cabeçalhos que mudam a cada pedido e não falam do dado. */
const VOLATEIS = new Set(['date', 'x-request-id', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-dz23-export-id', 'x-dz23-export-sha256', 'content-length', 'etag']);
/** Números do texto só com os dígitos: "71.317,19", "71317.19" e 7131719 viram o mesmo. */
const numeros = (texto: string): string[] => (texto.replace(UUID, ' ').replace(RESUMO, ' ').replace(INSTANTE, ' ').match(/\d[\d.,]*\d/gu) ?? []).map((item) => item.replace(/\D/gu, ''));
/** A resposta sem o que muda a cada pedido: para comparar duas leituras. */
const estavel = (texto: string): string => texto.replace(/"requestId":"[^"]*"/gu, '').replace(INSTANTE, '<instante>').replace(RESUMO, '<resumo>');

type Resposta = { status: number; codigo: string; texto: string; cabecalhos: string; json: () => { data: Record<string, unknown> } };
type Metodo = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Pedido = { metodo: Metodo; url: string; corpo?: unknown };
const get = (url: string): Pedido => ({ metodo: 'GET', url });
const post = (url: string, corpo: unknown = {}): Pedido => ({ metodo: 'POST', url, corpo });

const LIB = '/api/reports/library';
const DEFS = '/api/reports/definitions';
const VIEWS = '/api/reports/views';
const EXPORTS = '/api/reports/exports';
const ENVIOS = '/api/reports/schedules';
const PERIODO = 'preset=mes_atual';
const hoje = businessToday(new Date(), 'America/Sao_Paulo');
const ultimoDia = new Date(Date.UTC(Number(hoje.slice(0, 4)), Number(hoje.slice(5, 7)), 0)).toISOString().slice(0, 10);
/** A DRE e o fluxo mensal só aceitam mês inteiro (R-F6-13); os outros param em hoje. */
const periodoDe = (key: string): string => (['dre_gerencial', 'fluxo_caixa'].includes(key) ? `preset=personalizado&from=${hoje.slice(0, 7)}-01&to=${ultimoDia}` : PERIODO);
const definicao = (dataset: string, measures: string[], extra: object = {}) => ({ dataset, measures, period: { preset: 'mes_atual' }, ...extra });
/** Relatórios salvos antigos (registros de workspace, F1): quem grava confere o corpo antes do registro, sem revelar nada. */
const ANTIGAS: ReadonlySet<string> = new Set(['POST /api/reports', 'GET /api/reports/:id', 'PATCH /api/reports/:id', 'DELETE /api/reports/:id']);
/** A medida mais simples de cada conjunto; conjunto novo sem linha aqui reprova. */
const MEDIDA: Readonly<Record<string, { measures: string[]; filters?: object[] }>> = {
  vendas_itens: { measures: ['faturamento_liquido'] },
  titulos_financeiros: { measures: ['valor_parcelas'], filters: [{ key: 'direcao', op: 'igual', value: 'receber' }] },
  movimentos_estoque: { measures: ['quantidade_movimentada'] },
  compras_recebimentos: { measures: ['valor_recebido'] },
  contratos: { measures: ['cobrancas_quantidade'] },
};
const simples = (dataset: string) => definicao(dataset, MEDIDA[dataset]!.measures, { filters: MEDIDA[dataset]!.filters ?? [] });

/* ------------------------------------------------------------------------------------------------
 * Filtros de cada relatório, lidos do próprio esquema (filtro novo entra sozinho)
 * ---------------------------------------------------------------------------------------------- */

const COMUNS = new Set(['period', 'comparison', 'granularity', 'page', 'pageSize']);
type EsquemaZod = { options?: unknown; def?: { innerType?: unknown; out?: unknown; element?: unknown } };
type Filtros = { shape: Record<string, { safeParse(value: unknown): { success: boolean } }> };
const formaDe = (filters: object): Filtros['shape'] => (filters as Filtros).shape;
/** Valores da lista fechada de um filtro (dentro de padrão, lista ou pré-processamento). */
function opcoes(esquema: unknown): string[] {
  const atual = esquema as EsquemaZod | undefined;
  if (!atual || typeof atual !== 'object') return [];
  if (Array.isArray(atual.options)) return atual.options.filter((item): item is string => typeof item === 'string');
  return opcoes(atual.def?.innerType ?? atual.def?.out ?? atual.def?.element);
}
const filtrosDe = (key: string) => Object.entries(formaDe(REPORTS_LIBRARY.find((report) => report.key === key)!.filters)).filter(([nome]) => !COMUNS.has(nome));
const filtrosDeId = (key: string): string[] => filtrosDe(key).filter(([, esquema]) => esquema.safeParse(randomUUID()).success && !esquema.safeParse('nao-e-uuid-!').success)
  .map(([nome]) => nome).concat(filtrosDe(key).filter(([nome]) => nome === 'vendedorId').map(([nome]) => nome));
/** Toda visão de um relatório: padrão, cada opção de cada lista fechada, análises, por mês e as duas comparações. */
function visoesDe(key: string): string[] {
  const visoes = [''];
  for (const [nome, esquema] of filtrosDe(key)) {
    for (const valor of opcoes(esquema)) visoes.push(`&${nome}=${valor}`);
    if (esquema.safeParse('true').success && !esquema.safeParse('talvez').success) visoes.push(`&${nome}=true`);
  }
  return [...visoes, '&granularity=mes', '&comparison=periodo_anterior', '&comparison=ano_anterior'];
}

/* ------------------------------------------------------------------------------------------------
 * A matriz: rota · situação → o status de cada coluna de COLUNAS, na ordem
 *   dono administrador financeiro financeiro_cc1 financeiro_conta1 contador vendedora comprador estoquista caixa tecnico atendente leitura
 *   so_exportar so_custo carteira uma_unidade sem_unidade sem_custo estoque_meus vazio
 * Estoque é da empresa inteira: com "só os seus" ali, `estoque_meus` fica sem fonte nenhuma e a biblioteca fecha.
 * Relatório salvo antigo fora do perfil responde como o que não existe (404).
 * ---------------------------------------------------------------------------------------------- */
const MATRIZ: Readonly<Record<string, string>> = {
  'GET /api/reports/library': '200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200',
  'GET /api/reports/library/:key · compras': '200 200 200 200 200 200 404 200 200 404 404 404 200 404 200 404 200 200 404 403 403',
  'GET /api/reports/library/:key · cmv': '200 200 200 200 200 200 403 200 200 403 403 404 200 404 200 404 200 200 403 403 403',
  'GET /api/reports/library/:key · contratos': '200 200 404 404 404 404 404 404 404 404 404 404 200 404 404 200 404 404 404 403 403',
  'GET /api/reports/library/:key · dre_gerencial': '200 200 200 200 200 200 404 404 404 404 404 404 200 404 404 404 404 404 404 403 403',
  'GET /api/reports/library/:key · fluxo_caixa': '200 200 200 200 200 200 404 404 404 404 404 404 200 404 404 404 404 404 404 403 403',
  'GET /api/reports/library/:key · vendas': '200 200 404 404 404 404 200 404 404 404 404 200 200 200 404 200 200 200 200 403 403',
  'GET /api/reports/library/:key · estoque': '200 200 200 200 200 200 200 200 200 200 200 404 200 404 200 404 200 200 200 403 403',
  'GET /api/reports/library/:key · movimentacoes_estoque': '200 200 200 200 200 200 200 200 200 200 200 404 200 404 200 404 200 200 200 403 403',
  'GET /api/reports/library/:key · indicadores': '200 200 200 200 200 200 404 404 404 404 404 404 200 200 200 200 200 200 200 403 403',
  'GET /api/reports/library/:key · resumo_operacional': '200 200 200 200 200 200 200 200 200 200 200 200 200 200 404 200 200 200 200 403 403',
  'GET /api/reports/library/:key · contas_do_periodo': '200 200 200 200 200 200 200 200 404 404 404 404 200 404 404 200 404 404 404 403 403',
  'GET /api/reports/library/:key · oportunidades': '200 200 404 404 404 404 200 404 404 404 404 200 200 200 404 200 200 200 200 403 403',
  'GET /api/reports/library/:key · tarefas': '200 200 404 404 404 404 200 404 404 404 404 200 200 404 404 200 404 404 404 403 403',
  'GET /api/reports/library/:key · catalogo_itens': '200 200 404 404 404 404 200 200 200 200 200 404 200 404 404 404 404 404 200 403 403',
  'GET /api/reports/library/:key · atendimentos': '200 200 404 404 404 404 200 404 404 404 404 200 200 404 404 200 404 404 404 403 403',
  'GET /api/reports/library/:key · vendas_do_caixa': '200 200 200 200 200 200 200 404 404 200 404 404 200 404 404 200 200 200 200 403 403',
  'GET /api/reports/library/:key · nao_existe': '404 404 404 404 404 404 404 404 404 404 404 404 404 404 404 404 404 404 404 403 403',
  'GET /api/reports/library/:key/export · compras': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 200 404 200 200 404 404 403',
  'GET /api/reports/library/:key/export · cmv': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 200 404 200 200 403 403 403',
  'GET /api/reports/library/:key/export · contratos': '200 200 404 404 404 404 403 403 403 403 403 403 200 404 404 200 404 404 404 404 403',
  'GET /api/reports/library/:key/export · dre_gerencial': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 404 404 404 404 404 404 403',
  'GET /api/reports/library/:key/export · fluxo_caixa': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 404 404 404 404 404 404 403',
  'GET /api/reports/library/:key/export · vendas': '200 200 404 404 404 404 403 403 403 403 403 403 200 200 404 200 200 200 200 404 403',
  'GET /api/reports/library/:key/export · estoque': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 200 404 200 200 200 403 403',
  'GET /api/reports/library/:key/export · movimentacoes_estoque': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 200 404 200 200 200 403 403',
  'GET /api/reports/library/:key/export · indicadores': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 404 403',
  'GET /api/reports/library/:key/export · resumo_operacional': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 404 200 200 200 200 404 403',
  'GET /api/reports/library/:key/export · contas_do_periodo': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 404 200 404 404 404 404 403',
  'GET /api/reports/library/:key/export · oportunidades': '200 200 404 404 404 404 403 403 403 403 403 403 200 200 404 200 200 200 200 404 403',
  'GET /api/reports/library/:key/export · tarefas': '200 200 404 404 404 404 403 403 403 403 403 403 200 404 404 200 404 404 404 404 403',
  'GET /api/reports/library/:key/export · catalogo_itens': '200 200 404 404 404 404 403 403 403 403 403 403 200 404 404 404 404 404 200 404 403',
  'GET /api/reports/library/:key/export · atendimentos': '200 200 404 404 404 404 403 403 403 403 403 403 200 404 404 200 404 404 404 404 403',
  'GET /api/reports/library/:key/export · vendas_do_caixa': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 404 200 200 200 200 404 403',
  'GET /api/reports/metrics': '200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/metrics/:key · faturamento': '200 200 200 200 200 200 200 404 404 200 404 200 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/metrics/:key · estoque_valor': '200 200 200 200 200 200 200 200 200 200 200 404 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/indicators/operational-summary': '200 200 200 200 200 200 200 200 200 200 200 200 200 200 403 200 200 200 200 403 403',
  'GET /api/reports/indicators/customer-health': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 403 200 403 403 403 403 403',
  'GET /api/reports/datasets': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'POST /api/reports/definitions/preview · vendas_itens': '200 200 403 403 403 403 403 403 403 403 403 403 200 200 403 200 200 200 200 403 403',
  'POST /api/reports/definitions/preview · titulos_financeiros': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 403 200 403 403 403 403 403',
  'POST /api/reports/definitions/preview · movimentos_estoque': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 200 403 200 200 200 403 403',
  'POST /api/reports/definitions/preview · compras_recebimentos': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 200 403 200 200 403 403 403',
  'POST /api/reports/definitions/preview · contratos': '200 200 403 403 403 403 403 403 403 403 403 403 200 403 403 200 403 403 403 403 403',
  'POST /api/reports/definitions/preview · custo do estoque': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 200 403 200 200 403 403 403',
  'POST /api/reports/definitions/preview · faturado dos contratos': '200 200 403 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403 403 403 403',
  'POST /api/reports/definitions · vendas_itens': '201 201 403 403 403 403 403 403 403 403 403 403 403 403 403 201 403 403 403 403 403',
  'POST /api/reports/definitions · titulos_financeiros': '201 201 201 201 201 201 403 403 403 403 403 403 403 403 403 201 403 403 403 403 403',
  'GET /api/reports/definitions': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/definitions/:id · própria': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'PATCH /api/reports/definitions/:id · própria': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'DELETE /api/reports/definitions/:id · própria': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'GET /api/reports/definitions/:id/run · própria': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 403 200 403 403 403 403 403',
  'GET /api/reports/definitions/:id/export · própria': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 404 200 404 404 404 404 403',
  'POST /api/reports/definitions/:id/share/preview · própria': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/definitions/:id/share · própria': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'PATCH /api/reports/views/:id · própria': '200 200 200 200 200 200 403 403 403 403 403 403 403 200 200 200 200 200 200 200 403',
  'DELETE /api/reports/views/:id · própria': '200 200 200 200 200 200 403 403 403 403 403 403 403 200 200 200 200 200 200 200 403',
  'GET /api/reports/views/:id/run · própria': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 404 403',
  'POST /api/reports/views/:id/share/preview · própria': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/views/:id/share · própria': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/definitions/:id · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'PATCH /api/reports/definitions/:id · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'DELETE /api/reports/definitions/:id · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'GET /api/reports/definitions/:id/run · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'GET /api/reports/definitions/:id/export · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'POST /api/reports/definitions/:id/share/preview · privada do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/definitions/:id/share · privada do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'PATCH /api/reports/views/:id · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 404 404 404 404 404 404 404 403',
  'DELETE /api/reports/views/:id · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 404 404 404 404 404 404 404 403',
  'GET /api/reports/views/:id/run · privada do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'POST /api/reports/views/:id/share/preview · privada do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/views/:id/share · privada do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/definitions/:id · da empresa': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'PATCH /api/reports/definitions/:id · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'DELETE /api/reports/definitions/:id · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/definitions/:id/run · da empresa': '200 200 200 200 200 200 403 403 403 403 403 403 200 403 403 200 403 403 403 403 403',
  'GET /api/reports/definitions/:id/export · da empresa': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 404 200 404 404 404 404 403',
  'POST /api/reports/definitions/:id/share/preview · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/definitions/:id/share · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'PATCH /api/reports/views/:id · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'DELETE /api/reports/views/:id · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/views/:id/run · da empresa': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 404 403',
  'POST /api/reports/views/:id/share/preview · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/views/:id/share · da empresa': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/views': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'POST /api/reports/views': '201 201 201 201 201 201 403 403 403 403 403 403 403 201 201 201 201 201 201 404 403',
  'GET /api/reports/views/:id/run · da empresa, de compras': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 200 404 200 200 404 404 403',
  'GET /api/reports/views/:id/run · da empresa, de cmv': '200 200 200 200 200 200 403 403 403 403 403 403 200 404 200 404 200 200 403 403 403',
  'POST /api/reports/exports · indicadores': '202 202 202 202 202 202 403 403 403 403 403 403 202 202 202 202 202 202 202 404 403',
  'POST /api/reports/exports · cmv': '202 202 202 202 202 202 403 403 403 403 403 403 202 404 202 404 202 202 403 403 403',
  'GET /api/reports/exports': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/exports/:id · própria': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/exports/:id/download · própria': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 403 403',
  'GET /api/reports/exports/:id · do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'GET /api/reports/exports/:id/download · do dono': '200 403 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'POST /api/reports/schedules · indicadores': '201 201 201 201 201 201 403 403 403 403 403 403 403 403 403 201 403 403 403 403 403',
  'POST /api/reports/schedules · cmv': '201 201 201 201 201 201 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'GET /api/reports/schedules': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/schedules/:id · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'PATCH /api/reports/schedules/:id · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'DELETE /api/reports/schedules/:id · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'POST /api/reports/schedules/:id/authorization/preview · próprio': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/authorize · próprio': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/pause · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'POST /api/reports/schedules/:id/resume · próprio, pausado pelo dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/schedules/:id/deliveries · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'GET /api/reports/schedules/:id · do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'PATCH /api/reports/schedules/:id · do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'DELETE /api/reports/schedules/:id · do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'POST /api/reports/schedules/:id/authorization/preview · do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/authorize · do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/pause · do dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'POST /api/reports/schedules/:id/resume · do dono, pausado pelo dono': '200 200 404 404 404 404 403 403 403 403 403 403 403 403 403 404 403 403 403 403 403',
  'GET /api/reports/schedules/:id/deliveries · do dono': '200 200 404 404 404 404 403 403 403 403 403 403 404 404 404 404 404 404 404 404 403',
  'GET /api/reports/schedules/:id · do dono, para mim': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'PATCH /api/reports/schedules/:id · do dono, para mim': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'DELETE /api/reports/schedules/:id · do dono, para mim': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/authorization/preview · do dono, para mim': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/authorize · do dono, para mim': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/pause · do dono, para mim': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'POST /api/reports/schedules/:id/resume · do dono, para mim, pausado pelo dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'GET /api/reports/schedules/:id/deliveries · do dono, para mim': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'GET /api/reports': '200 200 200 200 200 200 403 403 403 403 403 403 200 200 200 200 200 200 200 200 403',
  'POST /api/reports': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'GET /api/reports/:id · próprio': '200 200 200 200 200 200 404 404 404 404 404 404 200 200 200 200 200 200 200 200 404',
  'PATCH /api/reports/:id · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'DELETE /api/reports/:id · próprio': '200 200 200 200 200 200 403 403 403 403 403 403 403 403 403 200 403 403 403 403 403',
  'GET /api/reports/:id · do dono': '200 200 200 200 200 200 404 404 404 404 404 404 200 200 200 200 200 200 200 200 404',
  'PATCH /api/reports/:id · do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
  'DELETE /api/reports/:id · do dono': '200 200 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403 403',
};

describeWithDatabase('F6-H3: matriz de acesso e isolamento dos relatórios (app real, PostgreSQL com RLS)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const armazenamento = new ArmazenamentoLocal();
  const escopo = {} as Record<Empresa, EstoqueScope>;
  const pessoa = {} as Record<Quem, string>;
  const tokens = {} as Record<Quem, string>;
  const ids: Record<Empresa, Record<string, string>> = { ALFA: {}, BETA: {}, GAMA: {} };
  let database: DatabaseService;
  let app: Awaited<ReturnType<typeof buildApp>>;
  /** O texto de cada consulta do app no banco, sem os valores. */
  const consultas: string[] = [];
  /**
   * FIX-F6-RISCO (R-F6-54): a checagem de saúde do banco (`DatabaseService.health`) tem memória de 1 s e roda no primeiro pedido depois que
   * ela vence, seja qual for: caía ora no id alheio, ora no inexistente. A pergunta "o segundo fator já é exigido?" (`SecondFactorPolicy.enforced`) tem memória de 60 s e cai do mesmo jeito: vale
   * para o sistema inteiro, sem empresa, pessoa nem parâmetro. São as ÚNICAS consultas fora da conta, pelo texto exato; nenhuma depende do pedido.
   */
  const DO_RELOGIO: ReadonlySet<string> = new Set(['select 1', 'SELECT public.second_factor_enforced_since() AS since']);
  const consultaOriginal = Client.prototype.query;
  let numero = 100;

  /* ------------------------------------------ vigia de vazamento ------------------------------------------ */

  const donoDoId = new Map<string, Empresa>();
  const valores: Record<Empresa, Set<string>> = { ALFA: new Set(), BETA: new Set(), GAMA: new Set() };
  const vazamentos: string[] = [];

  /** Todo id e todo valor em dinheiro da empresa, em qualquer tabela com `company_id`. Lido do banco, sem lista à mão. */
  async function fotografarEmpresas(): Promise<void> {
    const colunas = (await admin.query<{ tabela: string; coluna: string; tipo: string }>(`SELECT c.table_name AS tabela, c.column_name AS coluna, c.data_type AS tipo
      FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.table_name IN (SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'company_id')
        AND ((c.column_name = 'id' AND c.data_type = 'uuid') OR c.column_name LIKE '%\\_cents' OR (c.data_type = 'numeric' AND c.numeric_scale = 2)) ORDER BY 1, 2`)).rows;
    for (const empresa of EMPRESAS) {
      const { tenantId, companyId } = escopo[empresa];
      donoDoId.set(companyId, empresa);
      await adminCompanyScope(admin, escopo[empresa]);
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [`${ids[empresa].U1},${ids[empresa].U2}`]);
      for (const { tabela, coluna, tipo } of colunas) {
        const expressao = coluna === 'id' ? 'id::text' : tipo === 'numeric' ? `(${coluna} * 100)::bigint::text` : `${coluna}::text`;
        const { rows } = await admin.query<{ valor: string | null }>(`SELECT DISTINCT ${expressao} AS valor FROM public."${tabela}" WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
        for (const { valor } of rows) {
          if (valor === null) continue;
          if (coluna === 'id') donoDoId.set(valor.toLowerCase(), empresa);
          else if (valor.replace(/\D/gu, '').length >= 6) valores[empresa].add(valor.replace(/\D/gu, ''));
        }
      }
      expect(valores[empresa].size, `${empresa}: valores achados no banco`).toBeGreaterThan(10);
    }
    donoDoId.set(escopo.BETA.tenantId, 'BETA');
    for (const [quem, id] of Object.entries(pessoa)) if (!quem.endsWith(':ponte')) donoDoId.set(id, quem.split(':')[0] as Empresa);
  }

  /** Id, nome ou valor de outra empresa em qualquer parte da resposta, salvo o que a própria pessoa escreveu no pedido. */
  function vigiar(quem: Quem, pedido: Pedido, resposta: Resposta): void {
    const minha = quem.split(':')[0] as Empresa;
    const enviado = `${pedido.url} ${JSON.stringify(pedido.corpo ?? '')}`.toLowerCase();
    const tudo = `${resposta.cabecalhos}\n${resposta.texto}`;
    const achou = (oQue: string) => vazamentos.push(`${quem} ${pedido.metodo} ${pedido.url} → ${resposta.status}: ${oQue}`);
    for (const id of tudo.match(UUID) ?? []) {
      const dono = donoDoId.get(id.toLowerCase());
      if (dono !== undefined && dono !== minha && !enviado.includes(id.toLowerCase())) achou(`id ${id} da ${dono}`);
    }
    for (const outra of EMPRESAS) {
      if (outra === minha) continue;
      if (tudo.includes(outra)) achou(`nome da ${outra}: ${tudo.slice(Math.max(0, tudo.indexOf(outra) - 40), tudo.indexOf(outra) + 20)}`);
    }
    for (const valor of new Set(numeros(tudo))) {
      for (const outra of EMPRESAS) if (outra !== minha && valores[outra].has(valor) && !valores[minha].has(valor) && !enviado.includes(valor)) achou(`valor ${valor} da ${outra}`);
    }
  }

  async function token(quem: Quem, empresas: EstoqueScope[] = [escopo[quem.split(':')[0] as Empresa]]): Promise<string> {
    const agora = Math.floor(Date.now() / 1_000);
    const papeis: JwtClaimsPayload['allowedRoles'] = ['manager'];
    return new SignJWT({ tenantId: empresas[0]!.tenantId, role: 'manager', allowedRoles: papeis, allowedCompanyIds: empresas.map((item) => ({ ...item })) } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(pessoa[quem]).setIssuedAt(agora).setExpirationTime(agora + 7_200)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function pedir(quem: Quem, pedido: Pedido, opcoesDoPedido: { token?: string } = {}): Promise<Resposta> {
    const bruto = await app.inject({
      method: pedido.metodo, url: pedido.url, headers: { authorization: `Bearer ${opcoesDoPedido.token ?? tokens[quem]}`, ...(pedido.corpo === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(pedido.corpo === undefined ? {} : { payload: JSON.stringify(pedido.corpo) }),
    });
    const texto = await abrir(String(bruto.headers['content-type'] ?? ''), bruto.rawPayload);
    const cabecalhos = JSON.stringify(Object.entries(bruto.headers).filter(([nome]) => !VOLATEIS.has(nome)).sort());
    let codigo = '';
    try { codigo = String((JSON.parse(texto) as { error?: { code?: string } }).error?.code ?? ''); } catch { /* arquivo */ }
    const resposta: Resposta = { status: bruto.statusCode, codigo, texto, cabecalhos, json: () => JSON.parse(texto) as { data: Record<string, unknown> } };
    vigiar(quem, pedido, resposta);
    return resposta;
  }
  async function ok(quem: Quem, pedido: Pedido): Promise<Record<string, unknown>> {
    const resposta = await pedir(quem, pedido);
    expect(resposta.status, `${quem} ${pedido.metodo} ${pedido.url}: ${resposta.texto.slice(0, 500)}`).toBeLessThan(300);
    return resposta.json().data;
  }
  const idDe = (data: Record<string, unknown>, nome: string): string => String((data[nome] as { id: string }).id);

  /* ------------------------------------------ cenário ------------------------------------------ */

  const ATOR: FinanceActor = { actorId: 'semeio-h3', access: 'system', via: 'api' };
  const financeiro = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const razao = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => hoje });
  /** Valor da empresa: 7 dígitos, sem zero no fim, diferente em cada empresa e em cada uso. */
  const valor = (empresa: Empresa, uso: number): number => ({ ALFA: 7, BETA: 5, GAMA: 3 })[empresa] * 1_000_000 + uso * 10_010 + { ALFA: 713, BETA: 519, GAMA: 377 }[empresa];
  const reais = (centavos: number): string => `${Math.floor(centavos / 100)}.${String(centavos % 100).padStart(2, '0')}`;
  const sha = (texto: string): string => createHash('sha256').update(texto).digest('hex');
  const unidades = (empresa: Empresa, unidade: string | null) => admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unidade ?? '']).then(() => ids[empresa]);

  async function inserir(empresa: Empresa, tabela: string, campos: Record<string, unknown>, comId = true): Promise<string> {
    const linha: Record<string, unknown> = { ...(comId ? { id: randomUUID() } : {}), tenant_id: escopo[empresa].tenantId, company_id: escopo[empresa].companyId, ...campos };
    await adminCompanyScope(admin, escopo[empresa]);
    await admin.query(`INSERT INTO public.${tabela} (${Object.keys(linha).map((nome) => `"${nome}"`).join(', ')}) VALUES (${Object.keys(linha).map((_, posicao) => `$${posicao + 1}`).join(', ')})`, Object.values(linha));
    const id = String(linha.id ?? '');
    if (id) donoDoId.set(id, empresa);
    return id;
  }
  /** Mudança direta no banco, com os gatilhos da tabela desligados só nesta transação. */
  async function plantar(empresa: Empresa, tabela: string, comando: string, parametros: unknown[]): Promise<number> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, escopo[empresa], true);
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [`${ids[empresa].U1},${ids[empresa].U2}`]);
      await admin.query(`ALTER TABLE public.${tabela} DISABLE TRIGGER USER`);
      const { rowCount } = await admin.query(comando, [escopo[empresa].tenantId, escopo[empresa].companyId, ...parametros]);
      await admin.query(`ALTER TABLE public.${tabela} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      return rowCount ?? 0;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function venda(empresa: Empresa, donoId: string, centavos: number, { cancelar = false, origin = 'manual' }: { cancelar?: boolean; origin?: string } = {}): Promise<void> {
    const repositorio = new DrizzleSalesRepository(database);
    await database.withTenantScope(escopo[empresa], async (tx) => {
      const criada = await repositorio.create(tx, escopo[empresa], {
        kind: 'venda', number: (numero += 1), status: 'confirmada', partyId: ids[empresa].cliente!, ownerId: donoId, issueDate: hoje, origin,
        items: [{ itemId: ids[empresa].produto!, description: `Item ${empresa}`, quantity: '1', unitPriceCents: centavos }],
      } as SalesDocumentDraft, 'teste:h3');
      if (cancelar) await repositorio.transition(tx, escopo[empresa], criada.id, 'cancelada', 'teste:h3', `Cancelada ${empresa}`);
    });
  }
  async function turno(empresa: Empresa, unidade: string | null, operadorId: string): Promise<{ terminal: string; turno: string }> {
    await unidades(empresa, unidade);
    const terminal = await inserir(empresa, 'pos_terminals', { business_unit_id: unidade, name: `Terminal ${empresa}`, code: `H3-${randomBytes(4).toString('hex').toUpperCase()}`, created_by: 'teste:h3', updated_by: 'teste:h3' });
    const aberto = await inserir(empresa, 'pos_cash_registers', { business_unit_id: unidade, terminal_id: terminal, operator: `Operador ${empresa}`, status: 'fechado', initial_amount: 0, initial_amount_cents: 0, opened_at: new Date(), created_by: operadorId });
    return { terminal, turno: aberto };
  }
  async function vendaDoCaixa(empresa: Empresa, local: { terminal: string; turno: string }, unidade: string | null, centavos: number): Promise<void> {
    await unidades(empresa, unidade);
    const id = await inserir(empresa, 'pos_sales', { business_unit_id: unidade, register_id: local.turno, terminal_id: local.terminal, discount: 0, subtotal: reais(centavos), total: reais(centavos), status: 'concluida',
      discount_cents: 0, subtotal_cents: centavos, total_cents: centavos, change_cents: 0, created_at: new Date(), created_by: 'teste:h3' });
    await inserir(empresa, 'pos_sale_items', { sale_id: id, product_id: ids[empresa].produto, name: `Item de caixa ${empresa}`, quantity: '1.000', unit_price: reais(centavos), unit_price_cents: centavos, discount: 0, discount_cents: 0 });
    await inserir(empresa, 'pos_sale_payments', { sale_id: id, method: 'dinheiro', amount: reais(centavos), amount_cents: centavos });
    // O espelho em Vendas, como a sincronização do PDV grava: Vendas não tem unidade, então é por aqui que a venda da outra unidade poderia escapar.
    await venda(empresa, 'sistema:pdv', centavos, { origin: 'pdv' });
  }
  async function movimento(empresa: Empresa, pedido: Omit<StockMovementRequest, 'effectKey' | 'reason' | 'lotId'>, unidade: string | null = null) {
    const [gravado] = await database.withTenantScope({ ...escopo[empresa], ...(unidade ? { businessUnitIds: [unidade] } : {}) }, (tx) => razao.post(tx, escopo[empresa], 'semeio-h3', [{ ...pedido, lotId: null, effectKey: `h3:${randomUUID()}`, reason: `Movimento ${empresa}` }]));
    return gravado!;
  }
  const origem = (kind = 'teste') => ({ kind, id: randomUUID() });

  async function compra(empresa: Empresa, unidade: string | null, deposito: string, centavos: number, criador: string): Promise<void> {
    const receiptId = randomUUID();
    const receiptLine = randomUUID();
    const sequencia = (numero += 1);
    await unidades(empresa, unidade);
    const recebido = await movimento(empresa, { kind: 'purchase_receipt', productId: ids[empresa].insumo!, locationId: deposito, qtyMilli: 10_000, valueCents: centavos, origin: { kind: 'purchase_receipt', id: receiptId, lineId: receiptLine } }, unidade);
    await unidades(empresa, unidade);
    const pedidoId = await inserir(empresa, 'purchase_orders', { business_unit_id: unidade, number: `PC-${String(sequencia).padStart(6, '0')}`, sequence_number: sequencia, status: 'recebido', supplier_party_id: ids[empresa].cliente, location_id: deposito,
      payment_terms: '[{"days":30,"percentPpm":1000000}]', goods_cents: centavos, total_cents: centavos, idempotency_key: `h3-pedido-${randomUUID()}`, request_fingerprint: sha(receiptId), version: 2,
      submitted_at: new Date(), submitted_by: criador, approved_at: new Date(), approved_by: criador, created_by: criador });
    const linha = await inserir(empresa, 'purchase_order_lines', { order_id: pedidoId, line_no: 1, product_id: ids[empresa].insumo, description: `Insumo ${empresa}`, qty: 1, purchase_unit: 'CX', conversion_factor: 10,
      unit_price_cents: centavos, line_total_cents: centavos, created_by: criador });
    await inserir(empresa, 'purchase_receipts', { id: receiptId, business_unit_id: unidade, purchase_order_id: pedidoId, supplier_party_id: ids[empresa].cliente, location_id: deposito, status: 'confirmado', goods_cents: centavos, total_cost_cents: centavos,
      idempotency_key: `h3-receb-${randomUUID()}`, request_fingerprint: sha(receiptId), confirm_idempotency_key: `h3-confirma-${randomUUID()}`, confirm_fingerprint: sha(receiptId), version: 3, confirmed_at: new Date(), confirmed_by: criador, created_by: criador });
    await inserir(empresa, 'purchase_receipt_lines', { id: receiptLine, receipt_id: receiptId, line_no: 1, order_line_id: linha, product_id: ids[empresa].insumo, qty: 1, purchase_unit: 'CX', conversion_factor: 10, stock_qty: 10,
      unit_price_cents: centavos, product_cents: centavos, cost_cents: centavos, stock_movement_id: recebido.id, created_by: criador });
  }
  async function titulo(empresa: Empresa, entrada: { direcao: 'receber' | 'pagar'; centro: string; centavos: number; donoId?: string; pago?: boolean; vencido?: boolean; conta?: string }): Promise<void> {
    const vencimento = entrada.vencido ? new Date(Date.parse(`${hoje}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : hoje;
    const documento = await database.withTenantScope(escopo[empresa], (tx) => financeiro.createDocument(tx, ATOR, escopo[empresa], {
      direction: entrada.direcao, partyId: ids[empresa].cliente!, description: `Título ${empresa}`, competenceDate: hoje, origin: 'manual', ownerId: entrada.donoId ?? ATOR.actorId,
      allocations: [{ categoryId: defaultCategoryId(escopo[empresa], entrada.direcao === 'receber' ? 'servicos' : 'aluguel'), costCenterId: ids[empresa][entrada.centro]!, amountCents: entrada.centavos }],
      installments: [{ dueDate: vencimento, amountCents: entrada.centavos }], ...(entrada.conta ? { expectedBankAccountId: ids[empresa][entrada.conta]! } : {}), idempotencyKey: `h3-titulo-${randomUUID()}`,
    }));
    if (!entrada.pago) return;
    await database.withTenantScope(escopo[empresa], (tx) => financeiro.settle(tx, ATOR, escopo[empresa], { installmentId: documento.installments[0]!.id, paidOn: hoje, bankAccountId: ids[empresa][entrada.conta ?? 'conta']!, method: 'pix', source: 'manual', idempotencyKey: `h3-baixa-${randomUUID()}` }));
  }
  async function contrato(empresa: Empresa, donoId: string, centavos: number): Promise<void> {
    const contratoId = await inserir(empresa, 'sales_contracts', { number: (numero += 1), party_id: ids[empresa].cliente, status: 'ativo', billing_frequency: 'mensal', billing_day: 10, start_date: '2026-01-01', end_mode: 'sem_fim', payment_method: 'pix',
      activated_at: '2026-01-01T12:00:00Z', owner_id: donoId, created_by: 'teste:h3', updated_by: 'teste:h3' });
    await inserir(empresa, 'sales_contract_items', { contract_id: contratoId, line_number: 1, item_id: ids[empresa].servico, description: `Mensalidade ${empresa}`, quantity: 1, unit_price: reais(centavos) }, false);
    await admin.query('BEGIN');
    try {
      const vendaId = await inserir(empresa, 'sales_documents', { kind: 'venda', number: (numero += 1), status: 'confirmada', party_id: ids[empresa].cliente, issue_date: hoje, items_total: reais(centavos), total: reais(centavos), origin: 'contrato',
        contract_id: contratoId, owner_id: donoId, created_by: 'teste:h3', updated_by: 'teste:h3' });
      await inserir(empresa, 'sales_document_items', { document_id: vendaId, position: 1, item_id: ids[empresa].servico, description: `Mensalidade ${empresa}`, quantity: 1, unit_price: reais(centavos), line_total: reais(centavos), created_by: 'teste:h3' }, false);
      await inserir(empresa, 'sales_contract_billings', { contract_id: contratoId, competence: hoje.slice(0, 7), due_date: hoje, amount: reais(centavos), sales_document_id: vendaId, status: 'gerada', created_by: 'teste:h3', updated_by: 'teste:h3' }, false);
      const documentoId = await inserir(empresa, 'fin_documents', { direction: 'receber', party_id: ids[empresa].cliente, description: `Cobrança ${empresa}`, competence_date: hoje, origin: 'contrato', origin_ref: vendaId, total_cents: centavos, installments_count: 1,
        owner_id: donoId, created_by: 'teste:h3' });
      await inserir(empresa, 'fin_allocations', { document_id: documentoId, line: 1, category_id: defaultCategoryId(escopo[empresa], 'servicos'), amount_cents: centavos, created_by: 'teste:h3' }, false);
      await inserir(empresa, 'fin_installments', { document_id: documentoId, number: 1, due_date: hoje, amount_cents: centavos, owner_id: donoId, created_by: 'teste:h3' });
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
  async function pessoaDoCadastro(empresa: Empresa, donoId: string, nome = 'Cliente'): Promise<string> {
    return inserir(empresa, 'parties', { kind: 'pj', roles: ['customer', 'supplier'], name: `${nome} ${empresa}`, document_kind: 'cnpj', document_value: `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`,
      owner_id: donoId, created_by: 'teste:h3', updated_by: 'teste:h3' });
  }
  async function atendimento(empresa: Empresa, donoId: string): Promise<void> {
    await inserir(empresa, 'workspace_records', { resource: 'tasks', data: JSON.stringify({ title: `Tarefa ${empresa}`, status: 'Pendente', priority: 'Alta', owner: `Pessoa ${empresa}`, ownerId: donoId, dueAt: hoje }) });
    await inserir(empresa, 'inbox_conversations', { queue_id: ids[empresa].fila, channel: 'web_chat', customer_name: `Contato ${empresa}`, status: 'open', assignee_actor_id: donoId });
  }
  const oportunidade = (empresa: Empresa, donoId: string, centavos: number) => inserir(empresa, 'crm_opportunities', { pipeline_id: ids[empresa].funil, stage_id: ids[empresa].etapa, title: `Obra ${empresa}`, contact_name: `Contato ${empresa}`,
    value: reais(centavos), owner_id: donoId, status: 'aberta' });

  async function criarPessoa(empresa: Empresa, nome: Pessoa | 'ponte', perfil: Perfil): Promise<void> {
    const quem: Quem = `${empresa}:${nome}`;
    const jaExiste = nome === 'ponte' ? pessoa['ALFA:ponte'] : undefined;
    const id = jaExiste ?? randomUUID();
    pessoa[quem] = id;
    const { tenantId } = escopo[empresa];
    if (!jaExiste) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [id, `h3-${id}@exemplo.test`, nome === 'ponte' ? 'Pessoa das duas empresas' : `${nome} ${empresa}`]);
      await adminCompanyScope(admin, escopo[empresa]);
      await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, id]);
    }
    let perfilId: string | null;
    if (perfil.preset) {
      await adminCompanyScope(admin, escopo[empresa]);
      perfilId = (await admin.query<{ id: string }>('SELECT id::text AS id FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, escopo[empresa].companyId, perfil.preset])).rows[0]!.id;
    } else {
      perfilId = await inserir(empresa, 'access_profiles', { name: `Perfil ${nome} ${empresa}`, is_system: false });
      for (const grant of perfil.grants ?? []) await inserir(empresa, 'access_profile_grants', { profile_id: perfilId, resource: grant.resource, actions: grant.actions, own_only: grant.ownOnly }, false);
      for (const centro of perfil.centros ?? []) await inserir(empresa, 'access_profile_scopes', { profile_id: perfilId, scope_type: 'cost_center', scope_id: ids[empresa][centro] }, false);
      for (const conta of perfil.contas ?? []) await inserir(empresa, 'access_profile_scopes', { profile_id: perfilId, scope_type: 'bank_account', scope_id: ids[empresa][conta] }, false);
    }
    await inserir(empresa, 'company_memberships', { user_id: id, role: perfil.papel, status: 'active', access_profile_id: perfilId });
    for (const unidade of perfil.unidades ?? []) await inserir(empresa, 'business_unit_memberships', { business_unit_id: ids[empresa][unidade], user_id: id, role: 'MEMBER', status: 'ACTIVE', created_by: 'teste:h3', created_at: new Date(), updated_at: new Date() });
    tokens[quem] = await token(quem);
  }

  async function semear(empresa: Empresa): Promise<void> {
    const aqui = ids[empresa];
    const alvo = escopo[empresa];
    const cadastro = new DrizzleFinanceSetupRepository();
    aqui.U1 = await createBusinessUnit(admin, alvo, `U1${randomBytes(2).toString('hex').toUpperCase()}`);
    aqui.U2 = await createBusinessUnit(admin, alvo, `U2${randomBytes(2).toString('hex').toUpperCase()}`);
    await admin.query("UPDATE public.business_units SET name = 'Unidade ' || $3 WHERE tenant_id = $1 AND company_id = $2", [alvo.tenantId, alvo.companyId, empresa]);
    await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [alvo.tenantId, alvo.companyId]);
    await database.withTenantScope(alvo, (tx) => provisionFinanceDefaults(tx, alvo));
    for (const centro of ['CC1', 'CC2']) aqui[centro] = (await database.withTenantScope(alvo, (tx) => cadastro.saveCostCenter(tx, alvo, { name: `Centro ${centro} ${empresa}` }, 'teste:h3'))).id;
    for (const [nome, conta] of [['conta', 'principal'], ['conta2', 'reserva']]) {
      aqui[nome!] = (await database.withTenantScope(alvo, (tx) => cadastro.saveBankAccount(tx, alvo, { name: `Conta ${conta} ${empresa}`, kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: valor(empresa, nome === 'conta' ? 30 : 31) }, 'teste:h3'))).id;
    }
    await adminCompanyScope(admin, alvo);
    aqui.modelo = (await admin.query<{ id: string }>('SELECT id::text AS id FROM public.fin_dre_layouts WHERE tenant_id = $1 AND company_id = $2 LIMIT 1', [alvo.tenantId, alvo.companyId])).rows[0]!.id;
    for (const nome of PESSOAS_DE[empresa]) await criarPessoa(empresa, nome, PESSOAS[nome]);

    const [eu, outra] = [pessoa[`${empresa}:carteira`], pessoa[`${empresa}:administrador`]];
    aqui.cliente = await pessoaDoCadastro(empresa, eu);
    aqui.clienteDeOutro = await pessoaDoCadastro(empresa, outra, 'Cliente de outro');
    aqui.produto = await createCatalogProduct(admin, alvo, { name: `Produto ${empresa}`, salePrice: reais(valor(empresa, 1)) });
    aqui.insumo = await createCatalogProduct(admin, alvo, { name: `Insumo ${empresa}` });
    aqui.servico = await createCatalogProduct(admin, alvo, { name: `Mensalidade ${empresa}`, type: 'servico' });

    await venda(empresa, eu, valor(empresa, 2));
    await venda(empresa, outra, valor(empresa, 3));
    await venda(empresa, outra, valor(empresa, 4), { cancelar: true });
    const [frente, loja1, loja2] = [await turno(empresa, null, eu), await turno(empresa, aqui.U1, outra), await turno(empresa, aqui.U2, outra)];
    Object.assign(aqui, { terminal: frente.terminal, turno: frente.turno, terminalU2: loja2.terminal, turnoU2: loja2.turno });
    await vendaDoCaixa(empresa, frente, null, valor(empresa, 5));
    await vendaDoCaixa(empresa, loja1, aqui.U1, valor(empresa, 6));
    await vendaDoCaixa(empresa, loja2, aqui.U2, valor(empresa, 7));

    for (const [nome, unidade] of [['deposito', null], ['depositoU1', aqui.U1], ['depositoU2', aqui.U2]] as const) {
      aqui[nome] = (await database.withTenantScope({ ...alvo, ...(unidade ? { businessUnitIds: [unidade] } : {}) }, (tx) => razao.resolveDefaultSalesLocation(tx, alvo, 'semeio-h3', unidade))).id;
      await adminCompanyScope(admin, alvo);
      await unidades(empresa, unidade);
      await admin.query("UPDATE public.inventory_locations SET name = 'Depósito ' || $2 WHERE id = $1", [aqui[nome], empresa]);
    }
    aqui.entrada = (await movimento(empresa, { kind: 'entry', productId: aqui.produto, locationId: aqui.deposito!, qtyMilli: 40_000, valueCents: valor(empresa, 8), origin: origem() })).id;
    await movimento(empresa, { kind: 'entry', productId: aqui.produto, locationId: aqui.depositoU1!, qtyMilli: 20_000, valueCents: valor(empresa, 9), origin: origem() }, aqui.U1);
    await movimento(empresa, { kind: 'entry', productId: aqui.produto, locationId: aqui.depositoU2!, qtyMilli: 30_000, valueCents: valor(empresa, 10), origin: origem() }, aqui.U2);
    await movimento(empresa, { kind: 'sale_output', productId: aqui.produto, locationId: aqui.deposito!, qtyMilli: 5_000, origin: origem('venda') });
    await movimento(empresa, { kind: 'pos_sale', productId: aqui.produto, locationId: aqui.depositoU1!, qtyMilli: 3_000, origin: origem('venda') }, aqui.U1);
    await compra(empresa, null, aqui.deposito!, valor(empresa, 11), eu);
    await compra(empresa, aqui.U2, aqui.depositoU2!, valor(empresa, 12), outra);

    await titulo(empresa, { direcao: 'receber', centro: 'CC1', centavos: valor(empresa, 13), pago: true });
    await titulo(empresa, { direcao: 'receber', centro: 'CC2', centavos: valor(empresa, 14), vencido: true });
    await titulo(empresa, { direcao: 'receber', centro: 'CC2', centavos: valor(empresa, 15), donoId: eu });
    await titulo(empresa, { direcao: 'pagar', centro: 'CC1', centavos: valor(empresa, 16) });
    await titulo(empresa, { direcao: 'pagar', centro: 'CC2', centavos: valor(empresa, 17), pago: true });
    await contrato(empresa, eu, valor(empresa, 18));
    await contrato(empresa, outra, valor(empresa, 19));
    aqui.funil = await inserir(empresa, 'crm_pipelines', { name: `Funil ${empresa}`, created_by: 'teste:h3' });
    aqui.etapa = await inserir(empresa, 'crm_stages', { pipeline_id: aqui.funil, name: `Etapa ${empresa}`, position: 0, kind: 'aberta', created_by: 'teste:h3' });
    aqui.fila = await inserir(empresa, 'inbox_queues', { name: `Fila ${empresa}` });
    await oportunidade(empresa, eu, valor(empresa, 20));
    await oportunidade(empresa, outra, valor(empresa, 21));
    await atendimento(empresa, eu);
    await atendimento(empresa, outra);
  }

  /** Pela API, como o dono: um relatório personalizado, uma visão, uma exportação e um envio, compartilhados ou autorizados. */
  async function semearRelatorios(empresa: Empresa): Promise<void> {
    const dono: Quem = `${empresa}:dono`;
    const aqui = ids[empresa];
    for (const dataset of REPORT_DATASETS.map((item) => item.key)) {
      const id = idDe(await ok(dono, post(DEFS, { name: `Personalizado ${dataset} ${empresa}`, definition: simples(dataset) })), 'definition');
      const { previewHash } = await ok(dono, post(`${DEFS}/${id}/share/preview`));
      await ok(dono, post(`${DEFS}/${id}/share`, { previewHash }));
      aqui[`def_${dataset}`] = id;
    }
    aqui.defPrivada = idDe(await ok(dono, post(DEFS, { name: `Privado ${empresa}`, definition: definicao('movimentos_estoque', ['valor_estoque'], { filters: [{ key: 'produto', op: 'em_lista', values: [aqui.produto] }] }) })), 'definition');
    aqui.visao = idDe(await ok(dono, post(VIEWS, { name: `Visão ${empresa}`, target: { kind: 'biblioteca', reportKey: 'compras' }, filters: { preset: 'mes_atual', fornecedorIds: aqui.cliente } })), 'view');
    aqui.visaoPrivada = idDe(await ok(dono, post(VIEWS, { name: `Visão privada ${empresa}`, target: { kind: 'personalizado', definitionId: aqui.def_vendas_itens }, filters: {} })), 'view');
    const { previewHash } = await ok(dono, post(`${VIEWS}/${aqui.visao}/share/preview`));
    await ok(dono, post(`${VIEWS}/${aqui.visao}/share`, { previewHash }));
    expect((await pedir(dono, get(`${LIB}/indicadores/export?format=csv&${PERIODO}`))).status).toBe(200);
    aqui.exportacao = String(((await ok(dono, get(EXPORTS))).items as Array<{ id: string }>)[0]!.id);
    aqui.exportacaoPendente = idDe(await ok(dono, post(EXPORTS, { source: { kind: 'biblioteca', reportKey: 'indicadores' }, format: 'pdf' })), 'export');
    aqui.envio = await envio(empresa, pessoa[dono], [pessoa[dono]]);
    const autorizacao = await ok(dono, post(`${ENVIOS}/${aqui.envio}/authorization/preview`));
    await ok(dono, post(`${ENVIOS}/${aqui.envio}/authorize`, { previewHash: autorizacao.previewHash }));
    aqui.antigo = await relatorioAntigo(empresa, pessoa[dono]);
    await inserir(empresa, 'report_deliveries', { schedule_id: aqui.envio, schedule_version: 1, occurrence_key: '2026-01-05T08:00', recipient_user_id: pessoa[dono], status: 'pulada', reason: 'sem_provedor', created_by: 'teste:h3' });
  }

  /* ------------------------------ registros da matriz, um por célula ------------------------------ */

  async function definicaoDe(empresa: Empresa, donoId: string, visibilidade: 'privada' | 'empresa', dataset = 'titulos_financeiros'): Promise<string> {
    const conteudo = JSON.stringify({ dimensions: [], sort: [], comparison: 'nenhuma', ...simples(dataset) });
    const id = await inserir(empresa, 'report_definitions', { owner_id: donoId, name: `Relatório ${randomUUID()} ${empresa}`, dataset_key: dataset, definition: conteudo, visibility: visibilidade, created_by: donoId });
    await inserir(empresa, 'report_definition_versions', { definition_id: id, version: 1, dataset_key: dataset, definition: conteudo, created_by: donoId });
    return id;
  }
  const visaoDe = (empresa: Empresa, donoId: string, visibilidade: 'privada' | 'empresa', reportKey = 'indicadores') => inserir(empresa, 'report_saved_views', { owner_id: donoId, name: `Visão ${randomUUID()} ${empresa}`, target_kind: 'biblioteca',
    report_key: reportKey, filters: JSON.stringify({ preset: 'mes_atual' }), visibility: visibilidade, created_by: donoId });
  async function exportacaoDe(empresa: Empresa, donoId: string, doDono: boolean): Promise<string> {
    const id = randomUUID();
    const chave = `tenants/${escopo[empresa].tenantId}/companies/${escopo[empresa].companyId}/reports/exports/${id}.csv`;
    armazenamento.objetos.set(chave, Buffer.from(`Arquivo ${empresa}`));
    return inserir(empresa, 'report_exports', { id, requested_by: donoId, source_kind: 'biblioteca', report_key: 'indicadores', filters: '{"preset":"mes_atual"}', filters_hash: sha('x'), format: 'csv', status: 'pronto', row_count: 1, byte_size: 10, sha256: sha(id),
      storage_key: chave, expires_at: new Date(Date.now() + 86_400_000), finished_at: new Date(), created_by: donoId,
      access_scope: JSON.stringify({ version: 1, isOwner: doDono, actions: ['reports:view'], ownOnly: ['reports:view'], businessUnitIds: [], costCenterIds: [], bankAccountIds: [] }) });
  }
  async function envio(empresa: Empresa, donoId: string, destinatarios: string[]): Promise<string> {
    const id = await inserir(empresa, 'report_schedules', { owner_id: donoId, name: `Envio ${randomUUID()} ${empresa}`, source_kind: 'biblioteca', report_key: 'indicadores', filters: '{"granularity":"dia","preset":"mes_atual"}', format: 'csv', frequency: 'diaria',
      local_time: '08:00', time_zone: 'America/Sao_Paulo', created_by: donoId });
    for (const destinatario of destinatarios) await inserir(empresa, 'report_schedule_recipients', { schedule_id: id, schedule_version: 1, user_id: destinatario, created_by: donoId });
    return id;
  }
  const relatorioAntigo = (empresa: Empresa, donoId: string) => inserir(empresa, 'workspace_records', { resource: 'reports', data: JSON.stringify({ recordType: 'report', name: `Relatório antigo ${empresa}`, ownerId: donoId }) });
  /** Autoriza (e pausa) pela API, como o dono. */
  async function autorizar(empresa: Empresa, id: string, pausar = false): Promise<string> {
    const dono: Quem = `${empresa}:dono`;
    const { previewHash } = await ok(dono, post(`${ENVIOS}/${id}/authorization/preview`));
    await ok(dono, post(`${ENVIOS}/${id}/authorize`, { previewHash }));
    if (pausar) await ok(dono, post(`${ENVIOS}/${id}/pause`));
    return id;
  }
  const novoEnvio = (destinatarios: string[], extra: object = {}) => ({ name: 'Envio novo', source: { kind: 'biblioteca', reportKey: 'indicadores' }, format: 'csv', filters: { preset: 'mes_atual' }, frequency: 'diaria', localTime: '08:00', recipients: destinatarios, ...extra });

  type Celula = (quem: Pessoa) => Pedido | Promise<Pedido>;
  /** `rota · situação` → o pedido de cada pessoa da ALFA. Todo registro é novo: nenhuma célula depende da anterior. */
  function casos(): Map<string, Celula> {
    const lista = new Map<string, Celula>();
    const eu = (quem: Pessoa) => pessoa[`ALFA:${quem}`];
    const dono = () => pessoa['ALFA:dono'];
    const hash = async (url: string) => (await ok('ALFA:dono', post(url))).previewHash;
    lista.set(`GET ${LIB}`, () => get(LIB));
    for (const { key } of REPORTS_LIBRARY) lista.set(`GET ${LIB}/:key · ${key}`, () => get(`${LIB}/${key}?${periodoDe(key)}`));
    lista.set(`GET ${LIB}/:key · nao_existe`, () => get(`${LIB}/nao_existe`));
    for (const { key } of REPORTS_LIBRARY) lista.set(`GET ${LIB}/:key/export · ${key}`, () => get(`${LIB}/${key}/export?format=csv&${periodoDe(key)}`));
    lista.set('GET /api/reports/metrics', () => get('/api/reports/metrics'));
    lista.set('GET /api/reports/metrics/:key · faturamento', () => get('/api/reports/metrics/faturamento'));
    lista.set('GET /api/reports/metrics/:key · estoque_valor', () => get('/api/reports/metrics/estoque_valor'));
    lista.set('GET /api/reports/indicators/operational-summary', () => get(`/api/reports/indicators/operational-summary?${PERIODO}`));
    lista.set('GET /api/reports/indicators/customer-health', () => get('/api/reports/indicators/customer-health'));
    lista.set('GET /api/reports/datasets', () => get('/api/reports/datasets'));
    for (const { key } of REPORT_DATASETS) lista.set(`POST ${DEFS}/preview · ${key}`, () => post(`${DEFS}/preview`, { definition: simples(key) }));
    lista.set(`POST ${DEFS}/preview · custo do estoque`, () => post(`${DEFS}/preview`, { definition: definicao('movimentos_estoque', ['valor_estoque']) }));
    lista.set(`POST ${DEFS}/preview · faturado dos contratos`, () => post(`${DEFS}/preview`, { definition: definicao('contratos', ['valor_faturado']) }));
    for (const dataset of ['vendas_itens', 'titulos_financeiros']) lista.set(`POST ${DEFS} · ${dataset}`, () => post(DEFS, { name: `Novo ${randomUUID()}`, definition: simples(dataset) }));
    lista.set(`GET ${DEFS}`, () => get(DEFS));
    const registros = [['própria', 'privada', eu], ['privada do dono', 'privada', dono], ['da empresa', 'empresa', dono]] as const;
    for (const [situacao, visibilidade, de] of registros) {
      const nova = (quem: Pessoa) => definicaoDe('ALFA', de(quem), visibilidade);
      lista.set(`GET ${DEFS}/:id · ${situacao}`, async (quem) => get(`${DEFS}/${await nova(quem)}`));
      lista.set(`PATCH ${DEFS}/:id · ${situacao}`, async (quem) => ({ metodo: 'PATCH', url: `${DEFS}/${await nova(quem)}`, corpo: { expectedVersion: 1, description: 'Mudou' } }));
      lista.set(`DELETE ${DEFS}/:id · ${situacao}`, async (quem) => ({ metodo: 'DELETE', url: `${DEFS}/${await nova(quem)}` }));
      lista.set(`GET ${DEFS}/:id/run · ${situacao}`, async (quem) => get(`${DEFS}/${await nova(quem)}/run`));
      lista.set(`GET ${DEFS}/:id/export · ${situacao}`, async (quem) => get(`${DEFS}/${await nova(quem)}/export?format=csv&${PERIODO}`));
      lista.set(`POST ${DEFS}/:id/share/preview · ${situacao}`, async (quem) => post(`${DEFS}/${await nova(quem)}/share/preview`));
      lista.set(`POST ${DEFS}/:id/share · ${situacao}`, async (quem) => { const id = await nova(quem); return post(`${DEFS}/${id}/share`, { previewHash: await hash(`${DEFS}/${id}/share/preview`) }); });
      const visao = (quem: Pessoa) => visaoDe('ALFA', de(quem), visibilidade);
      lista.set(`PATCH ${VIEWS}/:id · ${situacao}`, async (quem) => ({ metodo: 'PATCH', url: `${VIEWS}/${await visao(quem)}`, corpo: { expectedVersion: 1, name: 'Mudou' } }));
      lista.set(`DELETE ${VIEWS}/:id · ${situacao}`, async (quem) => ({ metodo: 'DELETE', url: `${VIEWS}/${await visao(quem)}` }));
      lista.set(`GET ${VIEWS}/:id/run · ${situacao}`, async (quem) => get(`${VIEWS}/${await visao(quem)}/run`));
      lista.set(`POST ${VIEWS}/:id/share/preview · ${situacao}`, async (quem) => post(`${VIEWS}/${await visao(quem)}/share/preview`));
      lista.set(`POST ${VIEWS}/:id/share · ${situacao}`, async (quem) => { const id = await visao(quem); return post(`${VIEWS}/${id}/share`, { previewHash: await hash(`${VIEWS}/${id}/share/preview`) }); });
    }
    lista.set(`GET ${VIEWS}`, () => get(VIEWS));
    lista.set(`POST ${VIEWS}`, () => post(VIEWS, { name: 'Visão nova', target: { kind: 'biblioteca', reportKey: 'indicadores' }, filters: { preset: 'mes_atual' } }));
    for (const reportKey of ['compras', 'cmv']) lista.set(`GET ${VIEWS}/:id/run · da empresa, de ${reportKey}`, async () => get(`${VIEWS}/${await visaoDe('ALFA', dono(), 'empresa', reportKey)}/run`));
    lista.set(`POST ${EXPORTS} · indicadores`, () => post(EXPORTS, { source: { kind: 'biblioteca', reportKey: 'indicadores' }, format: 'csv', filters: { preset: 'mes_atual' } }));
    lista.set(`POST ${EXPORTS} · cmv`, () => post(EXPORTS, { source: { kind: 'biblioteca', reportKey: 'cmv' }, format: 'csv', filters: { preset: 'mes_atual' } }));
    lista.set(`GET ${EXPORTS}`, () => get(EXPORTS));
    for (const [situacao, de] of [['própria', eu], ['do dono', dono]] as const) {
      const nova = (quem: Pessoa) => exportacaoDe('ALFA', de(quem), situacao === 'do dono');
      lista.set(`GET ${EXPORTS}/:id · ${situacao}`, async (quem) => get(`${EXPORTS}/${await nova(quem)}`));
      lista.set(`GET ${EXPORTS}/:id/download · ${situacao}`, async (quem) => get(`${EXPORTS}/${await nova(quem)}/download?modo=link`));
    }
    lista.set(`POST ${ENVIOS} · indicadores`, (quem) => post(ENVIOS, novoEnvio([eu(quem)])));
    lista.set(`POST ${ENVIOS} · cmv`, (quem) => post(ENVIOS, novoEnvio([eu(quem)], { source: { kind: 'biblioteca', reportKey: 'cmv' } })));
    lista.set(`GET ${ENVIOS}`, () => get(ENVIOS));
    const agendados = [['próprio', eu, eu], ['do dono', dono, dono], ['do dono, para mim', dono, eu]] as const;
    for (const [situacao, de, para] of agendados) {
      const novo = (quem: Pessoa) => envio('ALFA', de(quem), [para(quem)]);
      lista.set(`GET ${ENVIOS}/:id · ${situacao}`, async (quem) => get(`${ENVIOS}/${await novo(quem)}`));
      lista.set(`PATCH ${ENVIOS}/:id · ${situacao}`, async (quem) => ({ metodo: 'PATCH', url: `${ENVIOS}/${await novo(quem)}`, corpo: { expectedVersion: 1, name: 'Mudou' } }));
      lista.set(`DELETE ${ENVIOS}/:id · ${situacao}`, async (quem) => ({ metodo: 'DELETE', url: `${ENVIOS}/${await novo(quem)}` }));
      lista.set(`POST ${ENVIOS}/:id/authorization/preview · ${situacao}`, async (quem) => post(`${ENVIOS}/${await novo(quem)}/authorization/preview`));
      lista.set(`POST ${ENVIOS}/:id/authorize · ${situacao}`, async (quem) => { const id = await novo(quem); return post(`${ENVIOS}/${id}/authorize`, { previewHash: await hash(`${ENVIOS}/${id}/authorization/preview`) }); });
      lista.set(`POST ${ENVIOS}/:id/pause · ${situacao}`, async (quem) => post(`${ENVIOS}/${await autorizar('ALFA', await novo(quem))}/pause`));
      lista.set(`POST ${ENVIOS}/:id/resume · ${situacao}, pausado pelo dono`, async (quem) => post(`${ENVIOS}/${await autorizar('ALFA', await novo(quem), true)}/resume`));
      lista.set(`GET ${ENVIOS}/:id/deliveries · ${situacao}`, async (quem) => get(`${ENVIOS}/${await novo(quem)}/deliveries`));
    }
    // Os relatórios salvos antigos (registros de workspace do recurso `reports`) moram no mesmo endereço.
    lista.set('GET /api/reports', () => get('/api/reports?page=1&pageSize=5'));
    lista.set('POST /api/reports', () => post('/api/reports', { recordType: 'report', name: 'Relatório antigo novo' }));
    for (const [situacao, de] of [['próprio', eu], ['do dono', dono]] as const) {
      lista.set(`GET /api/reports/:id · ${situacao}`, async (quem) => get(`/api/reports/${await relatorioAntigo('ALFA', de(quem))}`));
      lista.set(`PATCH /api/reports/:id · ${situacao}`, async (quem) => ({ metodo: 'PATCH', url: `/api/reports/${await relatorioAntigo('ALFA', de(quem))}`, corpo: { name: 'Mudou' } }));
      lista.set(`DELETE /api/reports/:id · ${situacao}`, async (quem) => ({ metodo: 'DELETE', url: `/api/reports/${await relatorioAntigo('ALFA', de(quem))}` }));
    }
    return lista;
  }
  const rotaDe = (caso: string): string => caso.split(' · ')[0]!;
  const rotasDoApp = (): string[] => [...new Set(app.routePolicyInventory.filter((rota) => rota.path.startsWith('/api/reports') && rota.method !== 'HEAD' && rota.method !== 'OPTIONS').map((rota) => `${rota.method} ${rota.path}`))].sort();

  /* ------------------------------------------ preparo ------------------------------------------ */

  beforeAll(async () => {
    for (const [nome, conteudo] of Object.entries(validEnv())) vi.stubEnv(nome, conteudo);
    await admin.connect();
    const config = ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000', RATE_LIMIT_MAX: '1000000' }));
    database = new DatabaseService(config);
    const [doisDoInquilino, outroInquilino] = [await createTenantWithCompanies(admin, 'h3', 2), await createTenantWithCompanies(admin, 'h3', 1)];
    [escopo.ALFA, escopo.GAMA] = doisDoInquilino.scopes as [EstoqueScope, EstoqueScope];
    escopo.BETA = outroInquilino.scopes[0]!;
    for (const empresa of EMPRESAS) await admin.query('UPDATE public.companies SET name = $2, slug = $3 WHERE id::text = $1', [escopo[empresa].companyId, `Empresa ${empresa}`, `h3-${escopo[empresa].companyId}`]);

    // Plano e assinatura de verdade (o catálogo de planos só é gravável pelo migrador; o plano que já existe não é trocado).
    await ensureBillingPlansAsMigrator(migrationUrl!, ['enterprise']);
    const migrador = ConfigService.fromEnv(validEnv({ DATABASE_URL: migrationUrl, DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
    const bancoDoMigrador = new DatabaseService(migrador);
    const planos = (await new BillingRepositoryFactory(migrador, bancoDoMigrador).create()).repository;
    for (const direito of createBillingPlanFeatures((await planos.getPlanByCode('enterprise'))!)) await planos.upsertPlanFeature(direito);
    await bancoDoMigrador.shutdown();
    const cobranca = (await new BillingRepositoryFactory(config, database).create()).repository;
    const plano = (await cobranca.getPlanByCode('enterprise'))!;
    const agora = new Date().toISOString();
    for (const empresa of EMPRESAS) {
      const cliente = await cobranca.saveCustomer({ id: randomUUID(), ...escopo[empresa], email: 'h3@exemplo.test', name: 'Assinante', status: 'active', metadata: {}, createdAt: agora, updatedAt: agora });
      await cobranca.saveSubscription({ id: randomUUID(), ...escopo[empresa], billingCustomerId: cliente.id, planId: plano.id, status: 'active', interval: 'yearly', currentPeriodStart: agora,
        currentPeriodEnd: new Date(Date.now() + 300 * 86_400_000).toISOString(), cancelAtPeriodEnd: false, createdAt: agora, updatedAt: agora });
    }
    for (const empresa of EMPRESAS) await semear(empresa);
    for (const empresa of ['ALFA', 'GAMA'] as const) await criarPessoa(empresa, 'ponte', { papel: 'manager', preset: 'administrador' });

    app = await buildApp(config, database, new RedisService(config), new StorageService(config, armazenamento, armazenamento));
    await app.ready();
    for (const empresa of EMPRESAS) await semearRelatorios(empresa);
    await fotografarEmpresas();
    // Conta as consultas do app no banco: o id alheio e o inexistente têm de custar o mesmo.
    Client.prototype.query = new Proxy(consultaOriginal, { apply: (alvo, isto, argumentos) => {
      const texto = typeof argumentos[0] === 'string' ? argumentos[0] : String(argumentos[0]?.text);
      if (!DO_RELOGIO.has(texto)) consultas.push(texto);
      return Reflect.apply(alvo, isto, argumentos);
    } });
  }, 300_000);

  // Sem limpeza linha a linha: razões e trilhas são só-inserção; os inquilinos são aleatórios e o banco da integração é descartável.
  afterAll(async () => {
    Client.prototype.query = consultaOriginal;
    vi.unstubAllEnvs();
    await app?.close().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  afterEach(() => { expect(vazamentos.splice(0), 'dado de outra empresa numa resposta').toEqual([]); });

  /* ------------------------------------------ 1. matriz ------------------------------------------ */

  it('toda rota de relatório do app montado, todo relatório e todo conjunto têm linha na matriz (e nenhuma linha sobra)', () => {
    const feitos = [...casos().keys()];
    expect(rotasDoApp().length).toBeGreaterThanOrEqual(40);
    expect([...new Set(feitos.map(rotaDe))].sort()).toEqual(rotasDoApp());
    expect(Object.keys(MEDIDA)).toEqual(REPORT_DATASETS.map((item) => item.key));
    expect(Object.keys(MATRIZ).sort()).toEqual(feitos.sort());
    for (const [caso, linha] of Object.entries(MATRIZ)) expect(linha.split(' '), caso).toHaveLength(COLUNAS.length);
  });

  it('matriz: cada perfil recebe exatamente o previsto em cada rota; o 403 do perfil vem antes de ler consulta e corpo', async () => {
    const observado: Record<string, string> = {};
    const problemas: string[] = [];
    for (const [caso, celula] of casos()) {
      const decisao = ROUTE_ACCESS_INVENTORY[rotaDe(caso)];
      const exigidas = decisao?.kind === 'profile' ? decisao.checks : [];
      const linha = await Promise.all(COLUNAS.map(async (quem) => {
        const pedido = await celula(quem);
        const resposta = await pedir(`ALFA:${quem}`, pedido);
        if (resposta.status >= 500) problemas.push(`${caso} · ${quem}: ${resposta.status} ${resposta.codigo}`);
        // Negado pelo perfil (e não pelo registro): consulta e corpo impossíveis não mudam a resposta, porque nada foi lido antes do 403.
        const semAcao = !ANTIGAS.has(rotaDe(caso)) && !exigidas.some(([recurso, acao]) => grantsDe(quem).some((grant) => grant.resource === recurso && grant.actions.includes(acao)));
        if (resposta.status === 403 && ((resposta.codigo === 'AUTH_PERMISSION_DENIED' && !ANTIGAS.has(rotaDe(caso))) || (resposta.codigo === 'ACCESS_ACTION_DENIED' && semAcao))) {
          const torto = await pedir(`ALFA:${quem}`, { ...pedido, url: `${pedido.url.split('?')[0]}?page=-9&from=ontem&campo_h3=1`, ...(pedido.metodo === 'GET' || pedido.metodo === 'DELETE' ? {} : { corpo: ['torto'] }) });
          if (torto.status !== 403 || torto.codigo !== resposta.codigo) problemas.push(`${caso} · ${quem}: pedido torto respondeu ${torto.status} ${torto.codigo} antes do 403`);
        }
        return resposta.status;
      }));
      observado[caso] = linha.join(' ');
    }
    if (process.env.H3_SAIDA) {
      mkdirSync(process.env.H3_SAIDA, { recursive: true });
      writeFileSync(join(process.env.H3_SAIDA, 'matriz.json'), `${JSON.stringify(observado, null, 1)}\n`);
      writeFileSync(join(process.env.H3_SAIDA, 'matriz.md'), ['# F6-H3: matriz de acesso dos relatórios', '',
        `Gerada por \`backend/tests/f6-isolamento-inquilino.integration.test.ts\` contra o app real e o Postgres. ${Object.keys(observado).length} linhas × ${COLUNAS.length} perfis = ${Object.keys(observado).length * COLUNAS.length} células.`, '',
        `| Rota · situação | ${COLUNAS.join(' | ')} |`, `|---|${COLUNAS.map(() => '---').join('|')}|`,
        ...Object.entries(observado).map(([caso, linha]) => `| \`${caso}\` | ${linha.split(' ').join(' | ')} |`), ''].join('\n'));
    }
    expect(problemas).toEqual([]);
    expect(observado).toEqual(MATRIZ);
  }, 900_000);

  it('o que a lista oferece é o que a rota faz: `open` = abre e exporta, sem abrir não há Editar nem Compartilhar, e "criar" só com fonte (J2-D25, J2-D26)', async () => {
    type Item = { id: string; name: string; capabilities: { open: boolean; edit: boolean; archive: boolean; share: boolean } };
    type Lista = { items: Item[]; capabilities: { create: boolean }; createBlocked?: string };
    const aqui = ids.ALFA;
    const vistos = { abre: 0, fechado: 0, semFonte: 0 };
    for (const quem of COLUNAS) {
      const eu = pessoa[`ALFA:${quem}`];
      const resposta = await pedir(`ALFA:${quem}`, get(DEFS));
      if (resposta.status !== 200) continue;
      const minhas = new Set<string>([aqui.defPrivada!, ...REPORT_DATASETS.map((item) => aqui[`def_${item.key}`]!)]);
      for (const { key } of REPORT_DATASETS) minhas.add(await definicaoDe('ALFA', eu, 'privada', key));
      const visoes = new Set<string>([aqui.visao!, aqui.visaoPrivada!]);
      for (const { key } of REPORTS_LIBRARY) visoes.add(await visaoDe('ALFA', eu, 'privada', key));
      const definicoes = await ok(`ALFA:${quem}`, get(DEFS)) as unknown as Lista;
      const salvas = await ok(`ALFA:${quem}`, get(VIEWS)) as unknown as Lista;
      for (const [base, itens] of [[DEFS, definicoes.items.filter((item) => minhas.has(item.id))], [VIEWS, salvas.items.filter((item) => visoes.has(item.id))]] as const) {
        expect(itens.length, `${quem} ${base}`).toBeGreaterThanOrEqual(base === DEFS ? REPORT_DATASETS.length : REPORTS_LIBRARY.length);
        for (const item of itens) {
          const abriu = (await pedir(`ALFA:${quem}`, get(`${base}/${item.id}/run`))).status;
          // Só recusa de ACESSO fecha. 422 é visão de relatório que pede um filtro que ela não traz: abre, e a rota diz o que falta.
          expect(base === DEFS ? [200, 403] : [200, 403, 404, 422], `${quem} · ${base} · ${item.name}`).toContain(abriu);
          expect(item.capabilities.open, `${quem} · ${base} · ${item.name}: ${abriu}`).toBe(abriu === 200 || abriu === 422);
          if (base === DEFS) expect((await pedir(`ALFA:${quem}`, get(`${base}/${item.id}/export?format=csv&${PERIODO}`))).status === 200, `${quem} exporta ${item.name}`).toBe(item.capabilities.open);
          if (!item.capabilities.open) expect(item.capabilities, `${quem} · ${item.name}`).toMatchObject({ edit: false, share: false });
          vistos[item.capabilities.open ? 'abre' : 'fechado'] += 1;
        }
      }
      const conjuntos = (await ok(`ALFA:${quem}`, get('/api/reports/datasets'))).items as Array<{ key: string }>;
      const primeiro = conjuntos[0]?.key ?? REPORT_DATASETS[0]!.key;
      const criou = (await pedir(`ALFA:${quem}`, post(DEFS, { name: `Criar ${randomUUID()}`, definition: simples(primeiro) }))).status;
      expect(definicoes.capabilities.create, `${quem} cria relatório: ${criou}`).toBe(criou === 201);
      if (definicoes.createBlocked) {
        expect(conjuntos, quem).toEqual([]);
        vistos.semFonte += 1;
      }
      const envios = await pedir(`ALFA:${quem}`, get(ENVIOS));
      if (envios.status === 200 && (envios.json().data as unknown as Lista).createBlocked) expect((await ok(`ALFA:${quem}`, get(LIB))).items, quem).toEqual([]);
    }
    expect(vistos.abre).toBeGreaterThan(0);
    expect(vistos.fechado).toBeGreaterThan(0);
  }, 600_000);

  it('caminho feliz do dono: todo relatório traz linhas do cenário, conferência sem diferença e arquivo nos três formatos', async () => {
    for (const { key } of REPORTS_LIBRARY) {
      const { report } = await ok('ALFA:dono', get(`${LIB}/${key}?${periodoDe(key)}`)) as { report: { rows: unknown[]; reconciliation: Array<{ label: string; differenceCents: number }> } };
      expect(report.rows.length, key).toBeGreaterThan(0);
      for (const linha of report.reconciliation) expect(linha.differenceCents, `${key}: ${linha.label}`).toBe(0);
      for (const formato of ['csv', 'xlsx', 'pdf']) {
        const arquivo = await pedir('ALFA:dono', get(`${LIB}/${key}/export?format=${formato}&${periodoDe(key)}`));
        expect(arquivo.status, `${key} ${formato} ${arquivo.texto.slice(0, 300)}`).toBe(200);
        expect(arquivo.texto.length, `${key} ${formato}`).toBeGreaterThan(100);
        if (formato === 'pdf') expect(arquivo.texto, key).toContain('Empresa ALFA');
      }
    }
    for (const { key } of REPORT_DATASETS) {
      const { report } = await ok('ALFA:dono', post(`${DEFS}/preview`, { definition: simples(key) })) as { report: { totals: Record<string, number> } };
      expect(Object.values(report.totals)[0], key).toBeGreaterThan(0);
    }
  }, 120_000);

  /* ------------------------------------------ 2. ataques ------------------------------------------ */

  const ATACANTES: readonly Quem[] = ['BETA:dono', 'GAMA:dono', 'GAMA:administrador'];
  const comCorpo = (metodo: Metodo): boolean => metodo === 'POST' || metodo === 'PATCH';
  /** Resposta comparável: o id do pedido vira `<id>`; o que muda a cada pedido sai. Leva também as consultas feitas no banco (em ordem alfabética: há leituras em paralelo). */
  async function medir(quem: Quem, pedido: Pedido, id: string) {
    const antes = consultas.length;
    const resposta = await pedir(quem, pedido);
    const semId = (texto: string) => estavel(texto).replaceAll(id, '<id>');
    return { status: resposta.status, texto: semId(resposta.texto), cabecalhos: semId(resposta.cabecalhos), consultas: consultas.slice(antes).map(semId).sort() };
  }
  /** O id alheio e um id que não existe têm de dar a MESMA resposta, com as MESMAS consultas no banco. Sem segunda chance: diferença reprova. */
  async function indistinguivel(quem: Quem, alheio: string, pedidoDe: (id: string) => Pedido, problemas: string[], esperado?: number): Promise<void> {
    const { metodo, url, corpo } = pedidoDe(alheio);
    const onde = `${quem} ${metodo} ${url} ${JSON.stringify(corpo ?? '')}`;
    const inexistente = randomUUID();
    const alvo = await medir(quem, pedidoDe(alheio), alheio);
    const nada = await medir(quem, pedidoDe(inexistente), inexistente);
    if (esperado !== undefined && alvo.status !== esperado) problemas.push(`${onde}: esperado ${esperado}, veio ${alvo.status} ${alvo.texto.slice(0, 200)}`);
    for (const campo of ['status', 'texto', 'cabecalhos'] as const) {
      if (alvo[campo] !== nada[campo]) problemas.push(`${onde}: ${campo} ${String(alvo[campo]).slice(0, 300)} × ${String(nada[campo]).slice(0, 300)}`);
    }
    if (alvo.consultas.join('\n') !== nada.consultas.join('\n')) {
      const vezes = (lista: string[], consulta: string) => lista.filter((item) => item === consulta).length;
      const sobras = [...new Set([...alvo.consultas, ...nada.consultas])].map((consulta) => [vezes(alvo.consultas, consulta), vezes(nada.consultas, consulta), consulta] as const).filter(([a, b]) => a !== b);
      problemas.push(`${onde}: consultas ${alvo.consultas.length} × ${nada.consultas.length}: ${sobras.map(([a, b, consulta]) => `${a} × ${b} ${consulta.replace(/\s+/gu, ' ').slice(0, 200)}`).join('; ')}`);
    }
  }

  const corpoDe = (rota: string): unknown => {
    if (rota.startsWith('PATCH')) return rota === 'PATCH /api/reports/:id' ? { name: 'Tomado' } : { expectedVersion: 1, name: 'Tomado' };
    return /\/(share|authorize)$/u.test(rota) ? { previewHash: '0'.repeat(64) } : {};
  };
  const alvosDe = (rota: string): string[] => {
    const alfa = ids.ALFA;
    if (rota.includes(DEFS)) return [alfa.def_vendas_itens!, alfa.defPrivada!];
    if (rota.includes(VIEWS)) return [alfa.visao!, alfa.visaoPrivada!];
    if (rota.includes(EXPORTS)) return [alfa.exportacao!, alfa.exportacaoPendente!];
    return rota.includes(ENVIOS) ? [alfa.envio!] : [alfa.antigo!];
  };

  it('id de outra empresa no caminho de qualquer rota: 404 igual ao do id que não existe, com as mesmas consultas no banco', async () => {
    const problemas: string[] = [];
    const rotas = rotasDoApp().filter((rota) => rota.includes('/:id'));
    expect(rotas.length).toBeGreaterThanOrEqual(25);
    for (const rota of rotas) {
      const [metodo, caminho] = rota.split(' ') as [Metodo, string];
      const sufixo = caminho.endsWith('/export') ? `?format=csv&${PERIODO}` : '';
      for (const quem of ATACANTES) {
        for (const alvo of alvosDe(rota)) {
          await indistinguivel(quem, alvo, (id) => ({ metodo, url: caminho.replace(':id', id) + sufixo, ...(comCorpo(metodo) ? { corpo: corpoDe(rota) } : {}) }), problemas, 404);
        }
      }
    }
    expect(problemas).toEqual([]);
  }, 300_000);

  it('companyId de outra empresa na consulta de qualquer rota: 403, igual para empresa que existe e que não existe', async () => {
    const problemas: string[] = [];
    for (const rota of rotasDoApp()) {
      const [metodo, caminho] = rota.split(' ') as [Metodo, string];
      const url = caminho.replace(':id', randomUUID()).replace(':key', 'indicadores');
      const pedidoCom = (consulta: string): Pedido => ({ metodo, url: `${url}?${consulta}`, ...(comCorpo(metodo) ? { corpo: corpoDe(rota) } : {}) });
      for (const quem of ['BETA:dono', 'GAMA:dono'] as const) await indistinguivel(quem, escopo.ALFA.companyId, (id) => pedidoCom(`companyId=${id}`), problemas, 403);
      // Repetido, com a própria empresa na frente: nunca abre a segunda (a vigia confere a resposta).
      await pedir('GAMA:dono', pedidoCom(`companyId=${escopo.GAMA.companyId}&companyId=${escopo.ALFA.companyId}`));
    }
    expect(problemas).toEqual([]);
  }, 120_000);

  /** Que tipo de cadastro cada filtro de id recebe; filtro novo sem linha aqui reprova. */
  const TIPO_DO_FILTRO: Readonly<Record<string, string>> = {
    fornecedorIds: 'cliente', clienteIds: 'cliente', cliente: 'cliente', fornecedor: 'cliente', pessoa: 'cliente', produtoIds: 'produto', produto: 'produto', depositoIds: 'deposito', deposito: 'deposito', unidade: 'unidade',
    costCenterIds: 'centro', centro_custo: 'centro', bankAccountIds: 'conta', turnoId: 'turno', terminalId: 'terminal', vendedorId: 'vendedor', vendedor: 'vendedor', layoutId: 'modelo',
  };
  /** Cada filtro de id de todo relatório e de todo conjunto com os ids do tipo dele. */
  function filtrosCom(porTipo: Readonly<Record<string, readonly string[]>>): Array<[string, (valorDoFiltro: string) => Pedido]> {
    const tipo = (nome: string): readonly string[] => { if (!TIPO_DO_FILTRO[nome]) throw new Error(`filtro de id sem tipo: ${nome}`); return porTipo[TIPO_DO_FILTRO[nome]] ?? []; };
    const lista: Array<[string, (valorDoFiltro: string) => Pedido]> = [];
    for (const { key } of REPORTS_LIBRARY) for (const nome of filtrosDeId(key)) for (const id of tipo(nome)) lista.push([id, (item) => get(`${LIB}/${key}?${periodoDe(key)}&${nome}=${item}`)]);
    for (const dataset of REPORT_DATASETS) {
      for (const filtro of dataset.filters.filter((item) => item.valueType === 'uuid')) {
        for (const id of tipo(filtro.key)) lista.push([id, (item) => post(`${DEFS}/preview`, { definition: { ...simples(dataset.key), filters: [...(MEDIDA[dataset.key]!.filters ?? []), { key: filtro.key, op: 'em_lista', values: [item] }] } })]);
      }
    }
    return lista;
  }

  it('id de outra empresa em qualquer filtro de relatório e de conjunto: a mesma resposta do id que não existe', async () => {
    const problemas: string[] = [];
    const alfa = ids.ALFA;
    const pedidos = filtrosCom({ cliente: [alfa.cliente!], produto: [alfa.produto!, alfa.insumo!], deposito: [alfa.deposito!, alfa.depositoU2!], unidade: [alfa.U2!], centro: [alfa.CC1!], conta: [alfa.conta!], turno: [alfa.turno!],
      terminal: [alfa.terminal!], vendedor: [pessoa['ALFA:carteira']], modelo: [alfa.modelo!] });
    expect(pedidos.length).toBeGreaterThanOrEqual(30);
    for (const quem of ['BETA:dono', 'GAMA:dono'] as const) for (const [id, pedidoDe] of pedidos) await indistinguivel(quem, id, pedidoDe, problemas);
    expect(problemas).toEqual([]);
  }, 300_000);

  it('dentro da empresa: unidade, centro de custo e registro fora do acesso respondem como o que não existe', async () => {
    const problemas: string[] = [];
    const alfa = ids.ALFA;
    const fora: Array<[Quem, Record<string, string[]>]> = [
      ['ALFA:uma_unidade', { unidade: [alfa.U2!], deposito: [alfa.depositoU2!], terminal: [alfa.terminalU2!], turno: [alfa.turnoU2!] }],
      ['ALFA:sem_unidade', { unidade: [alfa.U1!, alfa.U2!], deposito: [alfa.depositoU1!, alfa.depositoU2!], terminal: [alfa.terminalU2!], turno: [alfa.turnoU2!] }],
      ['ALFA:financeiro_cc1', { centro: [alfa.CC2!] }], ['ALFA:financeiro_conta1', { conta: [alfa.conta2!] }], ['ALFA:carteira', { cliente: [alfa.clienteDeOutro!], turno: [alfa.turnoU2!] }],
    ];
    for (const [quem, porTipo] of fora) {
      for (const [id, pedidoDe] of filtrosCom(porTipo)) await indistinguivel(quem, id, pedidoDe, problemas);
      for (const alvo of [alfa.defPrivada!, alfa.visaoPrivada!, alfa.exportacao!, alfa.envio!]) {
        for (const url of [`${DEFS}/<id>`, `${DEFS}/<id>/run`, `${VIEWS}/<id>/run`, `${EXPORTS}/<id>`, `${EXPORTS}/<id>/download`, `${ENVIOS}/<id>`, `${ENVIOS}/<id>/deliveries`]) {
          await indistinguivel(quem, alvo, (id) => get(url.replace('<id>', id)), problemas, 404);
        }
      }
    }
    expect(problemas).toEqual([]);
  }, 300_000);

  it('visão, exportação e envio que apontam para coisa de outra empresa no corpo: recusados como inexistentes; destinatário de fora → 422', async () => {
    const problemas: string[] = [];
    const definicoes = [ids.ALFA.def_vendas_itens!, ids.ALFA.defPrivada!];
    const alheias = [pessoa['ALFA:dono'], pessoa['ALFA:vendedora'], pessoa['ALFA:vazio']];
    for (const quem of ATACANTES) {
      const eu = pessoa[quem];
      for (const alvo of definicoes) {
        await indistinguivel(quem, alvo, (id) => post(VIEWS, { name: 'Tomada', target: { kind: 'personalizado', definitionId: id }, filters: {} }), problemas, 404);
        await indistinguivel(quem, alvo, (id) => post(EXPORTS, { source: { kind: 'personalizado', definitionId: id }, format: 'csv' }), problemas, 404);
        await indistinguivel(quem, alvo, (id) => post(EXPORTS, { source: { kind: 'personalizado', definitionId: id, definitionVersion: 1 }, format: 'csv' }), problemas, 404);
        await indistinguivel(quem, alvo, (id) => post(ENVIOS, novoEnvio([eu], { source: { kind: 'personalizado', definitionId: id } })), problemas, 404);
      }
      for (const alheia of alheias) {
        await indistinguivel(quem, alheia, (id) => post(ENVIOS, novoEnvio([id])), problemas, 422);
        await indistinguivel(quem, alheia, (id) => post(ENVIOS, novoEnvio([eu, id])), problemas, 422);
        const meu = await envio(quem.split(':')[0] as Empresa, eu, [eu]);
        await indistinguivel(quem, alheia, (id) => ({ metodo: 'PATCH', url: `${ENVIOS}/${meu}`, corpo: { expectedVersion: 1, recipients: [id] } }), problemas, 422);
      }
    }
    expect(problemas).toEqual([]);
    // Nada foi gravado apontando para a ALFA.
    for (const empresa of ['BETA', 'GAMA'] as const) {
      await adminCompanyScope(admin, escopo[empresa]);
      const { rows } = await admin.query(`SELECT id FROM public.report_saved_views WHERE company_id = $3 AND definition_id = ANY($1::uuid[])
        UNION ALL SELECT id FROM public.report_schedule_recipients WHERE company_id = $3 AND user_id = ANY($2::text[])`, [definicoes, alheias, escopo[empresa].companyId]);
      expect(rows).toEqual([]);
    }
  }, 180_000);

  it('a mesma chave de repetição em empresas diferentes, até pela mesma pessoa: cada empresa tem o seu pedido', async () => {
    const chave = `h3-chave-${randomUUID()}`;
    const criar = (quem: Quem, nome: string): Array<[string, Pedido]> => [
      ['definition', post(DEFS, { name: `Repetido ${nome}`, definition: simples('vendas_itens'), idempotencyKey: chave })],
      ['view', post(VIEWS, { name: `Repetida ${nome}`, target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {}, idempotencyKey: chave })],
      ['export', post(EXPORTS, { source: { kind: 'biblioteca', reportKey: nome === 'um' ? 'vendas' : 'estoque' }, format: 'csv', idempotencyKey: chave })],
      ['schedule', post(ENVIOS, { ...novoEnvio([pessoa[quem]]), name: `Repetido ${nome}`, idempotencyKey: chave })],
    ];
    const vistos = new Set<string>();
    for (const [quem, nome] of [['ALFA:ponte', 'um'], ['GAMA:ponte', 'dois'], ['GAMA:dono', 'tres'], ['BETA:dono', 'quatro']] as const) {
      for (const [campo, pedido] of criar(quem, nome)) {
        const novo = await ok(quem, pedido);
        expect([novo.replayed, vistos.has(idDe(novo, campo))], `${quem} ${campo}`).toEqual([false, false]);
        vistos.add(idDe(novo, campo));
        const repetido = await ok(quem, pedido);
        expect([repetido.replayed, idDe(repetido, campo)], `${quem} ${campo}`).toEqual([true, idDe(novo, campo)]);
      }
    }
  }, 60_000);

  it('troca de empresa no meio: o token novo só vê a empresa nova, e o antigo deixa de valer', async () => {
    const quem: Quem = 'ALFA:ponte';
    const senha = `${randomBytes(18).toString('base64url')}!Aa9`;
    await app.credentials.savePasswordHash({ userId: pessoa[quem], passwordHash: await new Argon2PasswordVerifier().hashPassword(senha), passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active' });
    const origemDaTela = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
    const entrada = await app.inject({ method: 'POST', url: '/api/auth/login', headers: origemDaTela, payload: JSON.stringify({ email: `h3-${pessoa[quem]}@exemplo.test`, password: senha, companySlug: `h3-${escopo.ALFA.companyId}` }) });
    expect(entrada.statusCode, entrada.body.slice(0, 300)).toBe(200);
    const antigo = String((entrada.json() as { data: { accessToken: string } }).data.accessToken);
    const naAlfa = idDe(await ok(quem, post(DEFS, { name: 'Da ponte', definition: simples('vendas_itens') })), 'definition');
    expect((await pedir(quem, get(`${DEFS}/${naAlfa}/run`), { token: antigo })).status, 'token do login').toBe(200);
    const troca = await app.inject({ method: 'POST', url: '/api/auth/session/company', payload: JSON.stringify({ companyId: escopo.GAMA.companyId }),
      headers: { ...origemDaTela, authorization: `Bearer ${antigo}`, cookie: entrada.cookies.map((item) => `${item.name}=${item.value}`).join('; ') } });
    expect(troca.statusCode, troca.body.slice(0, 300)).toBe(200);
    const novo = String((troca.json() as { data: { accessToken: string } }).data.accessToken);
    for (const url of [`${DEFS}/${naAlfa}`, `${DEFS}/${naAlfa}/run`, `${DEFS}/${naAlfa}/export?format=csv&${PERIODO}`, `${EXPORTS}/${ids.ALFA.exportacao}/download`, `${ENVIOS}/${ids.ALFA.envio}`]) {
      expect((await pedir('GAMA:ponte', get(url), { token: novo })).status, url).toBe(404);
    }
    for (const { key } of REPORTS_LIBRARY) expect((await pedir('GAMA:ponte', get(`${LIB}/${key}?${periodoDe(key)}`), { token: novo })).status, key).toBe(200);
    expect((await pedir(quem, get(`${DEFS}/${naAlfa}`), { token: antigo })).status).toBe(401);
    // Token de uma empresa por vez: com duas (mesmo as duas da pessoa) ou com empresa em que ela não trabalha, nem abre.
    expect((await pedir(quem, get(`${LIB}/vendas?${PERIODO}`), { token: await token(quem, [escopo.ALFA, escopo.GAMA]) })).status).toBe(401);
    for (const empresas of [[escopo.ALFA], [escopo.GAMA, escopo.ALFA]]) expect((await pedir('GAMA:dono', get(`${LIB}/vendas?${PERIODO}`), { token: await token('GAMA:dono', empresas) })).status).toBe(401);
  }, 60_000);

  it('tempo de resposta: id de outra empresa e id que não existe não se separam pelo relógio', async () => {
    const mediana = (lista: number[]): number => [...lista].sort((a, b) => a - b)[Math.floor(lista.length / 2)]!;
    const medidas: string[] = [];
    for (const [url, alvo] of [[`${DEFS}/<id>/run`, ids.ALFA.def_vendas_itens!], [`${VIEWS}/<id>/run`, ids.ALFA.visao!], [`${EXPORTS}/<id>/download`, ids.ALFA.exportacao!], [`${ENVIOS}/<id>`, ids.ALFA.envio!]] as const) {
      const tempos: Record<'alheio' | 'inexistente', number[]> = { alheio: [], inexistente: [] };
      for (let volta = 0; volta < 25; volta += 1) {
        for (const tipo of volta % 2 === 0 ? ['alheio', 'inexistente'] as const : ['inexistente', 'alheio'] as const) {
          const comeco = performance.now();
          expect((await pedir('GAMA:dono', get(url.replace('<id>', tipo === 'alheio' ? alvo : randomUUID())))).status).toBe(404);
          tempos[tipo].push(performance.now() - comeco);
        }
      }
      const [alheio, inexistente] = [mediana(tempos.alheio), mediana(tempos.inexistente)];
      medidas.push(`${url}: alheio ${alheio.toFixed(1)} ms, inexistente ${inexistente.toFixed(1)} ms (medianas de 25)`);
      // A prova firme é a igualdade do número de consultas; aqui só se recusa uma diferença grosseira.
      expect(Math.abs(alheio - inexistente), url).toBeLessThan(Math.max(15, inexistente));
    }
    if (process.env.H3_SAIDA) writeFileSync(join(process.env.H3_SAIDA, 'tempos.txt'), `${medidas.join('\n')}\n`);
  }, 60_000);

  /* ------------------------------------------ 3. não interferência ------------------------------------------ */

  /** Tudo o que a pessoa consegue ler em relatórios: cada visão, comparação, conjunto × medida × dimensão e arquivo. */
  async function fotografar(quem: Quem): Promise<Map<string, string>> {
    const empresa = quem.split(':')[0] as Empresa;
    const pedidos: Pedido[] = [get(LIB), get('/api/reports/metrics'), get('/api/reports/datasets'), get(`/api/reports/indicators/operational-summary?${PERIODO}`), get('/api/reports/indicators/operational-summary?preset=todo_o_periodo'),
      get('/api/reports/indicators/customer-health'), get(`${VIEWS}/${ids[empresa].visao}/run`)];
    for (const { key } of REPORTS_LIBRARY) {
      for (const visao of visoesDe(key)) pedidos.push(get(`${LIB}/${key}?${periodoDe(key)}${visao}`));
      for (const formato of ['csv', 'xlsx', 'pdf']) pedidos.push(get(`${LIB}/${key}/export?format=${formato}&${periodoDe(key)}`));
    }
    for (const dataset of REPORT_DATASETS) {
      const id = ids[empresa][`def_${dataset.key}`];
      pedidos.push(get(`${DEFS}/${id}/run`), get(`${DEFS}/${id}/export?format=csv&${PERIODO}`));
      const recortes = dataset.key === 'titulos_financeiros' ? [[], ...['receber', 'pagar'].map((value) => [{ key: 'direcao', op: 'igual', value }])] : [[]];
      for (const medida of dataset.measures) {
        for (const dimensions of [[], ...dataset.dimensions.map((item) => [item.key])]) {
          for (const filters of recortes) pedidos.push(post(`${DEFS}/preview`, { definition: definicao(dataset.key, [medida.key], { dimensions, filters, comparison: 'periodo_anterior' }) }));
        }
      }
    }
    const foto = new Map<string, string>();
    for (let at = 0; at < pedidos.length; at += 12) {
      await Promise.all(pedidos.slice(at, at + 12).map(async (pedido) => {
        const resposta = await pedir(quem, pedido);
        if (resposta.status >= 500) throw new Error(`${quem} ${pedido.url}: ${resposta.status} ${resposta.texto.slice(0, 200)}`);
        foto.set(`${pedido.url} ${JSON.stringify(pedido.corpo ?? '')}`, `${resposta.status} ${estavel(resposta.texto)} ${resposta.cabecalhos}`);
      }));
    }
    return foto;
  }
  function diferencas(antes: Map<string, string>, depois: Map<string, string>): string[] {
    return [...antes].flatMap(([pedido, texto]) => {
      const agora = depois.get(pedido) ?? '';
      if (agora === texto) return [];
      let at = 0;
      while (agora[at] === texto[at]) at += 1;
      return [`${pedido}: "${texto.slice(Math.max(0, at - 60), at + 60)}" virou "${agora.slice(Math.max(0, at - 60), at + 60)}"`];
    });
  }
  /** Muda o que a pessoa não pode ver. O dono (controle) tem de notar; ela, não. */
  async function naoInterfere(mudar: () => Promise<void>, pessoas: readonly Pessoa[], pelaRegra?: RegExp): Promise<void> {
    const antes = new Map<Pessoa, Map<string, string>>();
    for (const quem of ['dono', ...pessoas] as const) antes.set(quem, await fotografar(`ALFA:${quem}`));
    await mudar();
    expect(diferencas(antes.get('dono')!, await fotografar('ALFA:dono')).length, 'a mudança tem de aparecer para quem pode ver').toBeGreaterThan(0);
    const percebeu: string[] = [];
    for (const quem of pessoas) percebeu.push(...diferencas(antes.get(quem)!, await fotografar(`ALFA:${quem}`)).filter((item) => !pelaRegra?.test(item)).map((item) => `${quem}: ${item}`));
    expect(percebeu, 'quem não pode ver percebeu a mudança').toEqual([]);
  }

  const outraPessoa = () => pessoa['ALFA:administrador'];
  const mudancas = {
    async unidade() {
      const alfa = ids.ALFA;
      await vendaDoCaixa('ALFA', { terminal: alfa.terminalU2!, turno: alfa.turnoU2! }, alfa.U2!, valor('ALFA', 40));
      await movimento('ALFA', { kind: 'entry', productId: alfa.insumo!, locationId: alfa.depositoU2!, qtyMilli: 9_000, valueCents: valor('ALFA', 41), origin: origem() }, alfa.U2);
      await compra('ALFA', alfa.U2!, alfa.depositoU2!, valor('ALFA', 42), outraPessoa());
    },
    async outroDono() {
      await venda('ALFA', outraPessoa(), valor('ALFA', 43));
      await vendaDoCaixa('ALFA', await turno('ALFA', null, outraPessoa()), null, valor('ALFA', 44));
      await titulo('ALFA', { direcao: 'receber', centro: 'CC1', centavos: valor('ALFA', 45), donoId: outraPessoa(), vencido: true });
      await contrato('ALFA', outraPessoa(), valor('ALFA', 46));
      await oportunidade('ALFA', outraPessoa(), valor('ALFA', 47));
      await atendimento('ALFA', outraPessoa());
      await pessoaDoCadastro('ALFA', outraPessoa());
    },
    async centroDeCusto() {
      await titulo('ALFA', { direcao: 'receber', centro: 'CC2', centavos: valor('ALFA', 48), vencido: true });
      await titulo('ALFA', { direcao: 'pagar', centro: 'CC2', centavos: valor('ALFA', 49) });
    },
    async contaBancaria() {
      await titulo('ALFA', { direcao: 'receber', centro: 'CC1', centavos: valor('ALFA', 50), conta: 'conta2', vencido: true });
      await titulo('ALFA', { direcao: 'pagar', centro: 'CC1', centavos: valor('ALFA', 51), conta: 'conta2', pago: true });
    },
    async custo() {
      const mudanca = [ids.ALFA.produto, 1_234_567];
      expect(await plantar('ALFA', 'inventory_stock_movements', `UPDATE public.inventory_stock_movements SET value_cents = value_cents + sign(quantity)::int * $4::bigint, previous_value_cents = resulting_value_cents - value_cents,
        resulting_value_cents = resulting_value_cents + sign(quantity)::int * $4::bigint WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 AND resulting_value_cents + sign(quantity)::int * $4::bigint >= 0`, mudanca)).toBeGreaterThan(3);
      expect(await plantar('ALFA', 'inventory_item_stock', 'UPDATE public.inventory_item_stock SET stock_value_cents = stock_value_cents + $4::bigint WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', mudanca)).toBe(1);
    },
    async contagem() {
      const { produto, deposito, entrada } = ids.ALFA;
      expect(await plantar('ALFA', 'inventory_stock_movements', 'UPDATE public.inventory_stock_movements SET quantity = quantity + 7.654, resulting_stock = resulting_stock + 7.654 WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [entrada])).toBe(1);
      expect(await plantar('ALFA', 'inventory_location_balances', 'UPDATE public.inventory_location_balances SET on_hand = on_hand + 7.654 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 AND location_id = $4', [produto, deposito])).toBe(1);
      expect(await plantar('ALFA', 'inventory_item_stock', 'UPDATE public.inventory_item_stock SET stock = stock + 7.654 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [produto])).toBe(1);
    },
  };

  it('outra unidade: caixa, estoque e compra da U2 não mexem no que veem a pessoa da U1, a sem unidade e o administrador sem unidade', async () => {
    await naoInterfere(mudancas.unidade, ['uma_unidade', 'sem_unidade', 'administrador']);
  }, 600_000);

  it('outro dono: venda, caixa, título, contrato, oportunidade, tarefa, conversa e cliente dos outros não mexem na própria carteira', async () => {
    await naoInterfere(mudancas.outroDono, ['carteira']);
  }, 600_000);

  it('outro centro de custo: título do CC2 não mexe no que vê quem só tem o CC1', async () => {
    await naoInterfere(mudancas.centroDeCusto, ['financeiro_cc1']);
  }, 600_000);

  it('outra conta bancária: título e baixa da conta reserva não mexem no que vê quem só tem a conta principal', async () => {
    // A DRE por competência não olha conta (só a de caixa), como na rota da F3 e como o próprio relatório avisa.
    await naoInterfere(mudancas.contaBancaria, ['financeiro_conta1'], /^\/api\/reports\/library\/dre_gerencial(?![^ ]*basis=caixa)/u);
  }, 600_000);

  it('custo oculto: mudar só o custo do estoque não muda nenhuma resposta de quem não vê custo', async () => {
    await naoInterfere(mudancas.custo, ['sem_custo', 'so_exportar', 'vendedora', 'tecnico', 'caixa']);
  }, 600_000);

  it.each([
    ['um produto em contagem', true, ['estoquista', 'so_custo', 'sem_custo', 'comprador', 'financeiro', 'leitura', 'vendedora', 'tecnico']], ['depósito inteiro em contagem', false, ['estoquista', 'so_custo', 'leitura']],
  ] as const)('contagem cega (%s): mudar só a quantidade não muda nenhuma resposta de quem conta e não aprova', async (_nome, soUmProduto, pessoas) => {
    const marca = (await admin.query<{ marca: string }>('SELECT pg_catalog.pg_current_snapshot()::text AS marca')).rows[0]!.marca;
    const id = await inserir('ALFA', 'inventory_counts', { location_id: ids.ALFA.deposito, blind: true, product_ids: soUmProduto ? [ids.ALFA.produto] : null, snapshot_mark: marca, idempotency_key: `h3-${randomUUID()}`, request_sha256: sha('contagem'), created_by: 'teste:h3' });
    try {
      await naoInterfere(mudancas.contagem, pessoas);
    } finally {
      await plantar('ALFA', 'inventory_counts', "UPDATE public.inventory_counts SET status = 'cancelada', version = version + 1, cancelled_at = now(), cancelled_by = 'teste:h3', cancel_reason = 'Fim' WHERE tenant_id = $1 AND company_id = $2 AND id = $3", [id]);
    }
  }, 900_000);

  it('outra empresa: tudo o que muda na ALFA não muda nenhuma resposta da GAMA (mesmo inquilino) nem da BETA', async () => {
    const antes = { GAMA: await fotografar('GAMA:dono'), BETA: await fotografar('BETA:dono') };
    for (const mudar of Object.values(mudancas)) await mudar();
    await fotografarEmpresas();
    for (const empresa of ['GAMA', 'BETA'] as const) expect(diferencas(antes[empresa], await fotografar(`${empresa}:dono`)), `${empresa} percebeu a ALFA`).toEqual([]);
  }, 600_000);

  /* ------------------------------------------ 4. acesso perdido com a sessão aberta ------------------------------------------ */

  it('unidade perdida, perfil rebaixado e pessoa removida valem no pedido seguinte, com o mesmo token', async () => {
    const quem: Quem = 'ALFA:uma_unidade';
    const alfa = ids.ALFA;
    const daU1 = String(valor('ALFA', 6));
    expect(numeros((await pedir(quem, get(`${LIB}/vendas_do_caixa/export?format=csv&${PERIODO}`))).texto)).toContain(daU1);
    const exportacao = String(((await ok(quem, get(EXPORTS))).items as Array<{ id: string }>)[0]!.id);
    const download = `${EXPORTS}/${exportacao}/download`;
    expect((await pedir(quem, get(download))).status).toBe(302);

    await plantar('ALFA', 'business_unit_memberships', "UPDATE public.business_unit_memberships SET status = 'REVOKED' WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3", [pessoa[quem]]);
    const semUnidade = await pedir(quem, get(`${LIB}/vendas_do_caixa?${PERIODO}`));
    expect([semUnidade.status, numeros(semUnidade.texto).includes(daU1)]).toEqual([200, false]);
    expect((await pedir(quem, get(download))).codigo).toBe('ACCESS_SCOPE_DENIED');

    await plantar('ALFA', 'company_memberships', `UPDATE public.company_memberships SET access_profile_id = (SELECT p.id FROM public.access_profiles p WHERE p.tenant_id = $1 AND p.company_id = $2 AND p.is_system AND p.preset_key = $4)
      WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3`, [pessoa[quem], 'tecnico']);
    for (const url of [EXPORTS, download, DEFS, `${DEFS}/${alfa.def_vendas_itens}/run`, `${VIEWS}/${alfa.visao}/run`, ENVIOS]) expect((await pedir(quem, get(url))).codigo, url).toBe('ACCESS_ACTION_DENIED');
    expect((await pedir(quem, get(`${LIB}/vendas?${PERIODO}`))).status).toBe(404);

    await plantar('ALFA', 'company_memberships', "UPDATE public.company_memberships SET status = 'revoked' WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3", [pessoa[quem]]);
    for (const url of [LIB, EXPORTS, download]) expect((await pedir(quem, get(url))).status, url).toBe(401);
  }, 60_000);
});
