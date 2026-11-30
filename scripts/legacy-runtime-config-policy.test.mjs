import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  envKeysFromText,
  findForbiddenLegacyRuntimeKeys,
  forbiddenLegacyRuntimeKeyPrefixes,
  forbiddenLegacyRuntimeKeys,
} from "./legacy-runtime-config-policy.mjs";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("flags removed Telephony and Telnyx runtime configuration", () => {
  assert.deepEqual(findForbiddenLegacyRuntimeKeys([
    "DATABASE_URL",
    "SOFIA_TELEPHONY_PUBLIC_WS_URL",
    "TELNYX_API_KEY",
  ]), ["SOFIA_TELEPHONY_PUBLIC_WS_URL", "TELNYX_API_KEY"]);
});

// F0-D9 (B5b → D9; auditorias Qwen/DeepSeek da B5b): a voz/STT/TTS da Sofia, o Twilio, os LLMs e
// provedores removidos (D22) e o Supabase antigo também não podem voltar a configurar a API.
test("flags the voice, media, removed providers and old Supabase configuration", () => {
  const removidas = [
    "SOFIA_VOICE_REPLY_MODE",
    "SOFIA_STT_PROVIDER",
    "SOFIA_TTS_VOICE",
    "SOFIA_VISION_PROVIDER",
    "SOFIA_DOCUMENT_PROVIDER",
    "LOCAL_SPEECH_URL",
    "TWILIO_AUTH_TOKEN",
    "TWILIO_ACCOUNT_SID",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "ELEVENLABS_API_KEY",
    "DEEPGRAM_API_KEY",
    "TELEGRAM_BOT_TOKEN",
    "ANTHROPIC_API_KEY",
    "GOOGLE_AI_API_KEY",
    "GOOGLE_SPEECH_API_KEY",
    "GOOGLE_TTS_API_KEY",
    "MICROSOFT_CLIENT_ID",
    "EDUZZ_CLIENT_ID",
    "RDSTATION_CLIENT_SECRET",
    "META_BUSINESS_APP_SECRET",
    "N8N_WEBHOOK_URL",
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
  ];
  assert.deepEqual(findForbiddenLegacyRuntimeKeys(["DATABASE_URL", ...removidas]), removidas);
});

test("preserves the runtime configuration of the v1 Sofia and WhatsApp channels", () => {
  const kept = [
    "DEEPSEEK_API_KEY", "OLLAMA_CLOUD_URL", "OLLAMA_API_KEY", "OLLAMA_CLOUD_MODEL", "SOFIA_LLM_PROVIDER",
    "SOFIA_LLM_MODEL", "SOFIA_CHANNEL_SEND_TIMEOUT_MS", "SOFIA_ENTERPRISE_ENABLED", "WHATSAPP_ACCESS_TOKEN",
    "EVOLUTION_API_KEY", "META_APP_SECRET", "META_VERIFY_TOKEN", "GOOGLE_AUTH_CLIENT_ID", "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET", "STRIPE_SECRET_KEY", "RESEND_API_KEY",
  ];
  assert.deepEqual(findForbiddenLegacyRuntimeKeys(kept), []);
  for (const key of kept) assert.equal(forbiddenLegacyRuntimeKeys.includes(key), false);
  for (const prefix of forbiddenLegacyRuntimeKeyPrefixes) assert.match(prefix, /^[A-Z0-9_]*[A-Z0-9]_$/u);
});

test("reads only the variable names from an env file", () => {
  assert.deepEqual(envKeysFromText("# comentário\nA=1\nexport B_C=\"x\"\n\n  D_E = 2\nnão é chave\n"), ["A", "B_C", "D_E"]);
});

// A política deixa de valer só para o coletor remoto (ops:evidence): os exemplos de ambiente da
// API e o env do compose da plataforma também não podem trazer chave removida.
// F0-D9b: o piso é por NOME (os quatro exemplos da API precisam existir e ser lidos), não por
// contagem; exemplo novo em backend/ também entra. O exemplo da plataforma fica em outro
// repositório: quando ele não está ao lado, o teste dele aparece como PULADO, com o caminho.
const EXEMPLOS_API = [".env.example", ".env.development.example", ".env.staging.example", ".env.production.example"];
const PLATAFORMA_ENV_EXAMPLE = path.join(
  process.env.DZ23_PLATAFORMA_DIR ?? path.join(RAIZ, "..", "dz23-plataforma"), "env", "dz23-api.env.example",
);

function assertSemChaveRemovida(arquivo) {
  const proibidas = findForbiddenLegacyRuntimeKeys(envKeysFromText(readFileSync(arquivo, "utf8")));
  assert.deepEqual(proibidas, [], `${path.relative(RAIZ, arquivo)} traz ${proibidas.join(", ")}`);
}

test("the API env examples carry no removed runtime key", () => {
  const encontrados = readdirSync(path.join(RAIZ, "backend")).filter((nome) => /^\.env.*\.example$/u.test(nome));
  const faltando = EXEMPLOS_API.filter((nome) => !encontrados.includes(nome));
  assert.deepEqual(faltando, [], `exemplos de env da API ausentes: ${faltando.join(", ")}`);
  for (const nome of new Set([...EXEMPLOS_API, ...encontrados])) assertSemChaveRemovida(path.join(RAIZ, "backend", nome));
});

test(
  "the platform compose env example carries no removed runtime key",
  { skip: existsSync(PLATAFORMA_ENV_EXAMPLE) ? false : `PULADO: ${PLATAFORMA_ENV_EXAMPLE} não existe (repositório dz23-plataforma ausente ao lado)` },
  () => assertSemChaveRemovida(PLATAFORMA_ENV_EXAMPLE),
);
