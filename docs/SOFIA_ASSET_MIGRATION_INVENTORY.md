# Sofia Asset Migration — Inventory

**Data:** 2026-07-19
**Status:** ✅ Fase 1–4 concluídas

## Fonte dos originais

- **Diretório-fonte:** `assets-source/sofia/` (git-ignored via `.gitignore`)
- **Formato:** PNG RGBA 2048×2048 (21 arquivos) + MP4 (1 arquivo)
- **Origem:** upload `mascote_sofia.rar` (95 MB comprimido)
- **Extração:** temporária via `unrar` da sandbox — nenhuma dependência de sistema foi adicionada ao runtime, Dockerfile ou deploy

## Pipeline oficial

Script: `scripts/optimize-sofia-assets.mjs` — usa `sharp` (devDependency).

Scripts npm:
- `npm run assets:sofia` — regenera variantes fora de data (idempotente por hash SHA-256)
- `npm run assets:sofia:check` — falha se manifest/arquivos estão desatualizados (para CI)

Saídas:
- `public/assets/sofia/webp/{128,256,512,1024}/*.webp` — variantes responsivas por pose
- `public/assets/sofia/video/sofia-animated.mp4` — vídeo animado (mantido MP4; WebM não gerado nesta rodada)
- `public/assets/sofia/posters/sofia-animated.webp` — poster 512px derivado de `sofia-home`
- `public/assets/sofia/manifest.json` — manifest tipado consumido em runtime

## Mapa de renomeação (PT-BR → slug canônico)

| Original | Canônico |
| --- | --- |
| Sofia Feliz | `sofia-happy` |
| Sofia Pensando | `sofia-thinking` |
| Sofia Processando | `sofia-processing` |
| Sofia Analisando | `sofia-analyzing` |
| Sofia Explicando | `sofia-explaining` |
| Sofia Digitando | `sofia-typing` |
| Sofia Enviando | `sofia-sending` |
| Sofia Carregando | `sofia-loading` |
| Sofia Aguardando | `sofia-waiting` |
| Sofia Acenando | `sofia-waving` |
| Sofia Olá | `sofia-hello` |
| sofia pagina inicial | `sofia-home` |
| Sofia Online | `sofia-online` |
| Sofia Offline | `sofia-offline` |
| Sofia Surpresa | `sofia-surprised` |
| Sofia em Dúvida | `sofia-doubt` |
| Sofia Avisando | `sofia-alerting` |
| Sofia Aprovando | `sofia-approving` |
| Sofia Concluído | `sofia-done` |
| Sofia Comemorando | `sofia-celebrating` |
| Sofia Trabalhando | `sofia-working` |
| video sofia animada | `sofia-animated.mp4` |

Total: **21 poses + 1 vídeo = 22 arquivos**.

## Redução de tamanho

| Métrica | Valor |
| --- | --- |
| Fonte (soma) | 109 731 716 B (**104.65 MB**) |
| Saída otimizada (soma) | 4 454 157 B (**4.25 MB**) |
| Redução | **95.94 %** |
| Precache do SW | Sofia **excluído** — vai para runtime cache CacheFirst (`dz23-sofia`) |
| Assets críticos (declarados em `SOFIA_CRITICAL_ASSETS`) | 4 arquivos ≤ 512 px, ~50 KB total |

Configurações-chave:
- WebP quality 82, effort 5, alphaQuality 90
- `fit: contain` + fundo transparente — preserva silhueta em todos os tamanhos
- Hash SHA-256 dos 16 primeiros hex chars gate para idempotência

## Componentes React

| Arquivo | Papel |
| --- | --- |
| `src/components/sofia/sofiaAssets.ts` | Manifest tipado + `getSofiaAsset` + `SOFIA_CRITICAL_ASSETS` |
| `src/components/sofia/SofiaVisual.tsx` | Componente oficial: `<img>` responsivo com srcset OU `<video>` |
| `src/components/sofia/SofiaMascot.tsx` | Wrapper legado — delega para `SofiaVisual` (mapeamento de estados) |
| `src/components/sofia/SofiaHeroAnimated.tsx` | Wrapper legado — renderiza `sofia-home` como vídeo |

Todos os pontos de uso pré-existentes (`SofiaFloatingButton`, `SofiaAssistantPanel`, `Sidebar`, `LandingPage`, páginas de erro) continuam funcionando via os wrappers — sem breaking changes.

## Integridade

- ✅ 22/22 arquivos extraídos com sucesso
- ✅ Todos PNGs verificados como 2048×2048 RGBA não-entrelaçado
- ✅ MP4 verificado como ISO Base Media
- ✅ Sem arquivos duplicados ou corrompidos após normalização de mojibake
- ✅ `bunx tsgo --noEmit` — 0 erros
- ✅ `bun run test` — 167/167 testes passando (novos: `sofiaAssets.test.tsx`, `sofiaAssetBudget.test.ts`)
- ✅ `bun run build` — sucesso, SW precache 164 entries / 6.6 MB (Sofia fora)

## Como regenerar

```bash
# 1. Colocar novos PNGs em assets-source/sofia/ (git-ignored)
# 2. Rodar:
npm run assets:sofia
# 3. Commitar public/assets/sofia/ (manifest.json + variantes)
```

O script é **idempotente**: rodar duas vezes sem mudanças = zero regenerações.
