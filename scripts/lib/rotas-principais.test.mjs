// F1-I3: o verificador de responsividade passa a ler as rotas principais do app de `e2e/helpers/main-routes.ts`
// (a mesma lista da I2, nascida do registro único) e confere cada uma logado com a sessão simulada.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { carregarRotasPrincipais, destinoDaRequisicao, prepararSessaoApp } from "./rotas-principais.mjs";

test("lê as rotas principais de main-routes.ts: absolutas, sem repetição, menu primeiro e extras no fim", async () => {
  const rotas = await carregarRotasPrincipais();
  assert.ok(rotas.length >= 10, `poucas rotas: ${rotas.length}`);
  const caminhos = rotas.map((rota) => rota.path);
  // F5-J1: as abas de Compras, Estoque e Caixa repetem o caminho com `?aba=` diferente; o que não pode repetir é o endereço (`url`).
  const enderecos = rotas.map((rota) => rota.url);
  assert.equal(new Set(enderecos).size, enderecos.length, "endereço repetido");
  for (const caminho of caminhos) assert.match(caminho, /^\/[a-z0-9/-]*$/u);
  assert.equal(caminhos[0], "/dashboard");
  assert.ok(caminhos.includes("/dashboard/configuracoes/usuarios-e-perfis"));
  assert.ok(caminhos.includes("/dashboard/configuracoes/auditoria"));
  // F2-J1 acrescentou telas da F2 depois do Onboarding: as extras seguem no fim, em bloco.
  assert.ok(caminhos.includes("/onboarding"));
  const primeiraExtra = rotas.findIndex((rota) => rota.origin === "extra");
  assert.ok(primeiraExtra > 0 && rotas.slice(primeiraExtra).every((rota) => rota.origin === "extra"), "extra fora do fim");
});

// F2-J3: `src/pages/settings/settings-navigation.ts` (importado por main-routes.ts desde a J1) usa o
// apelido `@/` do Vite (`@/features/imports/paths`). Sem resolver o apelido, o Node para com
// "Cannot find package '@/features'" e o `verify:responsivo` do `npm run check` cai inteiro.
test("resolve o apelido @/ do src (telas da F2 fora do menu entram na lista)", async () => {
  const caminhos = (await carregarRotasPrincipais()).map((rota) => rota.path);
  assert.ok(caminhos.includes("/dashboard/vendas/novo"), "falta a venda nova");
  assert.ok(caminhos.some((caminho) => caminho.startsWith("/dashboard/configuracoes/") && caminho.includes("import")), "falta Importar dados");
});

// F4-J1: o fiscal entra na lista: a lista de notas vem do menu; o detalhe (nota do seed) e as Configurações fiscais, como extras.
test("o fiscal está nas rotas principais: lista (menu), detalhe da nota do seed e Configurações fiscais", async () => {
  const rotas = await carregarRotasPrincipais();
  const porCaminho = new Map(rotas.map((rota) => [rota.path, rota]));
  assert.equal(porCaminho.get("/dashboard/fiscal")?.origin, "menu");
  assert.equal(porCaminho.get("/dashboard/fiscal/aaaaaaaa-0000-4000-8000-0000000000f4")?.origin, "extra");
  assert.equal(porCaminho.get("/dashboard/configuracoes/fiscal")?.origin, "extra");
});

// F5-J1: compras, estoque, caixa, OS e agenda entram na lista. As telas vêm do menu; cada aba (`?aba=`), o detalhe da OS do seed e as
// Configurações da F5 entram como extras. `path` é o caminho sem consulta (o que a página tem de ter ao abrir) e `url` o que se abre.
test("a F5 está nas rotas principais: telas do menu, cada aba com ?aba=, detalhe da OS do seed e Configurações", async () => {
  const rotas = await carregarRotasPrincipais();
  const porUrl = new Map(rotas.map((rota) => [rota.url, rota]));
  for (const rota of rotas) assert.ok(rota.url === rota.path || rota.url.startsWith(`${rota.path}?aba=`), `url fora do padrão: ${rota.url}`);
  // Endereço (`url`) único: conferido no primeiro teste deste arquivo (F5-J2, triagem T6 da J1).
  for (const caminho of ["/dashboard/compras", "/dashboard/estoque", "/dashboard/caixa", "/dashboard/agenda", "/dashboard/ordens-de-servico"]) {
    assert.equal(porUrl.get(caminho)?.origin, "menu", caminho);
  }
  assert.equal(porUrl.get("/dashboard/compras?aba=notas")?.path, "/dashboard/compras");
  assert.equal(porUrl.get("/dashboard/estoque?aba=lotes")?.path, "/dashboard/estoque");
  assert.equal(porUrl.get("/dashboard/caixa?aba=turno")?.path, "/dashboard/caixa");
  assert.equal(porUrl.get("/dashboard/ordens-de-servico/aaaaaaaa-0000-4000-8000-0000000000f5")?.origin, "extra");
  assert.equal(porUrl.get("/dashboard/configuracoes/estoque")?.origin, "extra");
});

