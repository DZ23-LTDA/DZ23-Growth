# Go-Live — desempenho, dados estruturados e monitoramento

**Data:** 2026-08-23
**Medido com:** Lighthouse contra `https://www.dz23.com.br/` em produção,
Chromium 149 headless, antes e depois das correções.

## Lighthouse: antes e depois

| Categoria | Desktop antes | Desktop depois | Mobile antes | Mobile depois |
|---|---|---|---|---|
| Performance | 99 | **100** | 86 | **94** |
| Acessibilidade | 100 | 100 | 100 | 100 |
| Best practices | *não computado* | *não computado* | 0,92 | **1,00** |
| SEO | 100 | 100 | 100 | 100 |

**Correção de um número que reportei errado.** Eu havia informado
"best-practices 0 no desktop". O score bruto da categoria no desktop é `null` —
o Lighthouse não a computou nessa execução — e o meu código de exibição
transformou `null` em `0`. O número era artefato meu.

O defeito por trás, porém, era real e mensurável de forma direta:

| Auditoria | Desktop antes | Desktop depois | Mobile antes | Mobile depois |
|---|---|---|---|---|
| `errors-in-console` | score 0, **16 itens** | score 1, **0 itens** | score 0, **16 itens** | score 1, **0 itens** |

## Core Web Vitals (mobile)

| Métrica | Antes | Depois | Faixa boa |
|---|---|---|---|
| First Contentful Paint | 2,6 s | **1,5 s** | ≤ 1,8 s |
| Largest Contentful Paint | 2,8 s | **1,6 s** | ≤ 2,5 s |
| Speed Index | 2,6 s | **1,5 s** | ≤ 3,4 s |
| Total Blocking Time | 300 ms | **260 ms** | ≤ 200 ms |
| Cumulative Layout Shift | 0 | **0** | ≤ 0,1 |
| Bloqueios de bf-cache | **2** | **0** | 0 |

LCP e FCP saíram de "precisa melhorar" para a faixa boa. TBT melhorou mas
continua acima de 200 ms — fica registrado como o próximo alvo, não como
resolvido.

## Causas raiz corrigidas

### 1. O endereço do servidor de pré-renderização ia para o HTML público

O Vite injeta `<link rel="modulepreload">` a cada import dinâmico, e o
navegador resolve o `href` contra a origem que serviu a página. A captura
gravava o resultado: `http://127.0.0.1:4179/assets/...` no arquivo publicado.
O CSP bloqueava — **16 erros de console na home, 117 na página de termos**, no
navegador de todo visitante.

Reescrever para caminho relativo seria pior: a página de termos passaria a
pré-carregar o aplicativo inteiro. Esses preloads pertencem à navegação que
gerou a captura, não à página, então são removidos. Os do build, já relativos,
permanecem. O pré-renderizador agora falha se a origem de captura sobrar.

**Registro honesto:** meu primeiro diagnóstico foi que o JavaScript não
carregava. Estava errado — o script de entrada é relativo e o site sempre
hidratou. O dano era console poluído, preload perdido e endereço interno
exposto.

### 2. `Cache-Control: no-store` desligava o back/forward cache

Os dois bloqueios de bfcache tinham a mesma origem: `no-store` no HTML e no
`workbox-*.js`. `no-store` proíbe o navegador de guardar a página, então voltar
no histórico recarrega tudo.

O site público passou a `no-cache` — guarda e revalida sempre, então um deploy
troca o ETag e a página nova chega na hora. **`app.dz23.com.br` continua em
`no-store`**, porque ali voltar no histórico depois de sair da conta não pode
reexibir a tela anterior.

### 3. Nenhum dado estruturado

Não havia JSON-LD. Agora há `Organization`, `WebSite`, `FAQPage` e
`SoftwareApplication`, montados a partir de `config/company.ts` e
`config/faq.ts` — não de cópias. As dúvidas declaradas ao buscador são
literalmente as que a página mostra.

