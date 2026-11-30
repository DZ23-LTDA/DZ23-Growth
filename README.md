# DZ23 Frontend

Base React/Vite independente, exportável e pronta para deploy fora do Lovable.

## Norte do produto

O DZ23 é um Sistema Operacional Empresarial com IA: núcleo universal,
aplicativos modulares, implantação adaptativa por segmento, Marketplace e Sofia
transversal. A decisão completa e seus critérios de sucesso estão em
[`docs/PRODUCT_NORTH_STAR.md`](docs/PRODUCT_NORTH_STAR.md).

## Stack

- React 19 + Vite
- TypeScript
- React Router DOM
- TanStack Query
- Tailwind CSS v4 + componentes shadcn/ui
- Zustand
- Recharts
- dnd-kit

## Regras de runtime

- Nenhuma chave secreta está no código.
- Variáveis públicas usam apenas o prefixo `VITE_`.
- Produção usa `VITE_API_MODE="api"` e `VITE_API_URL` apontando para a API DZ23.
- Módulos ainda sem contrato backend real devem permanecer bloqueados por licença/feature flag ou documentados como pendência operacional.

## Rotas

- `/dashboard`
- `/crm`
- `/contacts`
- `/inbox`
- `/sofia`
- `/automations`
- `/integrations`
- `/white-label`
- `/settings`
- `/finance`

## Scripts

```bash
npm install
npm run dev          # ambiente local
npm run build        # produção (com SW/PWA)
npm run typecheck    # tsgo strict
npm run test         # vitest (unitários)
npm run e2e          # playwright
npm run check        # smoke completo (typecheck + build + tests)
```

## Qualidade & Produção (Onda Q&P)

- **Testes**: Vitest + Testing Library (`src/lib/__tests__`), Playwright (`e2e/`).
- **Observabilidade**: `src/lib/logger.ts` com ring buffer + página `/dev/diagnostics`.
- **Performance**: code-splitting por rota (`React.lazy`) + `manualChunks` por vendor no `vite.config.ts`.
- **Acessibilidade**: `<main>` no `AppShell`, `aria-label` em botões só-ícone, foco visível padrão shadcn.
- **PWA offline**: `vite-plugin-pwa` (`generateSW`) com registro guardado em `src/pwa/registerSW.ts` — não registra em dev/preview/iframe e aceita `?sw=off` como kill-switch. `NetworkFirst` para HTML, `CacheFirst` para assets hasheados.

## Ambiente

Copie `.env.example` para `.env.local` quando necessário.

```bash
VITE_APP_NAME="DZ23"
VITE_API_URL="https://api.dz23.com.br"
VITE_API_MODE="api"
```

## Deploy

- **Vercel**: `vercel.json` com fallback SPA.
- **Netlify**: `netlify.toml` com build e redirects.
- **Docker/Coolify**: `Dockerfile` multi-stage com Nginx (`nginx.conf`).
