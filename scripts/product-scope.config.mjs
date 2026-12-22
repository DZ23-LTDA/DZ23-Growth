// Escopo do produto DZ23 (PLANO-MESTRE.md, decisões D2, D3, D4, D10 e D12).
// Cada padrão é algo que NÃO pode existir no código ativo do DZ23.
// R-F5-09 (FIX-F5-O0): o GOAL V3.2 §11 traz ordem de serviço e agenda para a F5; o item "ordens-servico" (D12, v1.1)
// saiu. Os demais continuam: nenhum deles é escopo da F5 (compras, estoque, PDV/TEF, conciliação de cartões, OS,
// agenda, ficha técnica/produção, venda offline). O autoteste confere a lista item a item.
// O guarda (product-scope-guard.test.mjs) falha enquanto houver ocorrência.

export const SCANNED_ROOTS = [
  'src',
  'backend/api/src',
  'backend/shared/src',
  'backend/tests',
  'backend/scripts',
  'e2e',
  'scripts',
  '.github',
  'package.json',
  'backend/package.json',
  'backend/.env.example',
  'backend/.env.development.example',
  'backend/.env.staging.example',
  'backend/.env.production.example',
  'backend/Dockerfile',
  'vite.config.ts',
  'index.html',
  'admin.html',
  'nginx.conf',
  'nginx.admin.conf',
  'Dockerfile',
  'Dockerfile.admin',
  'packages',
  'infra',
  'ops',
];

// Arquivos que o guarda não varre. Desde a C2 as migrações são uma linha de base única e
// entram na varredura como qualquer outro arquivo.
export const IGNORED = [
  'scripts/product-scope.config.mjs',
  'scripts/product-scope-guard.test.mjs',
  // Autoteste dos padrões: contém de propósito exemplos do que o guarda precisa pegar.
  'scripts/product-scope.config.test.mjs',
  // Testes de regressão de escopo: nomeiam de propósito os provedores que não podem voltar
  // (F0-B5 e F0-B5b) para provar que o código os recusa.
  'backend/tests/integration-registry-scope.test.ts',
  'backend/tests/sofia-provider-scope.test.ts',
  'backend/tests/removed-providers-regression.test.ts',
];

// F0-D9b: dispensa por PADRÃO, não pelo arquivo inteiro. A política de configuração legada (e o
// teste dela) lista de propósito as chaves dos provedores removidos (Twilio, ElevenLabs, N8N_...)
// para RECUSÁ-LAS no ambiente da API: só esses dois padrões deixam de valer nela; Barber, segmentos,
// Woovi e todo o resto continuam varridos.
export const IGNORED_PATTERNS_BY_FILE = {
  'scripts/legacy-runtime-config-policy.mjs': ['provedores-removidos', 'n8n'],
  'scripts/legacy-runtime-config-policy.test.mjs': ['provedores-removidos', 'n8n'],
};

export const TEXT_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.sql', '.html', '.css', '.example', '.md', '.sh', '.ps1', '.conf', '.toml', ''];

// Caminhos que não podem existir.
export const FORBIDDEN_PATHS = [
  { id: 'app-mobile', caminho: 'apps/mobile', motivo: 'A v1 é web responsiva/PWA (D12).' },
  { id: 'device-hub-agent', caminho: 'device-hub-agent', motivo: 'Device Hub fora do produto (D12).' },
];

const SEGMENTOS = [
  'gym', 'pet', 'restaurant', 'gas-water', 'clinic', 'law', 'workshop', 'real-estate', 'cellstore',
  'tech-assist', 'accounting', 'factoring', 'loans', 'building-supplies', 'cleaning', 'events',
  'pharmacy', 'hospitality', 'fashion', 'store', 'barber', 'beauty',
];

