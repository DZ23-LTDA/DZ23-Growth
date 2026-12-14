// Testa os próprios padrões do guarda de escopo: o que eles precisam pegar e o que não podem pegar.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FORBIDDEN_PATTERNS } from './product-scope.config.mjs';

const algumPadrao = (texto) => FORBIDDEN_PATTERNS.filter(({ regex }) => regex.test(texto)).map(({ id }) => id);

const PRECISA_PEGAR = [
  'GymOperationPage',
  'gymOperationalStore',
  'useGym',
  'usePetHooks',
  'techAssistResources',
  'gymAccessEvents',
  'GymAccessError',
  'RealEstateOperationPage',
  'AccountingOperationPage',
  'src/services/gym.service.ts',
  'src/services/real-estate.service.ts',
  'src/services/tech-assist.service.ts',
  'src/services/hooks/useAccounting.ts',
  'backend/api/src/gym/gym-access.schema.ts',
  "import { x } from '../gas-water/service'",
  'runLegacyBackfill',
  'id="creditpage-campo-valor"',
  'data-testid="campaignspage-header"',
  '"White-label, SLA e API ilimitada"',
  'location /device-hub {',
  'backend/api/src/tracking/tracking.errors.ts',
  'src/components/tracking/FieldTeamPanel.tsx',
  'gym_access_events',
  "nicho: 'pet_shop'",
  // F0-B5b: provedores removidos da plataforma (D22, canal só WhatsApp).
  'OPENROUTER_API_KEY',
  "baseUrl: 'https://openrouter.ai/api/v1'",
  'ElevenLabsTtsProvider',
  'DEEPGRAM_API_KEY',
  "app.post('/api/webhooks/telegram'",
  'TELEGRAM_BOT_TOKEN',
  'twilio-rotation-verifier.adapter.ts',
  'TWILIO_AUTH_TOKEN',
  'AnthropicSofiaLlmProvider',
  'https://api.groq.com/openai/v1',
  'MISTRAL_API_KEY',
  "provider: 'perplexity'",
  "provider: 'cohere'",
  "provider: 'xai'",
  'HUGGINGFACE_API_KEY',
  'GoogleAiSofiaLlmProvider',
  'gemini-1.5-flash',
  'OPENAI_API_KEY',
  'https://api.openai.com/v1/realtime/calls',
  "model: 'gpt-realtime'",
  'OpenAiWhisperSttProvider',
  'SofiaRealtimeSidebandService',
  'GOOGLE_SPEECH_API_KEY',
  'GOOGLE_TTS_API_KEY',
  'GOOGLE_AI_API_KEY',
  'EDUZZ_CLIENT_ID',
  'RDSTATION_CLIENT_SECRET',
  'rd_station',
  'META_BUSINESS_APP_SECRET',
  'MICROSOFT_CLIENT_ID',
  "'microsoft_365'",
  // F0-B6: marketplace de modelos (só o ContractTemplatesPage fica) e equipe em campo no nginx.
  'AutomationTemplatesPage',
  'MarketplaceTemplatesPage',
  "import { TemplatesPage } from './TemplatesPage'",
  '~^[^:]+:/equipe-campo$ 1;',
  // F0-B6 (auditorias da B5b): voz, mídia e LLMs de terceiros que não voltam.
  'SOFIA_STT_PROVIDER',
  'SOFIA_TTS_VOICE',
  'LOCAL_SPEECH_URL',
  'LOCAL_SPEECH_ENABLED',
  'GoogleSpeechSttProvider',
  'SofiaMediaDeliveryService',
  'OpenAiSofiaLlmProvider',
  'OpenAiEmbeddingProvider',
  "model: 'gpt-4o'",
  "SOFIA_LLM_MODEL=gpt-4o-mini",
  "import { x } from './sofia-realtime.service'",
  "fetch('/v1/realtime/calls')",
  "model: 'grok-2'",
  "model: 'claude-3-5-sonnet'",
  "'meta_business'",
  'meta_business_app_id',
  // R-F5-09: o que continua proibido mesmo com a OS na F5 (recurso de OS de segmento, Barber).
  'cellstore-service-orders',
  'src/services/barbershop.service.ts',
];

