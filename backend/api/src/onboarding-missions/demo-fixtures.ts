import type { BusinessBranch } from '../../../shared/src/business-branch.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';

/**
 * Dados de demonstração por ramo (F1-F3). Puros: sem banco, sem relógio (o `now` entra de fora).
 *
 * Regras:
 *   - nomes claramente fictícios ("Cliente Exemplo 1"), nada de CPF, CNPJ ou telefone;
 *   - e-mails só do domínio reservado `example.com` (RFC 2606: nunca entrega para ninguém);
 *   - produtos sem `stock` (o repositório de registros abriria movimento de estoque, que ficaria
 *     para trás ao remover a demonstração);
 *   - cada registro passa em `validateWorkspaceDomainRecord`, para o formulário real editar;
 *   - a marcação `__demo`/`__demoBatchId` entra só em `markDemoFixtures`.
 */
export const DEMO_RESOURCES = ['contacts', 'products', 'tasks', 'calendar', 'deals'] as const satisfies readonly WorkspaceRecordResource[];
export type DemoResource = (typeof DEMO_RESOURCES)[number];

export const DEMO_COUNTS: Readonly<Record<DemoResource, number>> = Object.freeze({
  contacts: 5,
  products: 5,
  tasks: 3,
  calendar: 2,
  deals: 3,
});

export const DEMO_RECORD_TOTAL = Object.values(DEMO_COUNTS).reduce((sum, value) => sum + value, 0);

export type DemoFixture = { resource: DemoResource; data: WorkspaceRecordData };

type CatalogItem = { name: string; category: string; price: number; catalogType: 'product' | 'service' };

const product = (name: string, category: string, price: number): CatalogItem => ({ name, category, price, catalogType: 'product' });
const service = (name: string, category: string, price: number): CatalogItem => ({ name, category, price, catalogType: 'service' });

const CATALOG: Readonly<Record<BusinessBranch, readonly CatalogItem[]>> = Object.freeze({
  comercio: [
    product('Produto Exemplo — Café 500 g', 'Mercearia', 18.9),
    product('Produto Exemplo — Arroz 5 kg', 'Mercearia', 27.5),
    product('Produto Exemplo — Sabonete', 'Higiene', 3.2),
    product('Produto Exemplo — Caderno', 'Papelaria', 12),
    product('Produto Exemplo — Garrafa de água', 'Bebidas', 2.5),
  ],
  servicos: [
    service('Serviço Exemplo — Consultoria (1 hora)', 'Consultoria', 180),
    service('Serviço Exemplo — Instalação', 'Instalação', 250),
    service('Serviço Exemplo — Manutenção preventiva', 'Manutenção', 320),
    service('Serviço Exemplo — Visita técnica', 'Atendimento', 120),
    service('Serviço Exemplo — Treinamento', 'Treinamento', 450),
  ],
  industria: [
    product('Produto Exemplo — Peça usinada', 'Produção', 42),
    product('Produto Exemplo — Caixa de embalagem', 'Embalagens', 3.8),
    product('Produto Exemplo — Matéria-prima (kg)', 'Insumos', 15),
    product('Produto Exemplo — Kit montado', 'Produção', 89.9),
    product('Produto Exemplo — Etiqueta', 'Embalagens', 0.35),
  ],
  misto: [
    product('Produto Exemplo — Peça de reposição', 'Peças', 35),
    product('Produto Exemplo — Acessório', 'Acessórios', 49.9),
    product('Produto Exemplo — Kit de limpeza', 'Acessórios', 22),
    service('Serviço Exemplo — Instalação', 'Instalação', 150),
    service('Serviço Exemplo — Manutenção', 'Manutenção', 200),
  ],
});

const TASKS = ['Tarefa exemplo — Ligar para o Cliente Exemplo 1', 'Tarefa exemplo — Enviar proposta', 'Tarefa exemplo — Conferir pedidos da semana'];

const EVENTS: Readonly<Record<BusinessBranch, readonly [string, 'reuniao' | 'visita' | 'servico'][]>> = Object.freeze({
  comercio: [['Compromisso exemplo — Receber fornecedor', 'reuniao'], ['Compromisso exemplo — Entrega para Cliente Exemplo 2', 'visita']],
  servicos: [['Compromisso exemplo — Atendimento do Cliente Exemplo 1', 'servico'], ['Compromisso exemplo — Visita ao Cliente Exemplo 3', 'visita']],
  industria: [['Compromisso exemplo — Reunião de produção', 'reuniao'], ['Compromisso exemplo — Visita do Cliente Exemplo 2', 'visita']],
  misto: [['Compromisso exemplo — Instalação no Cliente Exemplo 1', 'servico'], ['Compromisso exemplo — Reunião com fornecedor', 'reuniao']],
});

const DEALS: readonly { columnId: string; stage: string; value: number; probability: number }[] = [
  { columnId: 'new', stage: 'Novo lead', value: 1500, probability: 20 },
  { columnId: 'qualified', stage: 'Qualificado', value: 3200, probability: 50 },
  { columnId: 'proposal', stage: 'Proposta', value: 5400, probability: 70 },
];

const DAY = 86_400_000;

/** Dia `days` à frente de `now`, às 10h de Brasília (13h UTC), em ISO. */
function daysAhead(now: Date, days: number): string {
  const date = new Date(now.getTime() + days * DAY);
  date.setUTCHours(13, 0, 0, 0);
  return date.toISOString();
}

/** As 18 fixtures do ramo (sem ramo: o conjunto `misto`, que mostra produto e serviço). */
export function demoFixturesFor(branch: BusinessBranch | undefined, now: Date): DemoFixture[] {
  const effective: BusinessBranch = branch ?? 'misto';
  const fixtures: DemoFixture[] = [];

  for (let n = 1; n <= DEMO_COUNTS.contacts; n += 1) {
    fixtures.push({
      resource: 'contacts',
      data: {
        name: `Cliente Exemplo ${n}`,
        email: `cliente.exemplo${n}@example.com`,
        company: `Empresa Exemplo ${n}`,
        notes: 'Cliente de demonstração. Some ao remover a demonstração.',
      },
    });
  }

  CATALOG[effective].forEach((item, index) => {
    fixtures.push({
      resource: 'products',
      data: {
        name: item.name,
        category: item.category,
        price: item.price,
        catalogType: item.catalogType,
        sku: `EXEMPLO-${index + 1}`,
        description: 'Item de demonstração. Some ao remover a demonstração.',
        active: true,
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

  DEALS.forEach((deal, index) => {
    fixtures.push({
      resource: 'deals',
      data: {
        company: `Empresa Exemplo ${index + 1}`,
        contact: `Cliente Exemplo ${index + 1}`,
        value: deal.value,
        source: 'Demonstração',
        probability: deal.probability,
        owner: 'Equipe Exemplo',
        priority: 'Média',
        columnId: deal.columnId,
        columnTitle: deal.stage,
        stage: deal.stage,
        notes: 'Oportunidade de demonstração. Some ao remover a demonstração.',
      },
    });
  });

  return fixtures;
}

/** Marca cada registro com `__demo: true` e o lote (cópia; a fixture original não muda). */
export function markDemoFixtures(fixtures: readonly DemoFixture[], batchId: string): DemoFixture[] {
  return fixtures.map((fixture) => ({ resource: fixture.resource, data: { ...fixture.data, __demo: true, __demoBatchId: batchId } }));
}