// F6-J1: Relatórios continua um item só do menu; as abas e um relatório aberto de cada domínio entram como extras.
test("a F6 está nas rotas principais: Relatórios do menu, cada aba e um relatório aberto de cada domínio", async () => {
  const porUrl = new Map((await carregarRotasPrincipais()).map((rota) => [rota.url, rota]));
  assert.equal(porUrl.get("/dashboard/relatorios")?.origin, "menu");
  for (const aba of ["visao-geral", "biblioteca", "meus-relatorios", "visoes-salvas", "exportacoes", "envios"]) {
    assert.equal(porUrl.get(`/dashboard/relatorios?aba=${aba}`)?.path, "/dashboard/relatorios", aba);
  }
  for (const chave of ["dre_gerencial", "vendas", "compras", "estoque", "cmv", "contratos", "resumo_operacional"]) {
    assert.equal(porUrl.get(`/dashboard/relatorios?aba=biblioteca&relatorio=${chave}`)?.origin, "extra", chave);
  }
});

test("chamada de API vai para a simulação em qualquer host — nunca sai da máquina", () => {
  assert.equal(destinoDaRequisicao("https://api.dz23.com.br/api/auth/me", "127.0.0.1"), "api");
  assert.equal(destinoDaRequisicao("http://127.0.0.1:18095/api/auth/refresh", "127.0.0.1"), "api");
  assert.equal(destinoDaRequisicao("https://app.dz23.localhost/api/vendas?x=1", "app.dz23.localhost"), "api");
});

test("página e arquivos do alvo seguem; qualquer outro host é cortado", () => {
  assert.equal(destinoDaRequisicao("http://127.0.0.1:18095/dashboard", "127.0.0.1"), "alvo");
  assert.equal(destinoDaRequisicao("http://127.0.0.1:18095/assets/index.js", "127.0.0.1"), "alvo");
  assert.equal(destinoDaRequisicao("https://www.dz23.localhost/dashboard", "www.dz23.localhost"), "alvo");
  assert.equal(destinoDaRequisicao("https://www.dz23.com.br/dashboard", "127.0.0.1"), "cortar");
  assert.equal(destinoDaRequisicao("https://fonts.googleapis.com/css", "127.0.0.1"), "cortar");
  assert.equal(destinoDaRequisicao("data:image/png;base64,AAAA", "127.0.0.1"), "alvo");
});

test("o verificador usa a lista de main-routes.ts e mantém as páginas públicas de sempre", () => {
  const fonte = readFileSync(new URL("../verificar-responsividade.mjs", import.meta.url), "utf8");
  assert.match(fonte, /carregarRotasPrincipais/u);
  assert.match(fonte, /prepararSessaoApp/u);
  assert.match(fonte, /'\/precos'/u);
  assert.match(fonte, /alvoDeVerificacao/u);
});

test("a sessão simulada do app carrega neste Node e entrega a abertura de tela (verify:responsivo depende dela)", async () => {
  const rotas = [];
  const contexto = { addInitScript: async () => {}, addCookies: async () => {}, route: async (padrao) => { rotas.push(padrao); }, on: () => {} };
  const { cortados, abrirRota } = await prepararSessaoApp(contexto, { hostDoAlvo: "127.0.0.1" });
  assert.equal(typeof abrirRota, "function");
  assert.deepEqual(cortados, []);
  assert.ok(rotas.includes("**/*"));
});