Sem `aggregateRating`, `review` ou `price`: o Google trata como afirmação
factual, e há teste que reprova quem tentar incluir.

## Auditorias que passaram sem correção

**Arquitetura de conteúdo:** um H1, hierarquia H2/H3 sem pulo de nível, 7
seções semânticas (`header`, `nav`, `main`, `section`, `aside`, `footer`), 4
imagens todas com `alt`, zero âncora apontando para seção inexistente.

**Compartilhamento:** todos os metadados Open Graph e Twitter presentes, e a
imagem verificada de verdade — PNG válido, 1200×630 real, batendo com as
dimensões declaradas.

**Compressão:** home de 92.928 bytes sem gzip, 14.974 com.

## Portões novos

| Portão | O que cobra |
|---|---|
| `verify:browser` | abre o site em Chromium real servido pelo nginx de produção: hidratação, zero erro de console, ausência de resíduo de captura, JSON-LD válido |
| `verify:producao` | roda contra o que está no ar: arquivos de crawl, canonical por página, títulos distintos, sitemap coerente, 404 real, dados estruturados, aplicação bloqueada ao rastreador, ápice redirecionando |

Ambos entraram no `npm run check`. Verifiquei que o `verify:browser` pega o
defeito para o qual foi feito, reinjetando o resíduo e plantando um
`console.error` — reprovou nos dois casos.

## Monitoramento contínuo

Os 11 monitores do Uptime Kuma não cobriam **nenhuma** URL crítica de
rastreamento: o monitor da home aponta para o ápice, que redireciona, e por
isso não pegou `robots.txt`, `sitemap.xml`, `llms.txt` e `/termos` em 404. Quem
descobriu foi o Search Console, dias depois.

Instalado `bin/monitorar-superficie-publica.sh` em cron a cada 15 minutos,
gravando resultado em `verify/superficie-publica.json` e histórico em
`.log`. Sai com código 1 em qualquer divergência.

## Medição repetida em produção — 5 execuções por perfil

Contra `https://www.dz23.com.br/`, depois do deploy.

### Desktop

| Categoria | Mediana | Mín | Máx |
|---|---|---|---|
| Performance | **100** | 99 | 100 |
| Acessibilidade | 100 | 100 | 100 |
| SEO | 100 | 100 | 100 |

| Métrica | Mediana | Mín | Máx | Dispersão |
|---|---|---|---|---|
| LCP | 431 ms | 429 ms | 498 ms | 16% |
| CLS | 0,000 | 0,000 | 0,000 | — |
| TBT | 16 ms | 6 ms | 111 ms | **656%** |
| FCP | 408 ms | 388 ms | 450 ms | 15% |

### Mobile

| Categoria | Mediana | Mín | Máx |
|---|---|---|---|
| Performance | **92** | 80 | 94 |
| Acessibilidade | 100 | 100 | 100 |
| Best practices | 100 | 100 | 100 |
| SEO | 100 | 100 | 100 |

| Métrica | Mediana | Mín | Máx | Dispersão |
|---|---|---|---|---|
| LCP | **1491 ms** | 1466 ms | 1768 ms | 20% |
| CLS | **0,000** | 0,000 | 0,000 | — |
| TBT | 325 ms | 266 ms | 869 ms | **185%** |
| FCP | 1491 ms | 1466 ms | 1623 ms | 11% |

**Correção de um número que reportei antes.** Eu informei "mobile performance
94". Aquilo era **uma** execução. A mediana de cinco é **92**, com mínimo de 80.
O 94 era o melhor caso, não o típico.

O que a dispersão ensina: **o TBT varia 185% no mobile e 656% no desktop entre
execuções do mesmo build**. Nenhuma otimização que eu conseguisse fazer
produziria efeito maior que esse ruído nesta máquina. É a confirmação empírica
de que reverter a mudança não comprovada foi certo — eu estaria creditando à
mudança o que é variação do ambiente.

