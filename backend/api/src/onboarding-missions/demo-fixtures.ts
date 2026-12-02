import type { BusinessBranch } from '../../../shared/src/business-branch.js';
import type { WorkspaceRecordData } from '../workspace-records/workspace-records.types.js';

/**
 * Dados de demonstração por ramo (F1-F3; F2-I1 no domínio novo). Puros: sem banco, sem relógio (o
 * `now` entra de fora).
 *
 * Onde cada coisa vai:
 *   - pessoas (clientes), itens do catálogo, oportunidades do funil e 2 orçamentos: domínio novo
 *     (`parties`, `catalog_items`, `crm_opportunities`, `sales_documents`), com `is_demo = true`;
 *   - tarefas e compromissos: registros genéricos (`workspace_records`, ainda não migraram).
 * Nenhuma venda, nenhum título a receber e nada em `contacts`/`products`/`deals` (recursos antigos).
 *
 * Regras:
 *   - nomes claramente fictícios ("Cliente Exemplo 1"), nada de CPF, CNPJ ou telefone;
 *   - e-mails só do domínio reservado `example.com` (RFC 2606: nunca entrega para ninguém);
 *   - dinheiro em centavos inteiros; oportunidade e orçamento apontam pessoa e item da própria carga
 *     por `ref` (o repositório troca pelo id gravado);
 *   - tarefas e compromissos passam em `validateWorkspaceDomainRecord` (o formulário real edita);
 *   - a marcação `__demo`/`__demoBatchId` entra só em `markDemoFixtures`.
 */
export const DEMO_DOMAIN_RESOURCES = ['parties', 'catalog_items', 'crm_opportunities', 'sales_quotes'] as const;
export const DEMO_WORKSPACE_RESOURCES = ['tasks', 'calendar'] as const;
export const DEMO_RESOURCES = ['parties', 'catalog_items', 'tasks', 'calendar', 'crm_opportunities', 'sales_quotes'] as const;
export type DemoResource = (typeof DEMO_RESOURCES)[number];
export type DemoDomainResource = (typeof DEMO_DOMAIN_RESOURCES)[number];
export type DemoWorkspaceResource = (typeof DEMO_WORKSPACE_RESOURCES)[number];

export const DEMO_COUNTS: Readonly<Record<DemoResource, number>> = Object.freeze({
  parties: 5,
  catalog_items: 5,
  tasks: 3,
  calendar: 2,
  crm_opportunities: 3,
  sales_quotes: 2,
});

export const DEMO_RECORD_TOTAL = Object.values(DEMO_COUNTS).reduce((sum, value) => sum + value, 0);

export type DemoFixture = { resource: DemoResource; data: WorkspaceRecordData };

/** Linha de orçamento de demonstração (quantidade inteira, preço em centavos). */
export type DemoQuoteLine = { itemRef: string; quantity: number; unitPriceCents: number };

type CatalogItem = { name: string; category: string; priceCents: number; type: 'produto' | 'servico' };

const product = (name: string, category: string, priceCents: number): CatalogItem => ({ name, category, priceCents, type: 'produto' });
const service = (name: string, category: string, priceCents: number): CatalogItem => ({ name, category, priceCents, type: 'servico' });

const CATALOG: Readonly<Record<BusinessBranch, readonly CatalogItem[]>> = Object.freeze({
  comercio: [
    product('Produto Exemplo — Café 500 g', 'Mercearia', 1890),
    product('Produto Exemplo — Arroz 5 kg', 'Mercearia', 2750),
    product('Produto Exemplo — Sabonete', 'Higiene', 320),
    product('Produto Exemplo — Caderno', 'Papelaria', 1200),
    product('Produto Exemplo — Garrafa de água', 'Bebidas', 250),
  ],
  servicos: [
    service('Serviço Exemplo — Consultoria (1 hora)', 'Consultoria', 18000),
    service('Serviço Exemplo — Instalação', 'Instalação', 25000),
    service('Serviço Exemplo — Manutenção preventiva', 'Manutenção', 32000),
    service('Serviço Exemplo — Visita técnica', 'Atendimento', 12000),
    service('Serviço Exemplo — Treinamento', 'Treinamento', 45000),
  ],
  industria: [
    product('Produto Exemplo — Peça usinada', 'Produção', 4200),
    product('Produto Exemplo — Caixa de embalagem', 'Embalagens', 380),
    product('Produto Exemplo — Matéria-prima (kg)', 'Insumos', 1500),
    product('Produto Exemplo — Kit montado', 'Produção', 8990),
    product('Produto Exemplo — Etiqueta', 'Embalagens', 35),
  ],
  misto: [
    product('Produto Exemplo — Peça de reposição', 'Peças', 3500),
    product('Produto Exemplo — Acessório', 'Acessórios', 4990),
    product('Produto Exemplo — Kit de limpeza', 'Acessórios', 2200),
    service('Serviço Exemplo — Instalação', 'Instalação', 15000),
    service('Serviço Exemplo — Manutenção', 'Manutenção', 20000),
  ],
});

const TASKS = ['Tarefa exemplo — Ligar para o Cliente Exemplo 1', 'Tarefa exemplo — Enviar proposta', 'Tarefa exemplo — Conferir pedidos da semana'];

