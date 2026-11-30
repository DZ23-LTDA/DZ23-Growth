import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createLlmProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.factory.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

// F0-B6 (auditoria Codex da B5b): o DeepSeek é o único LLM remoto da Sofia, então os exemplos de
// ambiente usam o modelo dele; o Ollama próprio usa só o OLLAMA_MODEL e não herda o modelo do DeepSeek.
const EXEMPLOS = ['.env.example', '.env.development.example', '.env.staging.example', '.env.production.example'];

describe('modelo do LLM da Sofia', () => {
  it.each(EXEMPLOS)('%s usa deepseek-flash como SOFIA_LLM_MODEL', (arquivo) => {
    const texto = readFileSync(path.resolve(__dirname, '..', arquivo), 'utf8');
    expect(texto).toMatch(/^SOFIA_LLM_MODEL=deepseek-flash\r?$/m);
    expect(texto).not.toMatch(new RegExp(['gpt', '-4o'].join('')));
  });

  it('o Ollama próprio não herda o modelo do DeepSeek quando OLLAMA_MODEL falta', () => {
    const config = ConfigService.fromEnv(validEnv({
      SOFIA_LLM_PROVIDER: 'ollama',
      SOFIA_LLM_MODEL: 'deepseek-flash',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: '',
      DEEPSEEK_API_KEY: '',
    }));
    expect(createLlmProvider({ config } as never)).toBeUndefined();
  });

  it('no modo auto sem DeepSeek, um Ollama sem OLLAMA_MODEL não conta como configurado', () => {
    const config = ConfigService.fromEnv(validEnv({
      SOFIA_LLM_PROVIDER: 'auto',
      SOFIA_LLM_MODEL: 'deepseek-flash',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: '',
      DEEPSEEK_API_KEY: '',
    }));
    expect(createLlmProvider({ config } as never)).toBeUndefined();
  });

  it('o Ollama próprio usa o OLLAMA_MODEL', () => {
    const config = ConfigService.fromEnv(validEnv({
      SOFIA_LLM_PROVIDER: 'ollama',
      SOFIA_LLM_MODEL: 'deepseek-flash',
      OLLAMA_URL: 'http://ollama-dz23:11434',
      OLLAMA_MODEL: 'qwen2.5:0.5b',
      DEEPSEEK_API_KEY: '',
    }));
    const llm = createLlmProvider({ config } as never) as unknown as { model: string };
    expect(llm.model).toBe('qwen2.5:0.5b');
  });

  it('o DeepSeek continua usando o SOFIA_LLM_MODEL', () => {
    const config = ConfigService.fromEnv(validEnv({
      SOFIA_LLM_PROVIDER: 'deepseek',
      SOFIA_LLM_MODEL: 'deepseek-flash',
      DEEPSEEK_API_KEY: 'placeholder-deepseek',
    }));
    const llm = createLlmProvider({ config } as never) as unknown as { model: string };
    expect(llm.model).toBe('deepseek-flash');
  });
});
