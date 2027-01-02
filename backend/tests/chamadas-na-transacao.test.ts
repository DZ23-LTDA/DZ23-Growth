import { writeFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { abrirPrograma, chamadasNaTransacao } from './helpers/chamadas-na-transacao.js';

const RAIZ = path.resolve(import.meta.dirname, '..');

/** Quem pode, e por quê. Exceção que não aparece mais também reprova: a lista só encolhe. */
const EXCECOES: ReadonlyArray<{ origem: string; motivo: string }> = [
  {
    origem: 'scripts/sofia-whatsapp-diagnostics.ts > runSofiaWhatsAppDiagnostics',
    motivo: 'A leitura termina com COMMIT antes de perguntar aos provedores; as duas coisas estão na mesma função, e o vigia não lê a ordem dos comandos.',
  },
  {
    origem: 'api/src/recurring-contracts/billing.job.ts > RecurringBillingJob.generate',
    motivo: 'Natureza jurídica do CNPJ na base pública, no contrato recorrente: prazo de 3 s, resposta guardada e uma tentativa a cada 10 minutos por CNPJ. Sai daqui quando a consulta passar para antes da transação.',
  },
];

/** Chamadas que o vigia não liga a uma função: veja o cabeçalho de `helpers/chamadas-na-transacao.ts`. */
const SEM_DONO_MAX = 756;

describe('vigia: nenhum terceiro é chamado com transação aberta', () => {
  it('no produto inteiro, só as exceções justificadas', { timeout: 900_000 }, () => {
    const { achados, transacoes, quemFalaComARede, semDono } = chamadasNaTransacao(abrirPrograma(RAIZ), RAIZ);
    // O vigia enxerga o produto: sem isto, uma mudança de biblioteca o deixaria cego e verde.
    expect(transacoes).toBeGreaterThan(1_000);
    expect(quemFalaComARede.length).toBeGreaterThan(40);
    // O que o vigia não conseguiu ligar a uma função: não é aprovação, é o tamanho do que ele não vê. Só pode cair. A lista sai com CHAMADAS_SEM_DONO=arquivo.
    if (process.env.CHAMADAS_SEM_DONO) writeFileSync(process.env.CHAMADAS_SEM_DONO, `${semDono.join('\n')}\n`);
    expect(semDono.length).toBeLessThanOrEqual(SEM_DONO_MAX);
    const livres = new Set(EXCECOES.map((excecao) => excecao.origem));
    expect(achados.filter((achado) => !livres.has(achado.origem)).map((achado) => achado.caminho.join('\n  > '))).toEqual([]);
    expect([...livres].filter((origem) => !achados.some((achado) => achado.origem === origem))).toEqual([]);
  });

  const ABERTURA = `
import { drizzle } from 'drizzle-orm/node-postgres';
import { spawn } from 'node:child_process';
import type { Client, Pool } from 'pg';
declare const pool: Pool;
declare const client: Client;
const db = drizzle(pool);
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export async function noEscopo<T>(work: (tx: Tx) => Promise<T>): Promise<T> { return db.transaction(async (tx) => work(tx)); }
export async function decideEAge<C, T>(decide: (tx: Tx) => Promise<C>, act: (decision: C) => Promise<T>): Promise<T> { const c = await db.transaction((tx) => decide(tx)); return act(c); }
interface Porta { enviar(texto: string): Promise<void> }
class Canal implements Porta { async enviar(texto: string): Promise<void> { await fetch('https://terceiro.test', { body: texto }); } }
class Servico { constructor(private readonly portas: { canal: Porta; enviar?: (texto: string) => Promise<void> }) {}
  async porPorta() { return noEscopo(async () => { await this.portas.canal.enviar('x'); }); }
  async opcional() { return noEscopo(async () => { await this.portas.enviar?.('x'); }); } }
export const servico = new Servico({ canal: new Canal(), enviar: async (texto) => { await new Canal().enviar(texto); } });
async function falar(): Promise<number> { return (await fetch('https://terceiro.test')).status; }
const ACOES: Record<string, () => Promise<number>> = { falar };
const MAPA = new Map<string, () => Promise<number>>([['falar', falar]]);
const ABRIR = 'BEGIN';
const fabrica = () => falar;
async function porMeio(tx: Tx): Promise<void> { await tx.execute('SELECT 1'); await falar(); }
`;
  /** Cada forma de chamar um terceiro com a transação aberta, e as que só parecem. */
  const DENTRO: Record<string, string> = {
    direto: 'db.transaction(async () => { await fetch("https://terceiro.test"); })',
    embrulhado: 'noEscopo(async () => { await falar(); })',
    porOutraFuncao: 'noEscopo((tx) => porMeio(tx))',
    peloNome: 'noEscopo(porMeio)',
    emParalelo: 'noEscopo(async () => { await Promise.all([1, 2].map(async () => falar())); })',
    comReserva: 'noEscopo(async () => { const acao = Math.random() > 1 ? falar : async () => 1; await acao(); })',
    naDecisao: 'decideEAge(async () => falar(), async (c) => c)',
    desestruturado: 'noEscopo(async () => { const { enviar } = new Canal(); await enviar("x"); })',
    porCall: 'noEscopo(async () => { await falar.call(null); })',
    porApply: 'noEscopo(async () => { await falar.apply(null, []); })',
    porColchete: 'noEscopo(async () => { await new Canal()["enviar"]("x"); })',
    porDicionario: 'noEscopo(async () => { await ACOES[String(Math.random())]!(); })',
    porDicionarioComNome: 'noEscopo(async () => { await ACOES["falar"]!(); })',
    naLista: 'noEscopo(async () => { for (const acao of [falar]) await acao(); })',
    naListaPercorrida: 'noEscopo(async () => { await Promise.all(Object.values(ACOES).map((acao) => acao())); })',
    doMapa: 'noEscopo(async () => { await MAPA.get("falar")!(); })',
    devolvida: 'noEscopo(async () => { await fabrica()(); })',
    outroProcesso: 'noEscopo(async () => { spawn("x"); })',
    beginConstante: '(async function () { await client.query(ABRIR); await falar(); await client.query("COMMIT"); })()',
    beginEmObjeto: '(async function () { await client.query({ text: "BEGIN" }); await falar(); await client.query("COMMIT"); })()',
    beginEmModelo: '(async function () { await client.query(`BEGIN ISOLATION LEVEL ${"SERIALIZABLE"}`); await falar(); await client.query("COMMIT"); })()',
    naMao: '(async function () { await client.query("BEGIN"); await falar(); await client.query("COMMIT"); })()',
  };
  const FORA: Record<string, string> = {
    depois: '(async () => { await noEscopo(async (tx) => { await tx.execute("SELECT 1"); }); await falar(); })()',
    naAcao: 'decideEAge(async (tx) => { await tx.execute("SELECT 1"); return 1; }, async () => falar())',
    mapaDepois: '(async () => { await noEscopo(async (tx) => { await tx.execute("SELECT 1"); }); await MAPA.get("falar")!(); })()',
    soGuarda: 'noEscopo(async () => ({ depois: async () => { await falar(); } }))',
  };

  it('reconhece cada forma de chamar, e não acusa a que já está fora', { timeout: 300_000 }, () => {
    const arquivo = path.join(RAIZ, 'api/src/sintetico-vigia.ts').replaceAll('\\', '/');
    const fonte = ABERTURA + Object.entries({ ...DENTRO, ...FORA }).map(([nome, corpo]) => `export async function ${nome}(): Promise<unknown> { return ${corpo}; }`).join('\n');
    const lido = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(RAIZ, 'tsconfig.json'), ts.sys.readFile).config, { ...ts.sys, readDirectory: () => [] }, RAIZ);
    const host = ts.createCompilerHost(lido.options);
    const [lerFonte, existe, ler] = [host.getSourceFile.bind(host), host.fileExists.bind(host), host.readFile.bind(host)];
    host.fileExists = (nome) => nome === arquivo || existe(nome);
    host.readFile = (nome) => (nome === arquivo ? fonte : ler(nome));
    host.getSourceFile = (nome, versao, ...resto) => (nome === arquivo ? ts.createSourceFile(nome, fonte, versao, true) : lerFonte(nome, versao, ...resto));
    const program = ts.createProgram([arquivo], { ...lido.options, noEmit: true, declaration: false, sourceMap: false }, host);
    expect(program.getSemanticDiagnostics(program.getSourceFile(arquivo)).map((erro) => ts.flattenDiagnosticMessageText(erro.messageText, ' '))).toEqual([]);

    const origens = [...new Set(chamadasNaTransacao(program, RAIZ).achados.map((achado) => achado.origem.split(' > ')[1]!.split('.').pop()!))].sort();
    expect(origens).toEqual([...Object.keys(DENTRO), 'porPorta', 'opcional'].sort());
  });
});
