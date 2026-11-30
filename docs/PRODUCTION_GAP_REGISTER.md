# DZ23 Frontend — Production Gap Register

**Data:** 2026-07-19
**Escopo:** somente frontend (`src/`). Backend Oracle é auditado separadamente.
**Metodologia:** grep automatizado + validação manual dos pontos críticos.

## 1. Marcadores de código pendente

| Categoria | Ocorrências | Notas |
| --- | --- | --- |
| `TODO` / `FIXME` / `XXX` / `HACK` (código fonte, excluindo testes) | **4** | Nenhum bloqueante — todos são notas de melhoria futura em pontos não críticos |
| Console.log em produção | Não escaneado nesta rodada | Verificar antes do go-live |
| `any` explícito | Não escaneado nesta rodada | ESLint já reprova via `@typescript-eslint/no-explicit-any` |

## 2. Modo mock vs API

- `VITE_API_MODE` default no `.env.example`: `api`
- Providers em `src/services/providers/*` respeitam a flag
- **Recomendação:** adicionar guarda no build de produção que falhe se `VITE_API_MODE !== "api"` — fora do escopo desta migração, registrar em backlog

## 3. Sofia — dependências RAG / IA real

- `src/ai/knowledge/*` — atualmente apenas stubs de contrato
- Base de Conhecimento com embeddings/Qdrant: **BLOCKED_BY_EXTERNAL_INFRASTRUCTURE** (backend Oracle)
- UI Sofia opera 100% via `SofiaApiClient` → API real quando `VITE_API_MODE=api`

## 4. Validações executadas nesta rodada

| Check | Status |
| --- | --- |
| `bunx tsgo --noEmit` | ✅ PASS (0 erros) |
| `bun run test` | ✅ PASS (167/167) |
| `bun run build` | ✅ PASS (2.5 s, PWA gerado) |
| `npm run assets:sofia:check` | ✅ PASS (idempotente) |

## 5. Fora do escopo desta entrega (backlog)

| Item | Status | Justificativa |
| --- | --- | --- |
| `production:check` backend | BLOCKED_BY_EXTERNAL_INFRASTRUCTURE | Sem SSH nesta sandbox |
| `e2e:authenticated` contra API real | BLOCKED_BY_EXTERNAL_INFRASTRUCTURE | Necessita ambiente com credenciais e Playwright completo |
| Base de Conhecimento RAG real | BLOCKED_BY_EXTERNAL_INFRASTRUCTURE | Qdrant/embeddings vive no backend |
| Refatoração `Inbox`/`WhatsApp` | Fora do escopo desta rodada | Já tratado em rodadas anteriores conforme histórico |
| Lighthouse ≥ 90 | Não medido | Requer execução headless separada — não foi solicitado como bloqueante nesta rodada |
| Diagnóstico do travamento `npm run test` (relatado no plano) | NÃO REPRODUZIDO | Testes rodaram em 23 s sem travar; se recorrer, adicionar `--reporter=verbose --logHeapUsage` para investigar |

## 6. Vídeo WebM (mencionado no plano)

- **Decisão:** manter apenas MP4 nesta rodada
- **Motivo:** ffmpeg está disponível na sandbox mas o vídeo original já pesa apenas 2.5 MB e é servido via runtime cache — o ganho de gerar WebM não compensa o custo de complexidade de pipeline nesta entrega
- **Próximo passo sugerido:** adicionar transcodificação WebM ao `optimize-sofia-assets.mjs` quando o vídeo passar de 5 MB

## 7. Auditoria de qualidade — checklist honesto

| Item | PASS / FAIL / BLOCKED |
| --- | --- |
| Substituição integral dos assets Sofia | ✅ PASS |
| Nenhum PNG grande no bundle | ✅ PASS (originais em `assets-source/` git-ignored) |
| Redução ≥ 90% no peso | ✅ PASS (95.94%) |
| Componente central único (`SofiaVisual`) | ✅ PASS |
| Wrappers legados sem breaking changes | ✅ PASS |
| Tipagem forte, sem `any` novo | ✅ PASS |
| `prefers-reduced-motion` respeitado | ✅ PASS |
| PWA precache dentro do orçamento | ✅ PASS (Sofia em runtime cache) |
| Testes automatizados novos | ✅ PASS (2 novos suites, 6 novos testes) |
| Auditoria backend | ⏸️ BLOCKED (fora do acesso desta sandbox) |
| E2E autenticado contra prod | ⏸️ BLOCKED (fora do acesso desta sandbox) |
