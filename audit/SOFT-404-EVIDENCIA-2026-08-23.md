# Soft 404 no Search Console — causa raiz, correção e evidência

**Alerta recebido:** `Erro soft 404` em `https://www.dz23.com.br/`
**Data da correção:** 2026-08-23
**Commits:** `7a7c5e39`, `d947d41b`, `495561b4` em `release/dz23-nichos-field-20260815`

## Causa raiz

Cinco defeitos, todos em produção quando o alerta chegou. O primeiro é o que
derrubou o rastreamento do domínio inteiro.

### 1. `return 404` antes do `try_files`

```nginx
if ($rota_publica_conhecida = 0) { return 404; }   # ← recusava antes de procurar
try_files $uri $uri/ /index.html;
```

Qualquer URI fora de uma allowlist escrita à mão morria ali. `.txt` e `.xml`
não casam com o bloco de extensões estáticas do nginx, então dependiam deste
`location /`. `/termos` caiu junto, por ter sido esquecido na lista.

### 2. `try_files $uri $uri/` casa diretório

O nginx responde 301 para a URL com barra final. `/privacidade` redirecionava a
cada rastreio.

### 3. Canonical e título copiados do `index.html`

A captura da pré-renderização copiava o `<link rel="canonical">` fixo. As
quatro páginas saíam com o **mesmo título** e **todas declarando a home como
sua versão canônica** — quatro URLs duplicadas que se anulam.

### 4. `404.html` com canonical para a home e sem `noindex`

Dizia ao Google que todo endereço inexistente é a home. Amplificador direto do
sinal de soft 404.

### 5. Um `robots.txt` para três hosts

Um único container atende `app.`, `www.` e o ápice. A aplicação autenticada
herdava as permissões de rastreio do site institucional.

## Antes e depois, medido em produção

| URL | Antes | Depois |
|---|---|---|
| `/robots.txt` | **404** (HTML da SPA) | 200 `text/plain` |
| `/sitemap.xml` | **404** | 200 `text/xml` |
| `/llms.txt` | **404** | 200 `text/plain` |
| `/termos` | **404** | 200, título e canonical próprios |
| `/privacidade` | **301** | 200, título e canonical próprios |
| `/excluir-conta` | 200, canonical → home | 200, canonical próprio |
| `/` | 200, canonical → home (correto) | 200, 6.295 caracteres de texto |
| URL inexistente | 404 | 404 |
| `404.html` | canonical → home, sem `noindex` | sem canonical, `noindex, follow` |
| `app.dz23.com.br/robots.txt` | **404** | 200 com `Disallow: /` |

### Canonical e título por página, em produção

| URL | Título | Canonical |
|---|---|---|
| `/` | DZ23 — CRM, atendimento e automação com IA | `https://www.dz23.com.br/` |
| `/termos` | Termos de Uso — DZ23 | `https://www.dz23.com.br/termos` |
| `/privacidade` | Política de Privacidade — DZ23 | `https://www.dz23.com.br/privacidade` |
| `/excluir-conta` | Excluir conta — DZ23 | `https://www.dz23.com.br/excluir-conta` |

### Sitemap

As quatro URLs anunciadas respondem 200, e cada uma declara canonical igual ao
que o sitemap anuncia.

### Redirects canônicos

| Origem | Status | Destino |
|---|---|---|
| `http://www.dz23.com.br/` | 302 | `https://www.dz23.com.br/` |
| `https://dz23.com.br/` | 308 | `https://www.dz23.com.br/` |
| `https://dz23.com.br/termos` | 308 | `https://www.dz23.com.br/termos` |

Sem cadeia e sem laço. O caminho é preservado no ápice → www.

### Googlebot

Resposta byte a byte idêntica à do navegador em sete URLs, incluindo a 404.
Nenhum cloaking.

## Arquivos alterados

| Arquivo | O quê |
|---|---|
| `nginx.conf` | procura o arquivo antes de recusar o endereço; diretório por `index.html`; robots por host |
| `public/robots-app.txt` | novo — `Disallow: /` para a aplicação autenticada |
| `scripts/prerender.mjs` | título, descrição, canonical e `og:url` por página; 404 sem canonical e com `noindex`; falha alto se o metadado não for encontrado |
| `scripts/verificar-roteamento-publico.mjs` | audita arquivos de crawl, sitemap, canonical, robots por host, 404 e links internos contra nginx real |
| `scripts/check.mjs` | `verify:routing` virou etapa obrigatória |
| `src/app/__tests__/public-crawl-surface.test.ts` | novo — 18 testes sem Docker |

## Prevenção

O defeito 1 e o 2 chegaram a produção porque o portão não subia o nginx. Agora
sobe: `npm run check` roda `verify:routing`, que levanta o nginx de produção
com o `dist` real e reprova status errado, canonical apontando para a home,
sitemap divergente, robots compartilhado entre hosts, 404 indexável e link
interno quebrado. Ele imprime a matriz de status completa.

Antes disso, 18 testes em milissegundos pegam a mesma classe: sitemap versus
pré-renderização nas duas direções, rota privada no sitemap, URL com barra
final, `llms.txt` apontando página inexistente, título ou descrição repetidos,
`return 404` dentro do `location /`, e ausência do `noindex` na 404.

## Portões antes de publicar

| Portão | Resultado |
|---|---|
| Lint backend | passou |
| Typecheck backend | passou |
| Testes backend | 384 arquivos, 2.566 testes |
| Lint frontend | 0 erros |
| Testes frontend | 194 arquivos, 773 testes |
| Build + pré-renderização | 4 páginas + 404 |
| `verify:routing` (nginx real) | passou |
| Docker build site | passou |
| Docker build backend | passou |
| Secret scan | nenhum segredo |

## Pendente, e por quê

**Search Console.** O site está pronto para "Validar correção". A aceitação
depende do recrawl do Google — não é algo que se comprove deste lado.

**Redirect HTTP → HTTPS responde 302, não 301.** É o padrão do Traefik. Com
HSTS de um ano ativo, atinge só o primeiro contato e rastreadores. Alterar
significa mexer na configuração do Traefik, com alcance maior que esta
correção; fica registrado como achado menor, não corrigido aqui.
