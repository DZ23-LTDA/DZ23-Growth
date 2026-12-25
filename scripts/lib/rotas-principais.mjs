// F1-I3: rotas principais do app (de `e2e/helpers/main-routes.ts`) e sessão simulada para os verificadores.
//
// O Node 26 roda TypeScript direto (remove os tipos), mas não acha import sem extensão ("./types"),
// que é o estilo do `src/`. Um gancho de resolução completa `.ts`/`/index.ts` SÓ para import relativo
// feito de dentro de um `.ts` do repositório; o resto segue a resolução normal.
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createJiti } from 'jiti';

const RAIZ = resolve(import.meta.dirname, '..', '..');
const SRC = resolve(RAIZ, 'src');
const ROTAS = resolve(RAIZ, 'e2e', 'helpers', 'main-routes.ts');
const SESSAO = resolve(RAIZ, 'e2e', 'helpers', 'owner-session.ts');
const COM_EXTENSAO = /\.[cm]?[jt]sx?$/u;

let ganchoRegistrado = false;

function registrarGanchoTs() {
  if (ganchoRegistrado) return;
  ganchoRegistrado = true;
  registerHooks({
    resolve(especificador, contexto, proximo) {
      const relativo = especificador.startsWith('./') || especificador.startsWith('../');
      // F2-J3: o apelido `@/` do Vite/tsconfig aponta para `src/` (ex.: settings-navigation.ts).
      const apelido = especificador.startsWith('@/');
      const pai = contexto.parentURL;
      if ((relativo || apelido) && pai?.startsWith('file:') && pai.endsWith('.ts') && !COM_EXTENSAO.test(especificador)) {
        const base = apelido ? resolve(SRC, especificador.slice(2)) : resolve(dirname(fileURLToPath(pai)), especificador);
        for (const candidato of [`${base}.ts`, resolve(base, 'index.ts')]) {
          if (existsSync(candidato)) return proximo(pathToFileURL(candidato).href, contexto);
        }
      }
      return proximo(especificador, contexto);
    },
  });
}

/** `[{ id, label, path, url, origin }]` (`url` = `path` mais a consulta `?aba=` das abas da F5 e da F6) — a mesma lista que os testes e2e de acessibilidade e de 390 px usam. */
export async function carregarRotasPrincipais() {
  registrarGanchoTs();
  const modulo = await import(pathToFileURL(ROTAS).href);
  return modulo.mainRoutes();
}

/**
 * Para onde vai cada pedido do navegador ao conferir uma tela do app:
 *   - "api": caminho `/api/...` em QUALQUER host — respondido pela simulação, nunca enviado;
 *   - "alvo": página e arquivos do próprio alvo (e `data:`/`blob:`);
 *   - "cortar": qualquer outro host.
 */
export function destinoDaRequisicao(endereco, hostDoAlvo) {
  const url = new URL(endereco);
  if (url.protocol === 'data:' || url.protocol === 'blob:') return 'alvo';
  if (url.pathname.startsWith('/api/')) return 'api';
  return url.hostname === hostDoAlvo ? 'alvo' : 'cortar';
}

/**
 * Prepara um contexto do Playwright com o dono da empresa A simulado (a mesma simulação dos testes
 * e2e: `/me` com o acesso efetivo, listas vazias de empresa recém-criada). O build pode apontar a API
 * para qualquer endereço (inclusive o de produção): o pedido é respondido dentro do navegador e
 * nunca sai. Devolve os hosts que alguma página tentou alcançar e foram cortados.
 */
export async function prepararSessaoApp(contexto, { hostDoAlvo, ramo = 'comercio' }) {
  // A sessão simulada usa o código do servidor (imports `.js` de arquivos `.ts` e classes com parâmetro
  // de propriedade), que o Node não roda direto: carrega pelo mesmo jiti de `contrato-planos.mjs`.
  const sessao = await createJiti(resolve(RAIZ, 'scripts', 'lib', 'rotas-principais.mjs'), { alias: { '@': SRC } }).import(SESSAO);
  // Barreira e sessão salva: a simulação do dono responde só à "API" deste endereço local, que
  // ninguém usa — quem responde de verdade é o tratador abaixo (registrado depois, atende primeiro).
  const cortados = await sessao.prepareOwnerSession(contexto, 'http://127.0.0.1:9', ramo);
  await contexto.route('**/*', async (rota) => {
    const destino = destinoDaRequisicao(rota.request().url(), hostDoAlvo);
    if (destino === 'api') return sessao.answerApi(rota, ramo);
    if (destino === 'alvo') return rota.continue();
    cortados.push(new URL(rota.request().url()).origin);
    return rota.abort();
  });
  return { cortados, abrirRota: sessao.openRoute };
}
