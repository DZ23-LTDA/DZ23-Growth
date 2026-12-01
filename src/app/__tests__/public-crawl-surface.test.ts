import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { PAGINAS_PUBLICAS } from "../../../scripts/lib/public-pages.mjs";

/**
 * A superfície pública tem quatro declarações independentes: o sitemap, a lista
 * de pré-renderização, o `llms.txt` e o roteador. Elas já divergiram duas vezes
 * — o sitemap anunciou `/termos` antes da rota existir, e depois a lista de
 * rotas do nginx esqueceu `/termos` e derrubou também `robots.txt`,
 * `sitemap.xml` e `llms.txt` para 404 em produção.
 *
 * Estes testes não substituem o `npm run verify:routing`, que sobe o nginx de
 * verdade. Eles pegam a divergência antes, sem Docker, em milissegundos.
 */

const RAIZ = resolve(import.meta.dirname, "../../..");
const ler = (caminho: string) => readFileSync(resolve(RAIZ, caminho), "utf8");

const ORIGEM = "https://www.dz23.com.br";
const PREFIXOS_PRIVADOS = ["/dashboard", "/auth", "/admin", "/api"];

function caminhoNaOrigemCanonica(valor: string): string | null {
  try {
    const url = new URL(valor);
    return url.origin === ORIGEM && !url.username && !url.password && !url.search && !url.hash
      ? url.pathname || "/"
      : null;
  } catch {
    return null;
  }
}