const EVENTS: Readonly<Record<BusinessBranch, readonly [string, 'reuniao' | 'visita' | 'servico'][]>> = Object.freeze({
  comercio: [['Compromisso exemplo — Receber fornecedor', 'reuniao'], ['Compromisso exemplo — Entrega para Cliente Exemplo 2', 'visita']],
  servicos: [['Compromisso exemplo — Atendimento do Cliente Exemplo 1', 'servico'], ['Compromisso exemplo — Visita ao Cliente Exemplo 3', 'visita']],
  industria: [['Compromisso exemplo — Reunião de produção', 'reuniao'], ['Compromisso exemplo — Visita do Cliente Exemplo 2', 'visita']],
  misto: [['Compromisso exemplo — Instalação no Cliente Exemplo 1', 'servico'], ['Compromisso exemplo — Reunião com fornecedor', 'reuniao']],
});

/** Oportunidades nas três primeiras etapas abertas do funil padrão (Novo lead, Qualificado, Proposta). */
const OPPORTUNITIES: readonly { stagePosition: number; valueCents: number }[] = [
  { stagePosition: 0, valueCents: 150_000 },
  { stagePosition: 1, valueCents: 320_000 },
  { stagePosition: 2, valueCents: 540_000 },
];

/** Dois orçamentos: um rascunho e um enviado (nenhum aprovado, convertido ou venda). */
const QUOTES: readonly { partyIndex: number; status: 'rascunho' | 'enviado'; lines: readonly { itemIndex: number; quantity: number }[] }[] = [
  { partyIndex: 1, status: 'rascunho', lines: [{ itemIndex: 1, quantity: 2 }, { itemIndex: 2, quantity: 1 }] },
  { partyIndex: 2, status: 'enviado', lines: [{ itemIndex: 3, quantity: 1 }] },
];

const DAY = 86_400_000;

/** Dia `days` à frente de `now`, às 10h de Brasília (13h UTC), em ISO. */
function daysAhead(now: Date, days: number): string {
  const date = new Date(now.getTime() + days * DAY);
  date.setUTCHours(13, 0, 0, 0);
  return date.toISOString();
}

const partyRef = (n: number) => `cliente-${n}`;
const itemRef = (n: number) => `item-${n}`;

/** As 20 fixtures do ramo (sem ramo: o conjunto `misto`, que mostra produto e serviço). */
export function demoFixturesFor(branch: BusinessBranch | undefined, now: Date): DemoFixture[] {
  const effective: BusinessBranch = branch ?? 'misto';
  const catalog = CATALOG[effective];
  const fixtures: DemoFixture[] = [];

  for (let n = 1; n <= DEMO_COUNTS.parties; n += 1) {
    fixtures.push({
      resource: 'parties',
      data: {
        ref: partyRef(n),
        kind: 'pj',
        roles: ['customer'],
        name: `Cliente Exemplo ${n}`,
        tradeName: `Empresa Exemplo ${n}`,
        email: `cliente.exemplo${n}@example.com`,
        notes: 'Cliente de demonstração. Some ao remover a demonstração.',
      },
    });
  }

  catalog.forEach((item, index) => {
    fixtures.push({
      resource: 'catalog_items',
      data: {
        ref: itemRef(index + 1),
        type: item.type,
        name: item.name,
        sku: `EXEMPLO-${index + 1}`,
        unit: item.type === 'servico' ? 'SV' : 'UN',
        salePriceCents: item.priceCents,
        description: `Item de demonstração (${item.category}). Some ao remover a demonstração.`,
      },
    });
  });

  TASKS.forEach((title, index) => {
    fixtures.push({
      resource: 'tasks',
      data: { title, status: 'Pendente', priority: 'Média', owner: 'Equipe Exemplo', dueAt: daysAhead(now, index + 1), source: 'manual' },
    });
  });

  EVENTS[effective].forEach(([title, type], index) => {
    fixtures.push({
      resource: 'calendar',
      data: {
        title,
        professional: 'Profissional Exemplo',
        professionalId: 'exemplo-profissional',
        startAt: daysAhead(now, index + 2),
        durationMin: 60,
        status: 'agendado',
        type,
        origin: 'manual',
        notes: 'Compromisso de demonstração. Some ao remover a demonstração.',
      },
    });
  });

  OPPORTUNITIES.forEach((opportunity, index) => {
    fixtures.push({
      resource: 'crm_opportunities',
      data: {
        title: `Oportunidade exemplo — Empresa Exemplo ${index + 1}`,
        partyRef: partyRef(index + 1),
        valueCents: opportunity.valueCents,
        stagePosition: opportunity.stagePosition,
        notes: 'Oportunidade de demonstração. Some ao remover a demonstração.',
      },
    });
  });

  QUOTES.forEach((quote, index) => {
    const lines: DemoQuoteLine[] = quote.lines.map((line) => ({
      itemRef: itemRef(line.itemIndex),
      quantity: line.quantity,
      unitPriceCents: catalog[line.itemIndex - 1]!.priceCents,
    }));
    fixtures.push({
      resource: 'sales_quotes',
      data: {
        title: `Orçamento exemplo ${index + 1}`,
        partyRef: partyRef(quote.partyIndex),
        status: quote.status,
        validDays: 15,
        lines,
        notes: 'Orçamento de demonstração. Some ao remover a demonstração.',
      },
    });
  });

  return fixtures;
}

/** Marca cada registro com `__demo: true` e o lote (cópia; a fixture original não muda). */
export function markDemoFixtures(fixtures: readonly DemoFixture[], batchId: string): DemoFixture[] {
  return fixtures.map((fixture) => ({ resource: fixture.resource, data: { ...fixture.data, __demo: true, __demoBatchId: batchId } }));
}