export const FORBIDDEN_PATTERNS = [
  { id: 'barber', regex: /barber|barbearia|barbershop/i, motivo: 'DZ23 Barber não faz parte do DZ23 (D2).' },
  { id: 'beleza', regex: /beleza|beauty|\bsalon\b|sal[aã]o de beleza/i, motivo: 'DZ23 Beleza não faz parte do DZ23 (D2).' },
  { id: 'segmento-modulo', regex: new RegExp(`seg-(${SEGMENTOS.join('|')})\\b`), motivo: 'Módulos de segmento removidos (D12).' },
  {
    id: 'segmento-recurso',
    regex: /\b(workshop-(vehicles|inspections)|clinic-(patient-profiles|practitioners|consents|encounters)|real-estate-(properties|proposals)|cellstore-(devices|service-orders|warranties)|tech-assist-equipment|law-(cases|deadlines)|accounting-(clients|obligations|document-requests)|restaurant-(menu|tables|orders|deliveries)|gas-water-[a-z-]+|pet-(profiles|vaccinations|prescriptions)|gym-(members|plans|enrollments|checkins|collection-rules))\b/,
    motivo: 'Recursos de segmento removidos (D12).',
  },
  {
    // Identificadores em camelCase/PascalCase: o nome do segmento seguido de maiúscula ou fim de
    // palavra (GymOperationPage, gymOperationalStore, useGym, techAssistResources).
    // "Accounting" só entra em formas explícitas: o recurso de contador (v1) usa "accountant".
    id: 'segmento-codigo',
    regex: /(Gym|Pet|Restaurant|GasWater|Clinic|Law|Workshop|RealEstate|Cellstore|TechAssist)(?=[A-Z]|\b)|\b(gym|pet|restaurant|gasWater|clinic|law|workshop|realEstate|cellstore|techAssist)(?=[A-Z])|\b(gym|pet|restaurant|gas_water|clinic|law|workshop|real_estate|cellstore|tech_assist)_[a-z]|AccountingOperation|accountingOperational|useAccounting|cellstore|gasWater/,
    motivo: 'Telas, stores, hooks e serviços de segmento removidos (D12).',
  },
  {
    // Caminhos e imports de pastas/arquivos de segmento (src/services/gym.service.ts, ../gas-water/...).
    id: 'segmento-caminho',
    regex: /(^|[/'"])(gym|pet|clinic|law|workshop|restaurant|real-estate|tech-assist|accounting|gas-water|cellstore|tracking)(\/|\.service|\.schema|-access|\.types)/,
    motivo: 'Arquivos e pastas de segmento removidos (D12).',
  },
  { id: 'credito', regex: /\bcredit-(borrowers|simulations|proposals|contracts|installments|factoring|audit)\b|CreditPage|public-credit|credit\.service|creditService/i, motivo: 'Crédito fora do produto (D12).' },
  { id: 'portais', regex: /customer-portal|employee-portal|CustomerPortal|EmployeePortal|portal-cliente|portal-colaborador/i, motivo: 'Portais fora da v1 (D12).' },
  { id: 'ponto-funcionario', regex: /employee-(punch|punches|profiles|leaves|payslips|announcements)|employee_punch|EmployeePunch/i, motivo: 'Ponto e RH fora da v1 (D12).' },
  { id: 'equipe-campo', regex: /field[-_]?team|field[-_]?tracking|FieldTeam|trace\.dz23|equipe-campo/i, motivo: 'Rastreamento/equipe em campo fora do produto (D12).' },
  { id: 'device-hub', regex: /device[-_]?hub|DeviceHub|android[-_ ]?management|AndroidManagement/i, motivo: 'Device Hub e gestão Android fora do produto (D12).' },
  { id: 'assinatura-avancada', regex: /\bsigning\/|SignPage|PublicSignPage|sign\/:token|sign\.service|dz23-sign\b/, motivo: 'Assinatura eletrônica avançada fora da v1 (D12).' },
  { id: 'campanhas', regex: /CampaignsPage|campaign-operations|campaigns\.service|['"/]campaigns['"/]/i, motivo: 'Campanhas fora da v1 (D12).' },
  { id: 'recuperacao-leads', regex: /lead[-_]?recovery|LeadRecovery/i, motivo: 'Recuperação de leads sai (vira parte do funil depois).' },
  { id: 'consultas', regex: /ConsultasPage/, motivo: 'Página de consultas sai; CEP/CNPJ ficam nos formulários.' },
  { id: 'marketplace', regex: /(?<!Contract)TemplatesPage|WhiteLabelPage|white-label|ModulesPage/i, motivo: 'Marketplace, modelos e white-label fora da v1 (D12).' },
  { id: 'n8n', regex: /n8n/i, motivo: 'Automações n8n fora do produto (D12).' },
  { id: 'affiliate', regex: /affiliate/i, motivo: 'Affiliate factory fora do produto (D12).' },
  { id: 'woovi', regex: /woovi/i, motivo: 'Pagamentos só pelo Stripe (D10).' },
  // DEC-57 (F3-K1): o parceiro regulado escolhido (Asaas) entra atrás de PaymentProvider; os demais seguem fora.
  { id: 'outros-pagamentos', regex: /mercado[-_ ]?pago|mercadopago|pagar\.?me|pagarme/i, motivo: 'Pagamentos: Stripe (D10) e o parceiro regulado da DEC-57 (Asaas); outros provedores ficam fora.' },
  { id: 'outros-fiscais', regex: /enotas|plugnotas|webmania|notaas|nfe[-_.]?io\b|nfeio/i, motivo: 'Fiscal só pela Focus NFe (D4).' },
  { id: 'sofia-lab', regex: /sofia-?lab|sofia-?premium/i, motivo: 'Telas experimentais da Sofia saem.' },
  { id: 'backfill-legado', regex: /legacyBackfill/i, motivo: 'Backfill legado é código morto.' },
  {
    // F0-B5b: a Sofia usa só DeepSeek e Ollama Cloud (D22) e o canal da v1 é o WhatsApp (Meta oficial
    // e Evolution). Voz/STT/TTS, visão por terceiros, LLMs de reserva, Telegram, Twilio e os OAuth/
    // verificadores de Microsoft, Eduzz, RD Station e Meta Business não voltam.
    // "OpenAI" sozinho não entra: a API do DeepSeek é compatível com a da OpenAI e o termo descreve o
    // protocolo; entram as variáveis, os endpoints e os modelos da OpenAI.
    id: 'provedores-removidos',
    regex: /openrouter|elevenlabs|deepgram|telegram|twilio|anthropic|\bgroq\b|mistral|perplexity|\bcohere\b|\bxai\b|huggingface|\bgemini\b|GoogleAi|GOOGLE_(AI|SPEECH|TTS)_|OPENAI_[A-Z]|api\.openai\.com|gpt-realtime|OpenAi(Whisper|Tts|Vision|Document)|whisper|SofiaRealtime|eduzz|\brd_?station|meta_business|MICROSOFT_|microsoft_365|SOFIA_(STT|TTS)_|LOCAL_SPEECH|GoogleSpeech|SofiaMediaDelivery|OpenAi(SofiaLlm|Embedding)Provider|gpt-4o|sofia-realtime|realtime\/calls|\bgrok-|\bclaude-\d/i,
    // F0-B6: entram também voz e mídia (SOFIA_STT_*, SOFIA_TTS_*, LOCAL_SPEECH*, GoogleSpeech,
    // SofiaMediaDelivery), os provedores OpenAI de LLM/embedding, gpt-4o/grok-/claude- e meta_business.
    motivo: 'Provedores de IA, voz, canal e OAuth fora da v1 (D22, F0-B5b).',
  },
];

// F0-D9 (A25): identificadores do ambiente ANTIGO que não podem voltar ao código: o projeto do
// Supabase Cloud usado antes da v1 e o IP do servidor antigo. Diferente dos padrões acima, esta
// varredura olha o repositório inteiro (arquivos versionados e novos ainda não versionados), não só
// as raízes de código; só a documentação em Markdown (docs/) e o próprio guarda podem citar esses valores.
// F0-D9b: entre os octetos do IP vale qualquer forma de "ponto" que aparece em código e
// configuração: ponto puro, ponto escapado em regex (\.) ou em string (\\.), hífen de hostname
// (ec2-150-230-...), sublinhado, %2E de URL codificada e [.] de texto "desarmado". Octeto colado a
// outro dígito não conta (1150..., ...2110).
const SEPARADOR_IP = String.raw`(?:\\*\.|-|_|%2e|\[\.\])`;
const IP_ANTIGO = ['150', '230', '85', '211'].join(SEPARADOR_IP);

export const LEGACY_ENVIRONMENT_PATTERNS = [
  { id: 'supabase-antigo', regex: /ldenvqayxdgxkiawcgqu/i, motivo: 'Projeto do Supabase Cloud antigo: o DZ23 usa o banco próprio da plataforma (F0).' },
  { id: 'servidor-antigo', regex: new RegExp(String.raw`(?<!\d)${IP_ANTIGO}(?!\d)`, 'i'), motivo: 'Servidor antigo (Coolify) desativado: nada aponta para ele (F0).' },
];

// F0-D9b: liberados só a documentação (Markdown em docs/) e o próprio guarda.
// Qualquer outro arquivo em docs/ (JSON, YAML etc.) é varrido.
export const LEGACY_ENVIRONMENT_ALLOWED = [
  'docs/**/*.md',
  'scripts/product-scope.config.mjs',
  'scripts/product-scope-guard.test.mjs',
  'scripts/product-scope.config.test.mjs',
];

export function legacyEnvironmentAllowed(rel) {
  return LEGACY_ENVIRONMENT_ALLOWED.some((padrao) => {
    if (padrao === 'docs/**/*.md') return rel.startsWith('docs/') && rel.endsWith('.md');
    if (padrao.endsWith('/**')) return rel.startsWith(padrao.slice(0, -2));
    return rel === padrao;
  });
}