LCP e CLS, os dois Core Web Vitals mensuráveis em laboratório, estão na faixa
boa nos dois perfis, com dispersão baixa (11% a 20%) — esses números são
confiáveis.

## Vazamento entre capturas da pré-renderização

Encontrado na reauditoria: `/termos`, `/privacidade` e `/excluir-conta`
declaravam **FAQPage**, um dado estruturado dizendo que aquelas páginas contêm
a seção de dúvidas. Elas não contêm.

Causa raiz, e é estrutural: o pré-renderizador gravava cada página **dentro do
laço**. A home vai primeiro e sobrescreve `dist/index.html`. As páginas
seguintes ainda não têm arquivo próprio, então o servidor de captura devolve
`index.html` — que a essa altura já carrega o `head` capturado da home. Elas
nasciam herdando JSON-LD, canonical e título da página inicial.

Isso explica um sintoma que eu havia tratado pela metade: carimbar metadado por
página consertava título e canonical, mas o JSON-LD continuava viajando.

Correção: capturar todas as páginas antes de gravar qualquer uma. Agora só a
home declara dados estruturados, e há dois guardas — um que reprova FAQPage em
página que não mostra dúvidas, outro que reprova `writeFileSync` dentro do laço
de captura.

## Total Blocking Time: tentado, não comprovado, revertido

TBT ficou em 260 ms, acima dos 200 ms da faixa boa. Tentei reduzi-lo carregando
o assistente de vendas sob demanda — é um botão flutuante abaixo da dobra, com
o qual ninguém interage antes de ler a página.

A primeira medição sugeriu 730 ms → 660 ms. Repeti três vezes o **mesmo build**
e obtive **286 ms, 541 ms e 1087 ms**. A variância engole qualquer diferença
que a mudança pudesse ter: esta máquina hospeda a produção e dezenas de
contêineres, e o Lighthouse simula CPU no processo local.

A mudança foi revertida. Ela era plausível, mas publicar otimização não
comprovada e chamá-la de melhoria é inventar resultado.

Fica registrado que **TBT não é um Core Web Vital**. Os Core Web Vitals são
LCP, CLS e INP; TBT é métrica de laboratório que correlaciona com INP. LCP
(1,6 s) e CLS (0) estão na faixa boa. INP só se mede com tráfego real, pelo
CrUX.

Para atacar TBT com evidência é preciso uma máquina de medição sem carga
concorrente, e três a cinco execuções por variante com comparação de mediana.

## Pendente
- **Alerta ativo do monitoramento**: hoje ele registra em arquivo. Ligar a um
  canal (Uptime Kuma push ou WhatsApp) exige credencial que está pendente de
  rotação.
- **Search Console**: pronto para "Validar correção". A aceitação depende do
  recrawl do Google.

## Falha no meu próprio monitoramento, e o alarme falso que ela causou

Monitor do tipo push no Uptime Kuma funciona **por ausência**: se o ping não
chega dentro da janela, ele considera o serviço caído.

Eu programei o ping para sair só na **mudança de estado**. O cron rodou certo
às 21:45, 22:00 e 22:15, todos com resultado `ok` — e justamente por continuar
`ok` nenhum ping foi enviado. O Kuma marcou "No heartbeat in the time window"
às 22:06 (pendente) e às 22:11 (caído, `important=1`), com o serviço íntegro.

O monitor está ligado ao canal de WhatsApp do dono. **Um alerta falso pode ter
sido enviado por volta das 22:11.** Não consigo confirmar pelos logs: o Kuma
registra o WARN do monitor, mas não registra envio bem-sucedido de notificação.

Alerta falso é pior que alerta nenhum, porque ensina a ignorar o canal.