function urlsDoSitemap(): string[] {
  return [...ler("public/sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/gu)].map((m) => m[1]!);
}

function caminhosDoSitemap(): string[] {
  return urlsDoSitemap()
    .map(caminhoNaOrigemCanonica)
    .filter((rota): rota is string => rota !== null);
}

// F1-B5: a lista saiu de `scripts/prerender.mjs` para um módulo próprio, lido
// pelo pré-render e por estes testes — sem expressão regular sobre o código.
function paginasPreRenderizadas(): Array<{ rota: string; titulo: string; descricao: string }> {
  return PAGINAS_PUBLICAS.map(({ rota, titulo, descricao }) => ({ rota, titulo, descricao }));
}

function rotasPreRenderizadas(): string[] {
  return paginasPreRenderizadas().map((pagina) => pagina.rota);
}

describe("superfície pública rastreável", () => {
  it("toda URL do sitemap é uma página que o build pré-renderiza", () => {
    const preRenderizadas = new Set(rotasPreRenderizadas());
    const anunciadas = caminhosDoSitemap();

    // Uma URL anunciada sem página atrás é exatamente o soft 404 que o Search
    // Console reclama: o Google busca, recebe casca ou erro, e desindexa.
    expect(anunciadas.filter((rota) => !preRenderizadas.has(rota))).toEqual([]);
  });

  it("toda página pré-renderizada está anunciada no sitemap", () => {
    const anunciadas = new Set(caminhosDoSitemap());
    expect(rotasPreRenderizadas().filter((rota) => !anunciadas.has(rota))).toEqual([]);
  });

  it("o sitemap não anuncia rota privada", () => {
    const privadas = caminhosDoSitemap()
      .filter((rota) => PREFIXOS_PRIVADOS.some((prefixo) => rota.startsWith(prefixo)));
    expect(privadas).toEqual([]);
  });

  it("toda URL do sitemap usa a origem canônica, com www e https", () => {
    for (const url of urlsDoSitemap()) {
      expect(caminhoNaOrigemCanonica(url), url).not.toBeNull();
    }
  });

  it("rejeita hosts que apenas imitam a origem canônica", () => {
    expect(caminhoNaOrigemCanonica("https://www.dz23.com.br.atacante.example/termos")).toBeNull();
    expect(caminhoNaOrigemCanonica("https://atacante.example/https://www.dz23.com.br/termos")).toBeNull();
    expect(caminhoNaOrigemCanonica("https://www.dz23.com.br/termos")).toBe("/termos");
  });

  it("o sitemap não anuncia URL com barra final, que o nginx redirecionaria", () => {
    // `try_files $uri $uri/` responde 301 para o diretório. Anunciar a forma
    // com barra faria o Google seguir redirect a cada rastreio.
    const comBarra = urlsDoSitemap().filter((url) => url !== `${ORIGEM}/` && url.endsWith("/"));
    expect(comBarra).toEqual([]);
  });

  it("o robots.txt aponta o sitemap e libera as páginas públicas", () => {
    const robots = ler("public/robots.txt");
    expect(robots).toContain(`Sitemap: ${ORIGEM}/sitemap.xml`);
    for (const rota of rotasPreRenderizadas()) {
      const bloqueada = [...robots.matchAll(/^Disallow:\s*(\S+)/gmu)]
        .map((m) => m[1]!)
        .some((prefixo) => prefixo !== "/" && rota.startsWith(prefixo.replace(/\/$/u, "")));
      expect(bloqueada, `${rota} está bloqueada no robots.txt`).toBe(false);
    }
  });

  it("o llms.txt anuncia todas as páginas públicas", () => {
    // Faltava /excluir-conta: o arquivo existe para orientar quem lê por
    // máquina, e omitir uma página pública é dar um mapa incompleto.
    const texto = ler("public/llms.txt");
    for (const rota of rotasPreRenderizadas()) {
      const url = rota === "/" ? `${ORIGEM}/` : `${ORIGEM}${rota}`;
      expect(texto, `llms.txt não menciona ${rota}`).toContain(url);
    }
  });

  it("o llms.txt só aponta páginas que existem", () => {
    const alvos = [...ler("public/llms.txt").matchAll(/\((https:\/\/www\.dz23\.com\.br[^)]*)\)/gu)]
      .map((m) => m[1]!.replace(/#.*$/u, ""))
      .map(caminhoNaOrigemCanonica)
      .filter((rota): rota is string => rota !== null);
    const preRenderizadas = new Set(rotasPreRenderizadas());
    const inexistentes = alvos
      .filter((rota) => !preRenderizadas.has(rota));
    expect(inexistentes).toEqual([]);
  });
});

describe("metadados por página", () => {
  it("a lista de pré-renderização foi lida — senão os testes abaixo passariam vazios", () => {
    expect(paginasPreRenderizadas().length).toBeGreaterThanOrEqual(4);
  });

  it("cada página tem título próprio", () => {
    // As quatro páginas compartilhavam o mesmo <title> e o mesmo canonical
    // apontando para a home: para o Google, quatro URLs duplicadas que se
    // anulam. Título repetido é o primeiro sintoma.
    const titulos = paginasPreRenderizadas().map((pagina) => pagina.titulo);
    expect(new Set(titulos).size).toBe(titulos.length);
  });

  it("cada página tem descrição própria", () => {
    const descricoes = paginasPreRenderizadas().map((pagina) => pagina.descricao);
    expect(new Set(descricoes).size).toBe(descricoes.length);
  });

  it("o pré-renderizador reescreve canonical e og:url por página", () => {
    const fonte = ler("scripts/lib/public-pages.mjs");
    expect(ler("scripts/prerender.mjs")).toContain("comMetadadosProprios(");
    expect(fonte).toContain('rel="canonical" href="${url}"');
    expect(fonte).toContain('property="og:url" content="${url}"');
  });

  it("captura todas as páginas antes de gravar qualquer uma", () => {
    // Gravar dentro do laço corrompia o resto: a home vai primeiro e
    // sobrescreve `dist/index.html`; as páginas seguintes ainda não têm
    // arquivo próprio, recebem esse `index.html` já capturado e nascem
    // herdando o `head` da home — canonical, título e JSON-LD de FAQ.
    const fonte = ler("scripts/prerender.mjs");
    const laco = /for \(const pagina_ of PAGINAS\) \{([\s\S]*?)\n {2}\}/u.exec(fonte)?.[1] ?? "";
    expect(laco).not.toContain("writeFileSync");
    expect(fonte).toContain("capturas.push");
  });

  it("o pré-renderizador falha alto se o metadado não for encontrado", () => {
    // Substituição silenciosa que não casa deixaria o canonical errado no ar
    // sem nenhum sinal — foi assim que o defeito passou despercebido.
    expect(ler("scripts/lib/public-pages.mjs")).toContain("ficaria errado em silêncio");
  });
});

describe("página de erro", () => {
  it("o pré-renderizador remove o canonical e garante noindex/nofollow na 404", () => {
    // Uma 404 que declara a home como sua versão canônica diz ao Google que
    // todo endereço inexistente é a home — o próprio sinal de soft 404.
    const fonte = ler("scripts/prerender.mjs");
    expect(fonte).toContain('content="noindex, nofollow"');
    expect(fonte).toContain("continua declarando canonical");
    expect(fonte).toContain("saiu sem noindex");
  });
});

describe("separação entre o site público e a aplicação", () => {
  it("existe um robots.txt próprio para a aplicação", () => {
    const robots = ler("public/robots-app.txt");
    expect(robots).toMatch(/^Disallow:\s*\/$/mu);
    expect(robots).not.toMatch(/^Allow:/mu);
  });

  it("o nginx escolhe o robots.txt pelo host", () => {
    // O mesmo container atende app., www. e o ápice: um arquivo só serviria
    // os três, e a aplicação autenticada herdaria as permissões do site.
    const nginx = ler("nginx.conf");
    expect(nginx).toContain("map $host $arquivo_robots");
    expect(nginx).toMatch(/^\s*app\.dz23\.com\.br\s+\/robots-app\.txt\s*;\s*$/mu);
    expect(nginx).toContain("try_files $arquivo_robots =404");
  });

  it("toda página pré-renderizada é indexável no nginx (sem X-Robots-Tag noindex)", () => {
    // F1-B5: /precos virou página pública. Se o mapa do nginx não a listar, o
    // cabeçalho `noindex` desfaz em produção o canonical que o HTML declara.
    const nginx = ler("nginx.conf");
    const mapa = /map "\$host:\$request_uri" \$search_robots_policy \{([\s\S]*?)\n\}/u.exec(nginx)?.[1] ?? "";
    const liberadas = [...mapa.matchAll(/^\s*~(\S+)\s+""\s*;\s*$/gmu)].map((m) => new RegExp(m[1]!, "u"));
    expect(liberadas.length).toBeGreaterThan(0);
    for (const rota of rotasPreRenderizadas()) {
      const indexavel = liberadas.some((padrao) => padrao.test(`www.dz23.com.br:${rota}`));
      expect(indexavel, `${rota} recebe noindex do nginx`).toBe(true);
    }
  });

  it("mantem a politica de indexacao no caminho original apos o try_files", () => {
    const nginx = ler("nginx.conf");
    expect(nginx).toContain('map "$host:$request_uri" $search_robots_policy');
    expect(nginx).not.toContain('map "$host:$uri" $search_robots_policy');
  });
});

describe("configuração do nginx público", () => {
  const nginx = ler("nginx.conf");

  it("procura o arquivo antes de recusar o endereço", () => {
    // O defeito publicado era o contrário: `return 404` antes do `try_files`,
    // o que derrubou robots.txt, sitemap.xml e llms.txt — nenhum deles casa
    // com o bloco de extensões estáticas, então dependem do `location /`.
    const bloco = /location \/ \{([\s\S]*?)\n {2}\}/u.exec(nginx)?.[1] ?? "";
    expect(bloco).toContain("try_files");
    expect(bloco).not.toContain("return 404");
  });

  it("resolve diretório por index.html, não por redirect de barra final", () => {
    expect(nginx).toContain("try_files $uri $uri/index.html");
    expect(nginx).not.toMatch(/try_files \$uri \$uri\/ /u);
  });

  it("mantém uma página de erro real com status 404", () => {
    expect(nginx).toContain("error_page 404 /404.html");
  });
});
