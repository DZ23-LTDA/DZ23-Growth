# Agent Sofia/Ollama Native Evidence

> Documento histórico; o produto atual não inclui n8n, OpenAI nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

Date: 2026-07-15

## Scope

Audit Sofia Native Pipeline and validate Ollama as the preferred self-hosted LLM provider without making n8n a critical dependency.

## Findings

| Area | Status | Evidence |
| --- | --- | --- |
| Sofia native pipeline | Code-ready | `SofiaEnterpriseService` handles route resolution, dedupe, license gate, RAG context, multimodal analysis, reply/handoff, audit and learning loop. |
| Ollama provider | Code-ready | `OllamaSofiaLlmProvider` calls `/api/chat` with timeout and sanitized errors. |
| Provider routing | Code-ready | `SOFIA_LLM_PROVIDER=auto` prioritizes Ollama before paid providers when configured. |
| Production fail-closed | Improved | Production `auto` now refuses to create Sofia Enterprise when no usable Ollama or paid LLM provider is configured. |
| Env contract | Improved | `OLLAMA_URL` remains official and `OLLAMA_BASE_URL` is now accepted as a compatibility alias. |
| Paid API usage in tests | Avoided | Focused tests use mocked fetch/provider responses only. |

## Required Runtime Envs

Minimum for self-hosted text-to-text:

```env
SOFIA_ENTERPRISE_ENABLED=true
SOFIA_LLM_PROVIDER=auto
OLLAMA_URL=http://ollama-dz23:11434
# or OLLAMA_BASE_URL=http://ollama-dz23:11434
OLLAMA_MODEL=qwen2.5:0.5b
OLLAMA_TIMEOUT_MS=12000
```

For RAG/memory, the existing Qdrant and AI Memory envs must remain configured. For audio, image and document capabilities, provider-specific STT/TTS/vision/document envs remain required.

## Provider Chain

`SOFIA_LLM_PROVIDER=auto` builds the provider chain in this order:

1. `ollama` when `OLLAMA_URL` or `OLLAMA_BASE_URL` is set and `OLLAMA_MODEL` or `SOFIA_LLM_MODEL` is set.
2. `openai` when `OPENAI_API_KEY` is set.
3. `groq` when `GROQ_API_KEY` is set.
4. `deepseek` when `DEEPSEEK_API_KEY` is set.
5. `mistral` when `MISTRAL_API_KEY` is set.
6. `anthropic` when `ANTHROPIC_API_KEY` is set.
7. `google` when `GOOGLE_AI_API_KEY` is set.

Explicit providers remain single-provider and fail closed when their required env is missing. `SOFIA_LLM_PROVIDER=disabled` is the only intentional deterministic mode; it should not be used to claim production AI readiness.

## Validation Plan

Executed locally:

| Check | Result |
| --- | --- |
| `npm --prefix backend run test -- tests/sofia-llm-provider-routing.test.ts tests/meta-whatsapp-cloud-api.test.ts -- --maxWorkers=1` | OK, 2 files / 31 tests |
| `npm --prefix backend run test -- tests/sofia-llm-provider-routing.test.ts tests/ollama-readiness.test.ts tests/meta-whatsapp-cloud-api.test.ts tests/public-sofia-channels.test.ts -- --maxWorkers=1` | OK, 4 files / 49 tests |
| `npm --prefix backend run typecheck` | OK |
| `npm --prefix backend run build` | OK |
| `npm --prefix backend run security:secrets` | OK, no versioned secrets detected |
| `npm --prefix backend run infra:diagnostics -- --no-live` with `OLLAMA_BASE_URL` and `OLLAMA_MODEL` | OK, Ollama config detected via alias |

Run in the production API container after deploy:

```bash
npm run infra:diagnostics -- --strict
npm run production:check
```

## Blockers

- Runtime proof depends on an Ollama service reachable from the API container and the configured model pulled locally.
- Evolution proof remains dependent on WhatsApp pairing state being `open`.
- If no Ollama service is configured, Sofia will use the next configured provider in `auto` mode or fail closed for explicit missing providers.
