import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as sofia from '../api/src/ai/sofia/index.js';
import * as memory from '../api/src/ai/memory/index.js';
import { createLlmProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.factory.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { envSchema } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';
import { buildTestApp } from './helpers/app.js';

import type { SofiaChannelRoute, SofiaLlmProvider, SofiaOrchestratorService } from '../api/src/ai/sofia/index.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';

// Escopo da v1 (F0-B5b, D22): a Sofia usa só DeepSeek e Ollama Cloud, e o canal é o WhatsApp
// (Meta oficial e Evolution). Voz, visão, leitura de documentos por terceiros, LLMs de reserva,
// Telegram e os verificadores de provedores removidos não podem voltar pela configuração.
const REMOVED_ENV = [
  'OPENAI_API_KEY', 'OPENAI_MODEL', 'OPENAI_EMBEDDING_MODEL', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY',
  'GOOGLE_AI_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'HUGGINGFACE_API_KEY', 'DEEPGRAM_API_KEY',
  'MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET', 'MICROSOFT_REDIRECT_URI',
  'EDUZZ_CLIENT_ID', 'EDUZZ_CLIENT_SECRET', 'EDUZZ_REDIRECT_URI',
  'RDSTATION_CLIENT_ID', 'RDSTATION_CLIENT_SECRET', 'RDSTATION_REDIRECT_URI',
  'META_BUSINESS_APP_ID', 'META_BUSINESS_APP_SECRET', 'META_BUSINESS_REDIRECT_URI', 'META_BUSINESS_API_VERSION',
  'SOFIA_STT_PROVIDER', 'SOFIA_STT_MODEL', 'SOFIA_STT_LANGUAGE', 'SOFIA_TTS_PROVIDER', 'SOFIA_TTS_MODEL',
  'SOFIA_TTS_VOICE', 'SOFIA_TTS_LANGUAGE', 'SOFIA_VOICE_REPLY_MODE', 'LOCAL_SPEECH_URL', 'LOCAL_SPEECH_TIMEOUT_MS',
  'LOCAL_SPEECH_STT_MODEL', 'LOCAL_SPEECH_TTS_VOICE', 'TTS_VOZ', 'AUDIO_COM_AUDIO', 'TEXTO_COM_TEXTO',
  'INTERPRETAR_MIDIAS', 'SOFIA_VISION_PROVIDER', 'SOFIA_VISION_MODEL', 'SOFIA_DOCUMENT_PROVIDER',
  'SOFIA_DOCUMENT_MODEL', 'ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID', 'ELEVENLABS_MODEL',
  'GOOGLE_SPEECH_API_KEY', 'GOOGLE_TTS_API_KEY', 'GOOGLE_TTS_VOICE',
  'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_CHANNEL_KEY',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET',
  'TWILIO_PHONE_NUMBER', 'TWILIO_OAUTH_CLIENT_ID', 'TWILIO_OAUTH_CLIENT_SECRET',
] as const;

const REMOVED_EXPORTS = [
  'AnthropicSofiaLlmProvider', 'GoogleAiSofiaLlmProvider', 'OpenAiSofiaLlmProvider',
  'OpenAiWhisperSttProvider', 'OpenAiTtsProvider', 'OpenAiVisionProvider', 'OpenAiDocumentProvider',
  'ElevenLabsTtsProvider', 'GoogleSpeechSttProvider', 'GoogleTtsProvider', 'LocalSpeechProvider',
  'OpenRouterVisionDocumentProvider', 'GoogleVisionDocumentProvider', 'LocalVisionDocumentProvider',
  'FallbackVisionProvider', 'FallbackDocumentProvider', 'TelegramChannelAdapter', 'SofiaRealtimeSidebandService',
  'SofiaMediaDeliverySigner',
] as const;

describe('escopo de provedores da Sofia (v1)', () => {
  it.each(REMOVED_ENV)('a configuração não aceita mais %s', (name) => {
    expect(Object.keys(envSchema.shape)).not.toContain(name);
  });

  it('SOFIA_LLM_PROVIDER só escolhe entre DeepSeek e Ollama', () => {
    expect([...envSchema.shape.SOFIA_LLM_PROVIDER.removeDefault().options].sort())
      .toEqual(['auto', 'deepseek', 'disabled', 'ollama']);
  });

  it.each(REMOVED_EXPORTS)('a Sofia não exporta mais %s', (name) => {
    expect(Object.keys(sofia)).not.toContain(name);
  });

  it('a memória não usa mais embeddings da OpenAI', () => {
    expect(Object.keys(memory)).not.toContain('OpenAiEmbeddingProvider');
  });

  it('sem DeepSeek nem Ollama, chaves de outros provedores não ligam um LLM', () => {
    const app = {
      config: ConfigService.fromEnv(validEnv({
        SOFIA_LLM_PROVIDER: 'auto',
        OPENAI_API_KEY: 'sk-placeholder',
        OPENROUTER_API_KEY: 'placeholder',
        ANTHROPIC_API_KEY: 'placeholder',
        GROQ_API_KEY: 'placeholder',
        DEEPSEEK_API_KEY: '',
        OLLAMA_URL: '',
        OLLAMA_CLOUD_URL: '',
      })),
    };
    expect(createLlmProvider(app as never)).toBeUndefined();
  });

  it('DeepSeek é o LLM padrão da plataforma, com o modelo deepseek-flash', () => {
    const app = { config: ConfigService.fromEnv(validEnv({ SOFIA_LLM_PROVIDER: 'auto', DEEPSEEK_API_KEY: 'placeholder-deepseek', OLLAMA_URL: '' })) };
    const llm = createLlmProvider(app as never) as unknown as { baseUrl: string; model: string };
    expect(llm.baseUrl).toBe('https://api.deepseek.com/v1');
    expect(llm.model).toBe('deepseek-flash');
  });
});

describe('áudio recebido no WhatsApp sem transcrição', () => {
  const route: SofiaChannelRoute = {
    id: 'route-1',
    provider: 'meta_whatsapp',
    channelKey: 'phone-1',
    displayName: 'DZ23 Principal',
    tenantId: '11111111-1111-4111-8111-111111111111',
    companyId: '22222222-2222-4222-8222-222222222222',
    project: 'dz23',
    qdrantCollection: 'dz23_tenant_support',
    autoReplyEnabled: true,
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  it('responde pedindo texto, em português, sem chamar o LLM nem quebrar', async () => {
    const logs: unknown[] = [];
    const orchestrator = {
      resolveRoute: async () => route,
      hasConversationLog: async () => false,
      logConversation: async (input: unknown) => { logs.push(input); },
      enqueueHuman: async () => undefined,
    } as unknown as SofiaOrchestratorService;
    const generate = vi.fn<SofiaLlmProvider['generate']>(async () => ({ provider: 'deepseek', text: 'nao deveria ser chamado' }));
    const multimodal = new sofia.SofiaMultimodalService(
      { fetch: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg', filename: 'audio.ogg', sourceProvider: 'meta_whatsapp' }) },
      undefined,
    );
    const service = new sofia.SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()),
      orchestrator,
      undefined,
      { generate },
      multimodal,
      undefined,
      // F0-G3 item 2: teste do cérebro, não da cobrança — ambiente de teste explícito.
      { allowWithoutBillingInTest: true },
    );
    const event: NormalizedWhatsAppInboundEvent = {
      provider: 'meta_whatsapp',
      channel: 'whatsapp',
      channelKey: 'phone-1',
      phoneNumberId: 'phone-1',
      contactWaId: '5561981003000',
      contactName: 'Cliente Teste',
      messages: [{ messageId: 'wamid.audio', from: '5561981003000', type: 'audio', media: { id: 'media-1', mimeType: 'audio/ogg', voice: true } }],
      statuses: [],
      rawEventHash: 'a'.repeat(64),
    };

    const decision = await service.process({ event, message: event.messages[0]! });

    expect(decision).toMatchObject({ action: 'reply', auditStatus: 'answered' });
    if (decision.action !== 'reply') throw new Error('esperava resposta');
    expect(decision.replyText).toMatch(/áudio/u);
    expect(decision.replyText).toMatch(/texto/u);
    expect(decision).not.toHaveProperty('llm');
    expect(decision).not.toHaveProperty('replyAudioUrl');
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('rotas removidas na F0-B5b', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  beforeAll(async () => { context = await buildTestApp(); }, 60_000);
  afterAll(async () => { await context?.close(); });

  it.each([
    ['POST', '/api/webhooks/telegram'],
    ['POST', '/api/sofia/realtime/calls'],
    ['POST', '/api/sofia/realtime/calls/hangup'],
    ['GET', '/api/sofia/media?token=' + 'x'.repeat(40)],
  ] as const)('%s %s não existe mais', async (method, url) => {
    const response = await context.app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
    expect(response.statusCode).toBe(404);
  });
});
