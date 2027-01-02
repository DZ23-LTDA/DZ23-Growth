/*
 * Barreira de rede dos testes: só saem da máquina de teste os pedidos a localhost, 127.0.0.1, ::1 e ao PostgreSQL de teste.
 * JavaScript puro de propósito: o vitest o carrega pelo `barreira-rede.setup.ts`, e os processos Node que um teste abre o recebem por
 * `NODE_OPTIONS --import`. A recusa diz o endereço e o teste; nunca caminho, cabeçalho, chave ou corpo.
 */
/* global process, URL */
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import threads from 'node:worker_threads';

const CHAVE = Symbol.for('dz23.barreira-rede');
const LOCAIS = new Set(['localhost', '127.0.0.1', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']);
/** Só as variáveis que os testes usam para o banco; DATABASE_URL solta não libera nada. */
const BANCO_DE_TESTE = /^(?:\w+_DATABASE_INTEGRATION_URL|QA_DATABASE_URL|MIGRATION_CYCLE_DATABASE_URL)$/u;
const CONSULTAS = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr',
  'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse', 'lookupService'];

const limpar = (host) => String(host).toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
const local = (host) => LOCAIS.has(limpar(host));

/** "host:porta" de cada PostgreSQL de teste fora da própria máquina (o de serviço do CI, por exemplo). */
function bancosDeTeste(env) {
  if (env.DZ23_BARREIRA_POSTGRES !== undefined) return env.DZ23_BARREIRA_POSTGRES.split(',').filter(Boolean);
  return Object.entries(env).filter(([nome, valor]) => BANCO_DE_TESTE.test(nome) && valor).flatMap(([, valor]) => {
    try {
      const url = new URL(valor);
      return /^postgres(ql)?:$/u.test(url.protocol) && url.hostname ? [`${limpar(url.hostname)}:${url.port || 5432}`] : [];
    } catch {
      return [];
    }
  });
}

function instalar() {
  const bancos = new Set(bancosDeTeste(process.env));
  const nomesDeBanco = new Set([...bancos].map((alvo) => alvo.slice(0, alvo.lastIndexOf(':'))));
  const depois = process.nextTick.bind(process);
  let pendentes = [];

  const barreira = {
    /** O vitest troca por uma que diz o teste em curso. */
    contexto: () => process.env.DZ23_BARREIRA_CONTEXTO || process.argv[1] || 'processo de teste',
    /** Esvazia e devolve as tentativas: as deste processo e as dos filhos (pelo arquivo). */
    recolher() {
      const lista = pendentes;
      pendentes = [];
      const arquivo = process.env.DZ23_BARREIRA_LOG;
      if (arquivo && existsSync(arquivo)) {
        lista.push(...readFileSync(arquivo, 'utf8').split('\n').filter(Boolean));
        rmSync(arquivo, { force: true });
      }
      return lista;
    },
    /** Reprova quem tentou sair, mesmo que o código testado tenha engolido o erro. */
    cobrar() {
      const lista = barreira.recolher();
      if (lista.length) throw new Error([...new Set(lista)].join('\n'));
    },
  };

  function recusar(alvo, via) {
    const mensagem = `Barreira de rede dos testes: saída recusada para ${alvo} (${via}) no teste "${barreira.contexto()}". `
      + 'Use um simulador em localhost, 127.0.0.1 ou ::1.';
    // Filho escreve no arquivo, para o teste que o abriu ser cobrado; o próprio processo guarda na memória.
    if (barreira.filho && process.env.DZ23_BARREIRA_LOG) appendFileSync(process.env.DZ23_BARREIRA_LOG, `${mensagem.replaceAll('\n', ' ')}\n`);
    else pendentes.push(mensagem);
    return Object.assign(new Error(mensagem), { code: 'DZ23_BARREIRA_REDE' });
  }

  const liberado = (host, porta) => local(host) || bancos.has(`${limpar(host)}:${porta}`);
  const alvoDe = (host, porta) => (String(host).includes(':') ? `[${limpar(host)}]:${porta}` : `${host}:${porta}`);

  // net, tls, http, https, fetch e undici passam todos por aqui.
  const conectar = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    // O próprio Node chama com a lista já normalizada ([opções, retorno]).
    const primeiro = Array.isArray(args[0]) ? args[0][0] : args[0];
    let opcoes;
    if (primeiro !== null && typeof primeiro === 'object') opcoes = primeiro;
    else if (typeof primeiro === 'string' && !(Number(primeiro) >= 0)) opcoes = { path: primeiro };
    else opcoes = { port: primeiro, host: typeof args[1] === 'string' ? args[1] : undefined };
    const falhar = (alvo, via) => {
      const erro = recusar(alvo, via);
      this.connecting = true;
      depois(() => this.destroy(erro));
      return this;
    };
    if (opcoes.path) {
      // Socket local; caminho de rede do Windows (\\servidor\pipe) sai da máquina.
      return /^[\\/]{2}(?![.?][\\/])/u.test(opcoes.path) ? falhar('caminho de rede', 'pipe') : conectar.apply(this, args);
    }
    const host = opcoes.host || 'localhost';
    const porta = Number(opcoes.port);
    if (liberado(host, porta)) return conectar.apply(this, args);
    // Busca própria de endereço com um nome: o destino de verdade é o que ela devolve (a conexão é conferida com ele).
    if (typeof opcoes.lookup === 'function' && !net.isIP(limpar(host))) {
      const buscar = opcoes.lookup;
      const conferida = (nome, ajustes, retorno) => buscar(nome, ajustes, (erro, endereco, familia) => {
        if (erro) return retorno(erro);
        const fora = [endereco].flat().map((item) => item?.address ?? item).find((ip) => !liberado(ip, porta));
        return fora === undefined ? retorno(null, endereco, familia) : retorno(recusar(alvoDe(fora, porta), `conexão, nome ${nome}`));
      });
      const novas = { ...opcoes, lookup: conferida };
      return conectar.call(this, novas, Array.isArray(args[0]) ? args[0][1] : args.find((arg) => typeof arg === 'function'));
    }
    return falhar(alvoDe(host, porta), 'conexão');
  };

  /** Troca `objeto[nome]`, com as marcas do original (é por elas que o `util.promisify` do `lookup` devolve endereço e família). */
  function trocar(objeto, nome, nova) {
    const original = objeto[nome];
    if (typeof original !== 'function') return;
    const funcao = nova(original);
    for (const marca of Object.getOwnPropertySymbols(original)) funcao[marca] = original[marca];
    objeto[nome] = funcao;
  }

  const nomeLiberado = (nome) => !nome || local(nome) || nomesDeBanco.has(limpar(nome));
  for (const [objeto, promessa] of [[dns, false], [dns.promises, true]]) {
    trocar(objeto, 'lookup', (original) => function lookup(nome, ...resto) {
      // Endereço numérico não consulta ninguém.
      if (nomeLiberado(nome) || net.isIP(nome)) return original.call(this, nome, ...resto);
      const erro = recusar(nome, 'DNS');
      if (promessa) return Promise.reject(erro);
      return depois(resto.at(-1), erro);
    });
  }
  for (const [objeto, promessa] of [[dns, false], [dns.Resolver.prototype, false], [dns.promises, true], [dns.promises.Resolver.prototype, true]]) {
    for (const consulta of CONSULTAS) {
      trocar(objeto, consulta, (original) => function consultar(nome, ...resto) {
        if (local(nome)) return original.call(this, nome, ...resto);
        const erro = recusar(nome, 'DNS');
        if (promessa) return Promise.reject(erro);
        return depois(resto.at(-1), erro);
      });
    }
  }

  trocar(dgram.Socket.prototype, 'send', (original) => function send(mensagem, ...resto) {
    const host = resto.find((item) => typeof item === 'string');
    if (host === undefined || local(host)) return original.call(this, mensagem, ...resto);
    const porta = resto.filter((item) => typeof item === 'number').at(-1);
    const erro = recusar(alvoDe(host, porta), 'UDP');
    const retorno = resto.findLast((item) => typeof item === 'function');
    return depois(() => (retorno ? retorno(erro) : this.emit('error', erro)));
  });
  trocar(dgram.Socket.prototype, 'connect', (original) => function connect(porta, host, ...resto) {
    if (typeof host !== 'string' || local(host)) return original.call(this, porta, host, ...resto);
    const erro = recusar(alvoDe(host, porta), 'UDP');
    return depois(() => this.emit('error', erro));
  });

  // Processos Node filhos: o ambiente leva a barreira, mesmo quando o teste monta um ambiente próprio.
  const opcao = `--import=${import.meta.url}`;
  function ambiente(env) {
    const opcoes = env.NODE_OPTIONS ?? '';
    return {
      ...env,
      NODE_OPTIONS: opcoes.includes(opcao) ? opcoes : `${opcoes} ${opcao}`.trim(),
      DZ23_BARREIRA_POSTGRES: [...bancos].join(','),
      DZ23_BARREIRA_LOG: process.env.DZ23_BARREIRA_LOG,
      DZ23_BARREIRA_CONTEXTO: barreira.contexto(),
    };
  }
  barreira.ambiente = ambiente;
  // spawn, exec, execFile e fork.
  trocar(childProcess.ChildProcess.prototype, 'spawn', (original) => function spawn(opcoes) {
    const env = Object.fromEntries((opcoes.envPairs ?? []).map((par) => [par.slice(0, par.indexOf('=', 1)), par.slice(par.indexOf('=', 1) + 1)]));
    return original.call(this, { ...opcoes, envPairs: Object.entries(ambiente(env)).map(([nome, valor]) => `${nome}=${valor}`) });
  });
  for (const nome of ['spawnSync', 'execFileSync', 'execSync']) {
    trocar(childProcess, nome, (original) => function sincrono(comando, ...resto) {
      const posicao = resto.findIndex((item) => item !== null && typeof item === 'object' && !Array.isArray(item));
      const opcoes = posicao < 0 ? {} : resto[posicao];
      const novas = { ...opcoes, env: ambiente(opcoes.env ?? process.env) };
      if (posicao >= 0) return original.call(this, comando, ...resto.with(posicao, novas));
      // Sem opções: elas entram depois da lista de argumentos, quando houver.
      return original.call(this, comando, ...(Array.isArray(resto[0]) ? [resto[0], novas] : [novas]));
    });
  }

  // Linha de execução não relê o NODE_OPTIONS herdado, e a de código em texto (`eval`) ignora `--import`: vai `--require` nos argumentos dela.
  const Original = threads.Worker;
  threads.Worker = class Worker extends Original {
    constructor(arquivo, opcoes = {}) {
      super(arquivo, {
        ...opcoes,
        execArgv: [...(opcoes.execArgv ?? process.execArgv), '--require', fileURLToPath(import.meta.url)],
        env: opcoes.env === threads.SHARE_ENV ? opcoes.env : ambiente(opcoes.env ?? process.env),
      });
    }
  };

  syncBuiltinESMExports();
  return barreira;
}

if (!globalThis[CHAVE]) {
  // Quem já chega com o arquivo de registro no ambiente é processo ou linha de execução aberta por um teste.
  const filho = Boolean(process.env.DZ23_BARREIRA_LOG);
  globalThis[CHAVE] = Object.assign(instalar(), { filho });
}

export default globalThis[CHAVE];