const NAO_PODE_PEGAR = [
  "'dinheiro','pix','cartao','fiado','crediario'",
  'paymentMethod: crediario',
  'products',
  'storageGb',
  'accountantInvite',
  'trackEvent(analytics)',
  'utm_campaign',
  'petrol',
  'lawsuitFreeText',
  'events: []',
  'src/services/finance.service.ts',
  "headers['X-DZ23-Signature']",
  'creditCardBrand',
  'backend/api/src/analytics/analytics.service.ts',
  'trackPageView',
  // Núcleo: cabeçalho de assinatura dos webhooks e a biblioteca de modelos de contrato.
  "'x-dz23-signature': `sha256=${signature}`",
  'ContractTemplatesPage',
  // F0-B5b: o que fica (DeepSeek, Ollama Cloud, WhatsApp Meta/Evolution) e palavras comuns.
  'openapi:generate',
  'backend/openapi.json',
  'OpenApiDocument',
  'DEEPSEEK_API_KEY',
  "provider: 'deepseek'",
  'ollama_cloud',
  'OLLAMA_CLOUD_URL',
  'meta_whatsapp',
  'Gerenciador de Negócios da Meta (Meta Business)',
  'Para Gmail ou Microsoft, use uma senha de aplicativo quando exigido.',
  'stay coherent without ad-hoc invalidation',
  'Modelos compatíveis com a API OpenAI.',
  'realtimeUpdates',
  'grokking',
  'cardstation',
  // F0-B6: o que fica.
  'meta_whatsapp_phone_number_id',
  'Meta Business Suite',
  '.claude/agents/auditor-codex.md',
  'claude-code',
  "SOFIA_LLM_MODEL=deepseek-flash",
  'SOFIA_LLM_PROVIDER',
  'realtimeChannel',
  // R-F5-09 (GOAL V3.2 §11): ordem de serviço e agenda são da F5; o código da E1 não pode ser acusado.
  'backend/api/src/plugins/service-orders.ts',
  'backend/api/src/service-orders/orders/order.repository.ts',
  "app.register(serviceOrdersPlugin, { prefix: '/api/service-orders' })",
  'f5-ordens-servico.ts',
  'WorkOrdersPage',
];

test('escopo varre as pastas certas e o device-hub-agent está proibido', async () => {
  const { SCANNED_ROOTS, FORBIDDEN_PATHS, TEXT_EXTENSIONS } = await import('./product-scope.config.mjs');
  for (const raiz of ['device-hub-agent', 'infra', 'ops', 'packages', 'nginx.conf', 'nginx.admin.conf', 'Dockerfile', 'Dockerfile.admin', 'admin.html']) {
    assert.ok(SCANNED_ROOTS.includes(raiz) || FORBIDDEN_PATHS.some((p) => p.caminho === raiz), `${raiz} fora do escopo`);
  }
  assert.ok(FORBIDDEN_PATHS.some((p) => p.caminho === 'device-hub-agent'));
  for (const ext of ['.md', '.sh', '.ps1', '.conf', '.toml']) assert.ok(TEXT_EXTENSIONS.includes(ext), `extensão ${ext} não lida`);
});

for (const texto of PRECISA_PEGAR) {
  test(`pega: ${texto}`, () => {
    assert.ok(algumPadrao(texto).length > 0, `nenhum padrão pegou "${texto}"`);
  });
}

for (const texto of NAO_PODE_PEGAR) {
  test(`não pega: ${texto}`, () => {
    assert.deepEqual(algumPadrao(texto), [], `"${texto}" foi pego por engano`);
  });
}

// F0-D9 (A25): o ambiente antigo. Os exemplos são montados em pedaços para que este arquivo não
// precise ficar na lista de permitidos por causa deles.
test('legado: os padrões pegam o Supabase antigo e o servidor antigo, e não pegam vizinhos', async () => {
  const { LEGACY_ENVIRONMENT_PATTERNS, LEGACY_ENVIRONMENT_ALLOWED } = await import('./product-scope.config.mjs');
  const pega = (texto) => LEGACY_ENVIRONMENT_PATTERNS.filter(({ regex }) => regex.test(texto)).map(({ id }) => id);
  const projeto = ['ldenvqay', 'xdgxkiawcgqu'].join('');
  const ip = ['150', '230', '85', '211'].join('.');
  assert.deepEqual(pega(`https://${projeto}.supabase.co`), ['supabase-antigo']);
  assert.deepEqual(pega(`postgres://postgres.${projeto.toUpperCase()}@pooler`), ['supabase-antigo']);
  assert.deepEqual(pega(`ssh ubuntu@${ip}`), ['servidor-antigo']);
  assert.deepEqual(pega('150x230y85z211'), []);
  assert.deepEqual(pega('203.0.113.10'), []);
  assert.equal(LEGACY_ENVIRONMENT_ALLOWED.some((p) => p.startsWith('backend/') || p.startsWith('src/')), false);
});