Correção: o batimento passa a sair em **toda** execução. A supressão de
repetição fica com o Kuma, que é onde ela pertence — o monitor tem
`resend_interval` de 720 minutos, então um problema que dure o dia inteiro
avisa duas vezes, não noventa e seis. O registro de transições continua em
arquivo, para diagnóstico.

Verificado depois da correção: monitor de volta a `up` às 22:24, com a mensagem
"superficie publica ok". A mensagem do caminho de falha foi testada em
isolamento, sem disparar alerta real — sai como
`/robots.txt: HTTP 404, esperava 200 (+2)`.

**Observação separada, não introduzida por mim:** o monitor "DZ23 App" acusou
502 às 22:03, durante o deploy. Reinício de contêiner gera alerta. É
comportamento pré-existente e fica registrado como achado, não como regressão.


---

# Fechamento do TBT — 2026-08-24

## A máquina não comporta medição de laboratório

| Fato | Valor |
|---|---|
| Núcleos | **2** |
| Carga base da produção, sem nada meu rodando | 1,40 – 1,60 |
| CPU ociosa, amostrada em 30 s | 32% – 45% |
| Containers em execução | 27 |

Isolar um núcleo para o Lighthouse tomaria **metade da capacidade** da máquina
de 27 containers de produção. Não é opção.

## Uma hipótese minha, testada e desmentida

Levantei que a dispersão poderia ser causada pelos meus próprios testes rodando
em paralelo. Repeti as 5+5 execuções com a máquina no estado mais quieto
possível:

| Métrica | Durante meus testes | Máquina quieta |
|---|---|---|
| TBT mediana (mobile) | 325 ms | 281 ms |
| **Dispersão do TBT** | 185% | **212%** |

A dispersão **não melhorou**. A hipótese estava errada, e a medição disse isso.

## O que o mínimo revelou, e a mediana escondia

| Lote | TBT mediana | TBT **mínimo** |
|---|---|---|
| Primeiro | 325 ms | **266 ms** |
| Segundo | 281 ms | **253 ms** |

A mediana oscila; o **mínimo é estável entre lotes — 5% de diferença**. Em
ambiente ruidoso o melhor caso é a estatística confiável, porque representa a
execução menos contaminada.

E ele diz o que a mediana não dizia: **mesmo no melhor caso o TBT fica em
~253 ms**, acima dos 200 ms. Isso é piso, não ruído.

## Causa raiz, atribuída

| Origem | Custo |
|---|---|
| `index-*.js` — avaliação de script | **601 ms** |
| Tarefas longas do mesmo arquivo | 243 ms + 239 ms + 102 ms |
| Style & Layout | 199 ms |

É a hidratação da landing inteira — 1.223 linhas de componente — de uma vez.
`content-visibility: auto` já está aplicado a 6 seções, mas ele adia
*renderização*, não *hidratação*: o React continua criando cada componente.

## Por que não corrigi

O único lever com efeito real é hidratação parcial (ilhas), que significa
reestruturar a landing inteira. É mudança arquitetural de risco alto, para uma
métrica de laboratório, numa página cujos Core Web Vitals **medidos** estão bons:
LCP 1,6–1,8 s e CLS 0,000 com dispersão de 12% a 26%.

O instrumento correto para essa pergunta é o **INP**, que é Core Web Vital, só
existe em campo, e já está implementado e comprovadamente recebendo em
produção. Ele responde se há problema real de responsividade; o TBT apenas
sugere.

**Recomendação, com a evidência acima:** esperar o INP de campo acumular. Se o
INP real ficar acima de 200 ms, a reestruturação se justifica e passa a ter
critério de sucesso mensurável. Antes disso, seria refatorar às cegas contra um
proxy que esta máquina não mede com confiança.

## Metodologia registrada para quem repetir

Nesta máquina, comparar medianas de Lighthouse é inútil. Comparar **mínimos de
5 execuções** funciona: eles se repetem dentro de 5%. Quem for medir uma
otimização aqui deve usar o mínimo, e declarar a dispersão junto do número.
