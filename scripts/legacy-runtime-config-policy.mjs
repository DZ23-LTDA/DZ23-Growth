// Chaves de ambiente que a API do DZ23 não pode mais receber. Usada pelo coletor de evidência
// (ops:evidence, chaves do contêiner) e pelo teste dos exemplos de ambiente.
export const forbiddenLegacyRuntimeKeys = Object.freeze([
  "SOFIA_TELEPHONY_HEALTH_URL",
  "SOFIA_TELEPHONY_PUBLIC_WS_URL",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_WEBHOOK_SECRET",
  // F0-D9 (B5b → D9): a Sofia da v1 responde só por texto (D22).
  "SOFIA_VOICE_REPLY_MODE",
  "INTERPRETAR_MIDIAS",
  "AUDIO_COM_AUDIO",
  "TEXTO_COM_TEXTO",
]);

// F0-D9 (B5b → D9; auditorias Qwen/DeepSeek da B5b): famílias inteiras removidas. Telefonia e voz
// (Telnyx, Twilio, STT/TTS/visão/documento por terceiros, fala local), LLMs e provedores fora da
// v1 (D22: só DeepSeek e Ollama Cloud), OAuth/canais removidos (Telegram, Microsoft, Eduzz, RD
// Station, Meta Business), n8n (D12) e o Supabase Cloud antigo (o DZ23 usa o banco próprio).
export const forbiddenLegacyRuntimeKeyPrefixes = Object.freeze([
  "TELNYX_",
  "TWILIO_",
  "SOFIA_TELEPHONY_",
  "SOFIA_STT_",
  "SOFIA_TTS_",
  "SOFIA_VISION_",
  "SOFIA_DOCUMENT_",
  "SOFIA_REALTIME_",
  "LOCAL_SPEECH_",
  "OPENAI_",
  "OPENROUTER_",
  "ELEVENLABS_",
  "DEEPGRAM_",
  "TELEGRAM_",
  "ANTHROPIC_",
  "GROQ_",
  "MISTRAL_",
  "PERPLEXITY_",
  "COHERE_",
  "XAI_",
  "HUGGINGFACE_",
  "GEMINI_",
  "GOOGLE_AI_",
  "GOOGLE_SPEECH_",
  "GOOGLE_TTS_",
  "MICROSOFT_",
  "EDUZZ_",
  "RDSTATION_",
  "META_BUSINESS_",
  "N8N_",
  "SUPABASE_",
]);

export function isForbiddenLegacyRuntimeKey(key) {
  return forbiddenLegacyRuntimeKeys.includes(key)
    || forbiddenLegacyRuntimeKeyPrefixes.some((prefix) => key.startsWith(prefix));
}

export function findForbiddenLegacyRuntimeKeys(configuredKeys) {
  return [...new Set(configuredKeys)].filter(isForbiddenLegacyRuntimeKey);
}

/** Só os NOMES das variáveis de um arquivo .env (os valores nunca são devolvidos). */
export function envKeysFromText(text) {
  const keys = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/u.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}
