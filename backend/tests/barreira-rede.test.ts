import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import dns, { Resolver } from 'node:dns';
import { lookup as lookupNomeado } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { Worker } from 'node:worker_threads';

import { request as undiciRequest } from 'undici';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

/** Cada caminho de rede para fora da máquina é recusado na hora. Os alvos são reservados (192.0.2.0/24 e .invalid): ninguém os atende. */
type Barreira = { recolher(): string[]; cobrar(): void };
const barreira = () => (globalThis as Record<symbol, unknown>)[Symbol.for('dz23.barreira-rede')] as Barreira;
const IP = '192.0.2.1';
const NOME = 'fora.invalid';
const AVISO = /Barreira de rede dos testes: saída recusada para /u;
const SIGILO = 'valor-que-nao-pode-aparecer';

const recusa = (emissor: NodeJS.EventEmitter) => new Promise<Error>((resolve, reject) => {
  emissor.once('error', resolve);
  emissor.once('connect', () => reject(new Error('conectou')));
});
const causa = (pedido: Promise<unknown>) => pedido.then(
  () => { throw new Error('saiu'); },
  (erro: Error & { cause?: Error }) => erro.cause ?? erro,
);
/** Confere a recusa e esvazia a lista, para o próprio teste não ser cobrado por ela. */
function conferir(erro: Error, alvo: string) {
  expect(erro.message).toMatch(AVISO);
  expect(erro.message).toContain(alvo);
  expect(erro.message).toContain('no teste "');
  expect(erro.message).not.toContain(SIGILO);
  const lista = barreira().recolher();
  expect(lista.join('\n')).toContain(alvo);
  expect(lista.join('\n')).not.toContain(SIGILO);
}

describe('barreira de rede dos testes', () => {
  // Sem a barreira, nada daqui chega a tentar sair.
  beforeAll(() => { expect(barreira(), 'a barreira não está instalada').toBeDefined(); });
  afterEach(() => { barreira()?.recolher(); });

  it('http e https', async () => {
    for (const [modulo, porta] of [[http, 80], [https, 443]] as const) {
      for (const host of [IP, NOME]) {
        const pedido = modulo.request({ host, path: `/${SIGILO}`, method: 'POST', headers: { authorization: SIGILO } });
        const falha = new Promise<Error>((resolve) => pedido.once('error', resolve));
        pedido.end(SIGILO);
        conferir(await falha, `${host}:${porta}`);
      }
    }
  });

  it('fetch e undici', async () => {
    const opcoes = { method: 'POST', headers: { authorization: SIGILO }, body: SIGILO };
    conferir(await causa(fetch(`https://${NOME}/${SIGILO}`, opcoes)), `${NOME}:443`);
    conferir(await causa(undiciRequest(`http://${IP}:8080/${SIGILO}`, opcoes)), `${IP}:8080`);
  });

  it('net e tls, em todas as formas de chamar', async () => {
    conferir(await recusa(net.connect(5432, IP)), `${IP}:5432`);
    conferir(await recusa(net.createConnection({ host: NOME, port: 25 })), `${NOME}:25`);
    conferir(await recusa(new net.Socket().connect(6379, IP)), `${IP}:6379`);
    conferir(await recusa(tls.connect({ host: NOME, port: 993 })), `${NOME}:993`);
    // Busca própria de endereço: vale o destino que ela devolve.
    conferir(await recusa(net.connect({ host: 'nome-proprio.invalid', port: 81, lookup: (_n, _o, cb) => cb(null, [{ address: IP, family: 4 }]) })), `${IP}:81`);
  });

  it('DNS: callback, promessa, importação nomeada, resolve e Resolver', async () => {
    const porCallback = (chamar: (cb: (erro: Error | null) => void) => void) =>
      new Promise<Error>((resolve, reject) => chamar((erro) => (erro ? resolve(erro) : reject(new Error('resolveu')))));
    conferir(await porCallback((cb) => dns.lookup(NOME, cb)), NOME);
    conferir(await porCallback((cb) => dns.resolve4(NOME, cb)), NOME);
    conferir(await porCallback((cb) => new Resolver().resolveTxt(NOME, cb)), NOME);
    conferir(await porCallback((cb) => dns.reverse(IP, cb)), IP);
    conferir(await causa(dns.promises.lookup(NOME)), NOME);
    conferir(await causa(lookupNomeado(NOME)), NOME);
    conferir(await causa(dns.promises.resolveMx(NOME)), NOME);
    conferir(await causa(new dns.promises.Resolver().resolve(NOME)), NOME);
  });

  it('UDP', async () => {
    const socket = createSocket('udp4');
    try {
      conferir(await new Promise<Error>((resolve) => socket.send('x', 53, IP, (erro) => resolve(erro ?? new Error('saiu')))), `${IP}:53`);
    } finally {
      socket.close();
    }
  });

  const filho = `require('node:net').connect(9, '${IP}').on('error', (e) => { process.stdout.write(e.message); }).on('connect', () => process.exit(3));`;

  it('processos filhos: assíncrono, síncrono e com ambiente próprio; a tentativa deles também conta', async () => {
    const { PATH, SystemRoot } = process.env;
    for (const env of [undefined, { PATH, SystemRoot }]) {
      const saida = await new Promise<string>((resolve) => {
        const processo = spawn(process.execPath, ['-e', filho], env ? { env } : {});
        let texto = '';
        processo.stdout.on('data', (parte) => { texto += String(parte); });
        processo.on('close', () => resolve(texto));
      });
      conferir(new Error(saida), `${IP}:9`);
      conferir(new Error(spawnSync(process.execPath, ['-e', filho], env ? { env, encoding: 'utf8' } : { encoding: 'utf8' }).stdout), `${IP}:9`);
      conferir(new Error(execFileSync(process.execPath, ['-e', filho], env ? { env, encoding: 'utf8' } : { encoding: 'utf8' })), `${IP}:9`);
    }
  });

  it('linhas de execução (worker)', async () => {
    const codigo = `const { parentPort } = require('node:worker_threads');
      require('node:net').connect(9, '${IP}').on('error', (e) => parentPort.postMessage(e.message)).on('connect', () => parentPort.postMessage('conectou'));`;
    const worker = new Worker(codigo, { eval: true });
    const mensagem = await new Promise<string>((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    await worker.terminate();
    conferir(new Error(mensagem), `${IP}:9`);
  });

  it('quem engole o erro ainda reprova o teste', async () => {
    await fetch(`https://${NOME}/`).catch(() => undefined);
    expect(() => barreira().cobrar()).toThrow(`${NOME}:443`);
    expect(() => barreira().cobrar()).not.toThrow();
  });

  it('localhost, 127.0.0.1 e ::1 continuam abertos', async () => {
    for (const [escuta, hosts] of [['127.0.0.1', ['127.0.0.1', 'localhost']], ['::1', ['::1']]] as const) {
      const servidor = http.createServer((_pedido, resposta) => resposta.end('ok'));
      await new Promise<void>((resolve) => servidor.listen(0, escuta, resolve));
      const { port } = servidor.address() as net.AddressInfo;
      for (const host of hosts) {
        const alvo = host.includes(':') ? `[${host}]` : host;
        expect(await (await fetch(`http://${alvo}:${port}/`)).text()).toBe('ok');
      }
      await new Promise((resolve) => servidor.close(resolve));
    }
    await expect(dns.promises.lookup('localhost')).resolves.toBeDefined();
    expect(barreira().recolher()).toEqual([]);
  });
});
