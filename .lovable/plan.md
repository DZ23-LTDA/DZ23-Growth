# Onda Q&P — DZ23 pronto para produção

Objetivo: elevar o DZ23 de "frontend congelado com mocks" para "frontend production-grade", sem entrar em backend real ainda. Cinco frentes independentes — dá pra executar todas ou só as que você aprovar.

## 1. Testes automatizados
- Expandir `e2e/smoke.spec.ts` (Playwright) para cobrir os fluxos críticos: login mock, trocar tenant, criar contato, mover card no Kanban, emitir venda no PDV, abrir Sofia, instalar módulo, criar envelope Sign.
- Adicionar **Vitest + Testing Library** para stores Zustand (finance, inventory, pipeline, sign) e para utilitários puros (`leadScore`, `inboxSla`, `credit-calculations`, `legacyBackfill`).
- Script `npm run test` + `npm run test:e2e` já integrados ao `scripts/check.mjs`.
- Meta: ~40 testes unitários + 12 cenários E2E.

## 2. Performance & bundle
- Auditoria de bundle (`vite build --report`) e code-splitting agressivo por grupo do menu (Atendimento, Operacional, Financeiro, Documentos, Plataforma) — hoje já usamos `React.lazy` mas dá pra agrupar melhor.
- Converter imagens pesadas (`SofiaHeroAnimated`, landing) para `webp/avif` + `vite-imagetools`.
- Preload do LCP na landing, `fetchpriority="high"` no hero.
- Memoizar seletores Zustand quentes (Dashboard, Inbox, CRM) com `useShallow` onde faltar.
- Meta: bundle inicial < 250KB gzip, LCP < 2.0s na landing.

## 3. Acessibilidade (WCAG AA)
- Rodar auditoria completa: contraste, `aria-label` em botões-ícone (Topbar, Sidebar, KanbanCard actions), foco visível, navegação por teclado no Command Palette e no Kanban.
- Corrigir `h-screen` → `h-dvh` em layouts full-height.
- Garantir `<main>` único por rota e hierarquia de headings.
- Rodar `axe` nos testes E2E.

## 4. Observabilidade & erros
- Enriquecer `AppErrorBoundary` com captura estruturada (stack + rota + tenant + user) e botão "reportar".
- `src/lib/logger.ts` ganha níveis + buffer em memória + export para clipboard (útil enquanto não há Sentry).
- Página `/dev/diagnostics` (super_admin) mostrando: versão do build, flags de runtime, tamanho de cada store persistida por tenant, últimos 50 logs, últimas 20 chamadas de API mock.
- Preparado para plugar Sentry/PostHog depois via env — sem chave hoje.

## 5. PWA offline honesto
- Hoje temos `manifest.webmanifest` + `push-sw.js` (messaging). Falta app-shell offline.
- Adicionar `vite-plugin-pwa` com `generateSW` (NetworkFirst para HTML, CacheFirst para assets hasheados), respeitando as guardas de preview do Lovable (não registra em `id-preview--*`, iframe, dev).
- Kill-switch `?sw=off` para desregistrar rapidamente.
- Tela "Você está offline" com últimos dados em cache (dashboard + inbox + PDV mode revenda).

## 6. Higiene final
- `tsgo` + `eslint --max-warnings=0` no CI local (`scripts/check.mjs`).
- `.env.example` revisado com todas as flags reais (`VITE_API_MODE`, `VITE_ENABLE_LOGS`, etc.).
- README com seção "Production Checklist" e matriz de módulos → dependências de backend.
- Meta memory: registrar as decisões de qualidade em `mem://quality/*`.

## Ordem sugerida de execução

```text
Wave Q1 → Testes (Vitest + Playwright expandido)
Wave Q2 → Performance (bundle split + imagens + LCP)
Wave Q3 → Acessibilidade (axe + correções + h-dvh)
Wave Q4 → Observabilidade (logger + diagnostics + boundary)
Wave Q5 → PWA offline (vite-plugin-pwa + tela offline)
Wave Q6 → Higiene final (CI local, README, memory)
```

Cada wave é 100% frontend, não depende de backend, e pode ser aprovada individualmente. Posso executar todas em sequência autônoma, ou você escolhe o subconjunto.

## Detalhes técnicos

- **Testes**: Vitest 3 + @testing-library/react 16 + jsdom; Playwright já instalado. Mocks isolados por `tenantStorage.clear()` no `beforeEach`.
- **PWA**: `vite-plugin-pwa` com `injectRegister: null` e wrapper próprio em `src/pwa/register.ts` seguindo o skill oficial (guards para preview Lovable).
- **Observabilidade**: sem dependências externas nesta onda — só a infra pronta para receber Sentry/PostHog depois.
- **Perf**: análise via `rollup-plugin-visualizer` (dev-dep), não vai pro bundle final.

Aprova executar tudo em sequência, ou quer escolher só algumas waves?