// F0-D9b (auditoria DeepSeek): na varredura do legado só a documentação histórica fica liberada
// (docs/**/*.md); qualquer outro arquivo em docs/ (ex.: docs/x.json) é varrido. E as regras da política de configuração legada saem só dos padrões que ela precisa citar.
test('legado: só docs/**/*.md fica fora; JSON em docs/ é varrido', async () => {
  const { legacyEnvironmentAllowed } = await import('./product-scope.config.mjs');
  for (const livre of ['docs/PLANO.md', 'docs/adr/ADR-0001-dinheiro.md', 'scripts/product-scope.config.mjs']) {
    assert.equal(legacyEnvironmentAllowed(livre), true, livre);
  }
  for (const varrido of ['docs/x.json', 'docs/a.md.bak', 'backend/docs/a.md', 'README.md', 'docs.md']) {
    assert.equal(legacyEnvironmentAllowed(varrido), false, varrido);
  }
});

test('escopo: a política de configuração legada só é dispensada dos padrões que ela cita (provedores e n8n)', async () => {
  const { IGNORED, IGNORED_PATTERNS_BY_FILE } = await import('./product-scope.config.mjs');
  for (const arquivo of ['scripts/legacy-runtime-config-policy.mjs', 'scripts/legacy-runtime-config-policy.test.mjs']) {
    assert.equal(IGNORED.includes(arquivo), false, `${arquivo} não pode sair inteiro da varredura`);
    assert.deepEqual(IGNORED_PATTERNS_BY_FILE[arquivo], ['provedores-removidos', 'n8n'], arquivo);
  }
});

// F0-D9b: o IP e o projeto antigos voltam também escritos de outro jeito (regex com barra invertida,
// JSON/strings com barra dupla, hífen de hostname, %2E de URL codificada) e em qualquer caixa.
test('legado: os padrões pegam as formas escapadas e variantes do ambiente antigo', async () => {
  const { LEGACY_ENVIRONMENT_PATTERNS } = await import('./product-scope.config.mjs');
  const pega = (texto) => LEGACY_ENVIRONMENT_PATTERNS.filter(({ regex }) => regex.test(texto)).map(({ id }) => id);
  const o = ['150', '230', '85', '211'];
  const projeto = ['ldenvqay', 'xdgxkiawcgqu'].join('');
  const formasIp = [
    o.join('\.'), // /150\.230\.85\.211/
    o.join('\\.'), // "150\.230\.85\.211" em string JSON/TS
    o.join('-'), // ec2-150-230-85-211
    o.join('_'),
    o.join('%2E'),
    o.join('%2e'),
    o.join('[.]'),
    `ip-${o.join('-')}.compute.internal`,
  ];
  for (const forma of formasIp) assert.deepEqual(pega(forma), ['servidor-antigo'], `não pegou ${forma}`);
  for (const forma of [projeto.toUpperCase(), 'LdEnVqAyXdGxKiAwCgQu', `https://${projeto.toUpperCase()}.SUPABASE.CO`]) {
    assert.deepEqual(pega(forma), ['supabase-antigo'], `não pegou ${forma}`);
  }
  // Vizinhos não podem disparar: outro IP, octeto a mais/a menos, número colado.
  for (const vizinho of ['1150.230.85.211', ['150', '230', '85', '2110'].join('.'), ['150', '230', '85', '21'].join('.'), '150.230.85', '203.0.113.10', '150x230y85z211']) {
    assert.deepEqual(pega(vizinho), [], `pegou por engano ${vizinho}`);
  }
});

// R-F5-09: o GOAL V3.2 §11 põe compras, estoque, PDV/TEF, conciliação de cartões, OS e agenda na F5. A restrição D12 de
// ordens de serviço sai; cada item que continua proibido está aqui, um a um (tirar um exige decisão nova).
test('escopo: a lista de padrões proibidos é a decidida na R-F5-09 (sem ordens de serviço)', () => {
  assert.deepEqual(FORBIDDEN_PATTERNS.map(({ id }) => id), [
    'barber', 'beleza', 'segmento-modulo', 'segmento-recurso', 'segmento-codigo', 'segmento-caminho', 'credito', 'portais',
    'ponto-funcionario', 'equipe-campo', 'device-hub', 'assinatura-avancada', 'campanhas', 'recuperacao-leads', 'consultas',
    'marketplace', 'n8n', 'affiliate', 'woovi', 'outros-pagamentos', 'outros-fiscais', 'sofia-lab', 'backfill-legado',
    'provedores-removidos',
  ]);
  assert.equal(FORBIDDEN_PATTERNS.some(({ motivo }) => /ordens de servi/iu.test(motivo)), false);
});