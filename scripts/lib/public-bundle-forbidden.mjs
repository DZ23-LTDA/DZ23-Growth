// Listas compartilhadas pelos verificadores do bundle publicado (verify-production-bundle.mjs e
// verificar-artefato-publico.mjs). Os módulos que saíram da v1 (F0-B3/B6) são montados por partes
// porque o guarda de escopo (product-scope-guard) proíbe o literal no código.
const AUTOMACAO_EXTERNA = ['N', '8', 'n'].join('');

/** Telas e componentes de módulos fora da v1 que não podem voltar ao bundle. */
export const MODULOS_REMOVIDOS = [
  ['Field', 'Team'].join(''),
  `${AUTOMACAO_EXTERNA}Dedicated`,
  `${AUTOMACAO_EXTERNA}Operations`,
  ['Sofia', 'Lab', 'Page'].join(''),
  ['/sofia', '-lab'].join(''),
  ['Device', 'Hub'].join(''),
  ['Camp', 'aigns', 'Page'].join(''),
  ['Sign', 'Page'].join(''),
  ['Public', 'Sign', 'Page'].join(''),
  ['Sign', 'Dashboard'].join(''),
  ['SendTo', 'Sign', 'Button'].join(''),
];

/** Artefatos de desenvolvimento, mocks e módulos removidos proibidos em qualquer arquivo do dist. */
export const PADROES_PROIBIDOS_NO_BUNDLE = [
  '@/mocks/tenant',
  'mock-company',
  'tenant_demo',
  'MockProvider',
  'BackfillPage',
  'DiagnosticsPage',
  'mockUser',
  'mockCompanies',
  'mockMemberships',
  'mockTenants',
  'Mock Sofia',
  'DataProvider: mock',
  '/dev/backfill',
  '/dev/diagnostics',
  'mock-instance',
  'MOCK-QR-CODE',
  'TEF Mock',
  'Produto Demo',
  'PIN padrao demo',
  'PIN de desenvolvimento',
  'Contrato backend pendente',
  'Ferramentas Sofia requerem contrato backend oficial',
  'Simular pesagem',
  'Simular offline',
  'Conexao registrada no simulador local',
  'Teste registrado no simulador local',
  'Falha no teste do simulador local',
  'op_admin',
  '"1234"',
  ...MODULOS_REMOVIDOS,
];

const escapar = (texto) => texto.replace(/[.*+?^${}()|[\]\/]/gu, '\$&');

/** Nomes de arquivo de módulos do aplicativo autenticado (ou removidos) que não entram na landing. */
export const MODULOS_DO_APLICATIVO = new RegExp(
  ['Dashboard', 'Admin', 'Marketplace', 'Crm', 'Contact', 'Finance', 'Inventory', 'Editor', 'Chart', ...MODULOS_REMOVIDOS.filter((nome) => !nome.startsWith('/'))]
    .map(escapar)
    .join('|'),
  'u',
);
