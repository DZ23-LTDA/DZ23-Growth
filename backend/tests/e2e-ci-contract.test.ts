import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

/** Contrato do job `e2e`: o que roda no navegador no CI, quando roda e o que pode sair como artefato. */
const root = resolve(__dirname, '..', '..');
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/gu, '\n');
const script = resolve(root, 'scripts/ci/e2e-partes.mjs');

type Part = { nome: string; comando: string; banco: boolean; notas: boolean; minimo: number };

function plan(evento: string, ref: string): Part[] {
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, E2E_EVENTO: evento, E2E_REF: ref }, encoding: 'utf8' });
  return JSON.parse(out.replace(/^partes=/u, '')) as Part[];
}

function lists(name: 'FORA_DO_CI' | 'EM_OUTRO_JOB'): string[] {
  const block = read('scripts/ci/e2e-partes.mjs').split(`export const ${name} = {`)[1]?.split('\n};')[0] ?? '';
  return [...block.matchAll(/'(e2e\/[\w.-]+\.spec\.ts)':/gu)].map((match) => match[1]!);
}

const specs = readdirSync(resolve(root, 'e2e')).filter((file) => file.endsWith('.spec.ts')).map((file) => `e2e/${file}`);
const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

/** Arquivos de teste que um comando roda: os citados ou os do `testMatch` da configuração usada. */
function specsRunBy(command: string): string[] {
  const named = command.match(/e2e\/[\w.-]+\.spec\.ts/gu);
  if (named) return named;
  const npm = /^npm run (e2e[\w:-]*)/u.exec(command);
  if (!npm) return [];
  const full = `${scripts[npm[1]!] ?? ''} ${command}`;
  const config = /-c (playwright[\w.-]*\.config\.ts)/u.exec(full)?.[1];
  expect(config, command).toBeDefined();
  const pattern = /testMatch: \/(.+)\/u,/u.exec(read(config!))?.[1];
  expect(pattern, config).toBeDefined();
  return specs.filter((spec) => new RegExp(pattern!, 'u').test(spec));
}

const everything = plan('push', 'refs/heads/main');
const essential = plan('pull_request', 'refs/pull/1/merge');

function job(id: string): string {
  const body = read('.github/workflows/ci.yml').split(`\n  ${id}:\n`)[1]?.split(/\n {2}[a-z][a-z0-9-]*:\n/u)[0];
  expect(body, id).toBeDefined();
  return body!;
}

/** O fim do job, linha por linha: o que roda, o que é conferido e o que pode sair da máquina (repositório público). */
const FIM_DO_JOB = `      - name: Run browser journeys
        run: node scripts/ci/e2e-rodar.mjs
        env:
          E2E_COMANDO: \${{ matrix.comando }}
          E2E_MINIMO: \${{ matrix.minimo }}
          DATABASE_MIGRATION_URL: postgresql://dz23_migrator:test_dz23_migrator_password@localhost:5432/dz23_ci_e2e
          DATABASE_URL: postgresql://dz23_app:test_dz23_app_password@localhost:5432/dz23_ci_e2e
          DATABASE_SCHEDULER_URL: postgresql://dz23_scheduler:test_dz23_scheduler_password@localhost:5432/dz23_ci_e2e
      # O repositório é público: sobem só o resumo de campos fixos e a foto de tela sem assunto de segredo. Mensagem de erro,
      # traço, relatório, vídeo e registro de rede ficam nesta máquina descartável.
      - name: Check what is about to leave the machine
        id: artefato
        if: failure()
        run: node scripts/ci/e2e-artefato.mjs ci-falhas
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4
        if: failure() && steps.artefato.outcome == 'success'
        with:
          name: e2e-\${{ strategy.job-index }}
          path: |
            ci-falhas/*.png
            ci-falhas/*.txt
          if-no-files-found: ignore
          retention-days: 7
`;

/** Testes de cada parte hoje. Baixar um número é decisão que aparece aqui. */
const MINIMOS: Record<string, number[]> = {
  'venda e vendedor (fase 2)': [8],
  'venda e cadastro (API simulada)': [45],
  'acesso (sessão)': [28],
  'acesso (chave)': [16],
  'financeiro (fase 3)': [14],
  'nota (fase 4)': [8, 9, 5],
  'caixa, venda e estoque (fase 5)': [7, 4, 5],
  'relatórios (fase 6)': [19, 18, 17, 18, 18],
  'acessibilidade': [154, 154, 154],
  'celular 390 px': [366, 366, 366, 365, 365],
  'menus e links': [38, 38, 38, 38],
  'páginas do site': [0],
};
const ESSENCIAIS = ['venda e vendedor (fase 2)', 'venda e cadastro (API simulada)', 'acesso (sessão)', 'acesso (chave)', 'financeiro (fase 3)', 'nota (fase 4)', 'caixa, venda e estoque (fase 5)'];

function minimosPorParte(parts: Part[]): Record<string, number[]> {
  const grupos: Record<string, number[]> = {};
  for (const part of parts) (grupos[part.nome.replace(/ \d+\/\d+$/u, '')] ??= []).push(part.minimo);
  return grupos;
}

describe('partes do job e2e', () => {
  it('em todo envio vão exatamente as partes essenciais; no principal, todas, cada uma com o seu mínimo', () => {
    expect(Object.keys(minimosPorParte(essential))).toEqual(ESSENCIAIS);
    expect(minimosPorParte(everything)).toEqual(MINIMOS);
    for (const part of everything) {
      expect(part.comando, part.nome).not.toMatch(/--grep|--pass-with-no-tests|--list|--only-changed|--max-failures|--last-failed|\|\||;/u);
      if (/playwright|npm run e2e/u.test(part.comando)) expect(part.minimo, part.nome).toBeGreaterThan(0);
    }
  });

  it('a parte reprova quando o comando reprova ou quando passam menos testes que o mínimo', () => {
    const rodar = (texto: string, minimo: string, saida = 0) => spawnSync(process.execPath, [resolve(root, 'scripts/ci/e2e-rodar.mjs')], {
      env: { ...process.env, E2E_COMANDO: `node -e "console.log(Buffer.from('${Buffer.from(texto).toString('base64')}','base64').toString());process.exit(${saida})"`, E2E_MINIMO: minimo },
      encoding: 'utf8',
    }).status;
    expect(rodar('  6 passed (1m)\n  2 skipped', '8')).toBe(0);
    expect(rodar('  8 passed (1m)', '8', 1)).toBe(1);
    expect(rodar('  7 passed (1m)', '8')).toBe(1);
    expect(rodar('', '1')).toBe(1);
    expect(rodar('  8 skipped', '8')).toBe(1);
    expect(rodar('', '0')).toBe(0);
    expect(rodar('', '')).toBe(2);
  });

  it('em toda execução rodam venda, caixa, nota, financeiro e acesso', () => {
    const run = new Set(essential.flatMap((part) => specsRunBy(part.comando)));
    const required = specs.filter((spec) => /\/(f2-(orcamento-venda-receber|acesso-vendedor)|f3-|f4-|f5-|sessao-|chave-de-acesso)/u.test(spec));
    expect(required.filter((spec) => !run.has(spec))).toEqual([]);
  });

  it('no ramo principal e no disparo manual rodam também as demais', () => {
    expect(plan('workflow_dispatch', 'refs/heads/ci/qualquer')).toEqual(everything);
    expect(everything.length).toBeGreaterThan(essential.length);
    expect(plan('push', 'refs/heads/release/1')).toEqual(essential);
    for (const command of ['e2e:f6', 'e2e:a11y', 'e2e:responsive', 'e2e:menu-links', 'verify:routing', 'verify:browser', 'verify:responsivo']) {
      expect(everything.some((part) => part.comando.includes(`npm run ${command}`)), command).toBe(true);
    }
    expect(everything.filter((part) => part.comando.includes('e2e:a11y')).every((part) => part.comando.includes('--project=chromium'))).toBe(true);
  });

  it('todo arquivo de e2e roda numa parte, em outro job, ou está fora com o motivo', () => {
    const run = new Set(everything.flatMap((part) => specsRunBy(part.comando)));
    const elsewhere = new Set([...lists('FORA_DO_CI'), ...lists('EM_OUTRO_JOB')]);
    expect(specs.filter((spec) => !run.has(spec) && !elsewhere.has(spec))).toEqual([]);
    expect([...elsewhere].filter((spec) => !specs.includes(spec) || run.has(spec))).toEqual([]);
    expect(everything.flatMap((part) => specsRunBy(part.comando)).filter((spec) => !specs.includes(spec))).toEqual([]);
  });

  it('as fatias de um mesmo comando são completas e têm nomes únicos', () => {
    const slices = new Map<string, string[]>();
    for (const part of everything) {
      const match = /^(.*) --shard=(\d+\/\d+)$/u.exec(part.comando);
      if (match) slices.set(match[1]!, [...(slices.get(match[1]!) ?? []), match[2]!]);
    }
    for (const [command, shards] of slices) {
      expect(shards, command).toEqual(shards.map((_, index) => `${index + 1}/${shards.length}`));
    }
    expect(new Set(everything.map((part) => part.nome)).size).toBe(everything.length);
  });
});

describe('job e2e no workflow', () => {
  it('usa a matriz do script, ações presas por SHA, sem segredo e sem tolerar falha', () => {
    expect(job('e2e-plano')).toContain('node scripts/ci/e2e-partes.mjs >> "$GITHUB_OUTPUT"');
    const body = job('e2e');
    expect(body).toContain('include: ${{ fromJSON(needs.e2e-plano.outputs.partes) }}');
    for (const action of `${job('e2e-plano')}\n${body}`.match(/uses: .*/gu) ?? []) expect(action).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d+/u);
    expect(body).not.toMatch(/secrets\.|vars\.|continue-on-error|permissions:|--grep/u);
    expect(job('public-smoke')).toMatch(/needs: \[[^\]]*\be2e\b/u);
  });

  it('roda em todo envio: sem condição no job, sem filtro no gatilho', () => {
    const workflow = read('.github/workflows/ci.yml');
    expect(workflow.split('\njobs:\n')[0]).toContain('on:\n  push:\n    branches: [main, "release/**"]\n  pull_request:\n    branches: [main]\n');
    expect(workflow.split('\njobs:\n')[0]).not.toMatch(/paths|branches-ignore|tags/u);
    for (const id of ['e2e-plano', 'e2e']) expect(job(id), id).not.toMatch(/^ {4}(if|defaults):/mu);
    expect(job('e2e-plano')).not.toMatch(/^ {4}needs:/mu);
    expect(job('e2e')).toMatch(/^ {4}needs: e2e-plano$/mu);
    expect((job('e2e').match(/^ {8}if: .*$/gmu) ?? []).map((line) => line.trim())).toEqual([
      'if: matrix.banco', 'if: matrix.banco', 'if: matrix.banco', 'if: matrix.notas', 'if: matrix.notas',
      'if: failure()', "if: failure() && steps.artefato.outcome == 'success'",
    ]);
  });

  it('roda pelo passo que exige o mínimo de testes, confere a pasta e envia só foto e resumo', () => {
    const body = job('e2e');
    expect(body.slice(body.indexOf('      - name: Run browser journeys')).trimEnd()).toBe(FIM_DO_JOB.trimEnd());
    expect(body.match(/upload-artifact@/gu)).toHaveLength(1);
  });

  it('os dois jobs estão no inventário de checks', () => {
    const checks = read('docs/quality/required-checks.yml');
    expect(checks).toContain('- job_id: e2e-plano');
    expect(checks).toContain('- job_id: e2e\n');
  });
});

type Pacote = {
  fontes: () => Map<string, string>;
  conferir: (pacote: Buffer, sha: string, lista: Map<string, string>) => Map<string, Buffer>;
  empacotar: (entradas: Map<string, Buffer>) => Buffer;
};
const originais = (): Promise<Pacote> => import(pathToFileURL(resolve(root, 'scripts/ci/originais-fiscais.mjs')).href) as Promise<Pacote>;
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

describe('atos oficiais usados pela carga das regras fiscais no CI', () => {
  const pacote = readFileSync(resolve(root, '.github/ci/originais-fiscais.tgz'));

  it('o pacote versionado é igual à lista de fontes das regras', async () => {
    const { fontes, conferir } = await originais();
    const lista = fontes();
    expect(lista.size).toBeGreaterThan(5);
    expect([...conferir(pacote, read('.github/ci/originais-fiscais.tgz.sha256').split(' ')[0]!, lista).keys()].sort()).toEqual([...lista.keys()].sort());
  });

  it('o CI só extrai pelo script que confere antes de gravar', () => {
    expect(job('e2e')).toContain('run: node scripts/ci/originais-fiscais.mjs extrair ../referencia/tabelas-fiscais/originais');
    expect(job('e2e')).not.toMatch(/\btar -x/u);
  });

  it('recusa pacote trocado, documento diferente, a mais ou a menos', async () => {
    const { conferir, empacotar } = await originais();
    const lista = new Map([['pasta/ato.htm', sha256('ato')]]);
    const montar = (entradas: Array<[string, string]>) => empacotar(new Map(entradas.map(([nome, texto]) => [nome, Buffer.from(texto)])));
    const certo = montar([['pasta/ato.htm', 'ato']]);
    expect(conferir(certo, sha256(certo), lista).get('pasta/ato.htm')?.toString()).toBe('ato');
    expect(() => conferir(certo, sha256('outro'), lista)).toThrow(/SHA-256 do pacote/u);
    for (const errado of [montar([['pasta/ato.htm', 'mudado']]), montar([['pasta/ato.htm', 'ato'], ['extra.htm', 'x']]), montar([])]) {
      expect(() => conferir(errado, sha256(errado), lista)).toThrow(/diferente da lista de fontes/u);
    }
  });

  it('recusa caminho que sai da pasta', async () => {
    const { conferir, empacotar } = await originais();
    for (const nome of ['../fora.htm', '/etc/fora', 'a/../../fora', 'C:/fora', 'a\\fora']) {
      const ruim = empacotar(new Map([[nome, Buffer.from('x')]]));
      expect(() => conferir(ruim, sha256(ruim), new Map([[nome, sha256('x')]]))).toThrow(/fora da pasta/u);
    }
  });
});

type Elemento = { tagName: string; value?: string; textContent?: string; shadowRoot?: unknown; getAttribute: (nome: string) => string | null };
type ErroDoTeste = { message?: string; stack?: string };
type InfoDoTeste = { project: { name: string }; titlePath: string[]; file: string; line: number; errors: ErroDoTeste[] };
type Regras = {
  PASTA: string;
  registrarSegredos: (dados: unknown, segredos: Set<string>) => unknown;
  achados: (texto: string, segredos?: Iterable<string>) => string[];
  conferirPasta: (pasta: string, segredos?: Iterable<string>) => string[];
  telaComSegredo: (segredos: string[]) => boolean;
  rodarJornada: (contexto: Record<string, unknown>, use: () => Promise<void>) => Promise<void>;
  descartarTracos: (paths: string[], opcoes: { reprovou: boolean; ci: boolean; segredos?: Iterable<string> }) => void;
  conferirOuApagar: <T>(path: string, conferir: () => T) => T;
};
const regras = (): Promise<Regras> => import(pathToFileURL(resolve(root, 'scripts/ci/artefato-regras.mjs')).href) as Promise<Regras>;

/** Um .zip mínimo, sem compressão, com o formato que o leitor de traço percorre. */
function zipCom(conteudo: string): Buffer {
  const nome = Buffer.from('trace.txt');
  const dados = Buffer.from(conteudo);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(dados.length, 18);
  local.writeUInt16LE(nome.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(dados.length, 20);
  central.writeUInt16LE(nome.length, 28);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0);
  fim.writeUInt16LE(1, 10);
  fim.writeUInt32LE(30 + nome.length + dados.length, 16);
  return Buffer.concat([local, nome, dados, central, nome, fim]);
}

describe('o que pode sair de uma jornada', () => {
  const pasta = () => mkdtempSync(join(tmpdir(), 'dz23-e2e-contrato-'));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const usadas: string[] = [];
  const nova = () => { const dir = pasta(); usadas.push(dir); return dir; };
  afterAll(() => { for (const dir of usadas) rmSync(dir, { recursive: true, force: true }); });

  it('todo campo de senha, chave, token e código é guardado como segredo', async () => {
    const { registrarSegredos } = await regras();
    const segredos = new Set<string>();
    const campos = ['password', 'senha', 'clientSecret', 'focusToken', 'cscCode', 'openNotasKey', 'cookie'];
    registrarSegredos({ users: { dono: Object.fromEntries(campos.map((campo) => [campo, `valor-${campo}`])) }, passwords: { a: 'valor-lista' }, nome: 'Empresa' }, segredos);
    expect([...segredos].sort()).toEqual([...campos.map((campo) => `valor-${campo}`), 'valor-lista'].sort());
  });

  it('a conferência apaga e acusa o que não é foto PNG ou resumo limpo', async () => {
    const { conferirPasta } = await regras();
    const dir = nova();
    writeFileSync(join(dir, 'ok-1.png'), png);
    writeFileSync(join(dir, 'ok.txt'), 'arquivo: e2e/smoke.spec.ts\nlinha: 3\nteste: venda\npasso: expect.toBeVisible\ntipo: conferência\nlocal: sem linha\nfotos: 1\n');
    expect(conferirPasta(dir)).toEqual([]);
    const proibidos = { 'falha.zip': zipCom('x'), 'index.html': '<h1>relatório</h1>', 'video.webm': 'x', 'estado.json': '{}', 'falso.png': 'texto', 'vazou.txt': 'teste: Bearer abcdefgh123456', 'registrado.txt': 'teste: VALOR-REGISTRADO', 'mensagem.txt': 'teste: venda\nmensagem: texto livre', 'valor-registrado-1.png': png };
    for (const [nome, dados] of Object.entries(proibidos)) writeFileSync(join(dir, nome), dados);
    mkdirSync(join(dir, 'pasta.png'));
    expect(conferirPasta(dir, ['VALOR-REGISTRADO']).map((linha) => linha.split(':')[0]).sort()).toEqual([...Object.keys(proibidos), 'pasta.png'].sort());
    expect(readdirSync(dir).sort()).toEqual(['ok-1.png', 'ok.txt']);
  });

  it('o passo antes do envio reprova quando apaga alguma coisa', () => {
    const dir = nova();
    const passo = () => spawnSync(process.execPath, [resolve(root, 'scripts/ci/e2e-artefato.mjs'), dir]).status;
    writeFileSync(join(dir, 'ok.txt'), 'teste: venda');
    expect(passo()).toBe(0);
    writeFileSync(join(dir, 'traco.zip'), zipCom('x'));
    expect(passo()).toBe(1);
    expect(readdirSync(dir)).toEqual(['ok.txt']);
  });

  it('o traço só fica na rodada local, de teste reprovado e sem segredo dentro', async () => {
    const { descartarTracos } = await regras();
    const dir = nova();
    const fica = (conteudo: string, opcoes: { reprovou: boolean; ci: boolean }) => {
      const path = join(dir, 'traco.zip');
      writeFileSync(path, zipCom(conteudo));
      descartarTracos([path], { ...opcoes, segredos: ['VALOR-REGISTRADO'] });
      return existsSync(path);
    };
    expect(fica('limpo', { reprovou: true, ci: false })).toBe(true);
    expect(fica('com VALOR-REGISTRADO', { reprovou: true, ci: false })).toBe(false);
    expect(fica('limpo', { reprovou: false, ci: false })).toBe(false);
    expect(fica('limpo', { reprovou: true, ci: true })).toBe(false);
  });

  it('o traço que reprova na conferência é apagado antes de o erro subir', async () => {
    const { conferirOuApagar } = await regras();
    const path = join(nova(), 'traco.zip');
    writeFileSync(path, 'x');
    expect(conferirOuApagar(path, () => 7)).toBe(7);
    expect(existsSync(path)).toBe(true);
    expect(() => conferirOuApagar(path, () => { throw new Error('achou'); })).toThrow('achou');
    expect(existsSync(path)).toBe(false);
    for (const helper of ['f2-aceite', 'f4-aceite', 'f5-aceite']) {
      expect(read(`e2e/helpers/${helper}.ts`).split('export async function stopTrace')[1]?.split('\n}\n')[0], helper).toContain('conferirOuApagar(path,');
    }
  });
});

/**
 * Segredos sintéticos nas formas que um filtro de texto deixava passar. Montados em partes: a varredura de segredos do
 * repositório não aceita a forma inteira escrita.
 */
const chaveNaHora = ['kx9', 'Qm2', 'Zr7'].join('');
const provisoria = ['Tmp', '#48', 'aZq'].join('');
const VAZAMENTOS = [
  ['GET https://api.exemplo.test/x?access', '_token=abc123def'].join(''),
  ['https://api.exemplo.test/convite/', 'abc123def/aceitar'].join(''),
  ['postgresql://dono:', 'senhaDoBanco@localhost:5432/x'].join(''),
  ['{"accessToken"', ':"abc123def","refreshToken":"ghi456"}'].join(''),
  ['client', '_secret=abc123def x-api-key: abc123def Authorization: Basic ZG9ubzphYmM= Cookie: a=1; sid=abc123def'].join(''),
  `Received: "abc123def"\nfill("abc123def")\na senha é abc123def\nchave gerada ${chaveNaHora} senha provisória ${provisoria}`,
];

describe('o que a jornada guarda na falha', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const usadas: string[] = [];
  afterAll(() => { for (const dir of usadas) rmSync(dir, { recursive: true, force: true }); });

  const elemento = (tagName: string, atributos: Record<string, string> = {}, mais: Partial<Elemento> = {}): Elemento => ({
    tagName, getAttribute: (nome) => atributos[nome] ?? null, ...mais,
  });
  const documento = (innerText: string, elementos: Elemento[] = []) => ({
    body: { innerText },
    querySelector: (seletor: string) => elementos.find((item) => seletor.split(', ').includes(item.tagName.toLowerCase())) ?? null,
    querySelectorAll: () => elementos,
  });
  async function comTela<T>(tela: unknown, acao: () => T): Promise<T> {
    const global = globalThis as { document?: unknown };
    const antes = global.document;
    global.document = tela;
    try {
      return acao();
    } finally {
      global.document = antes;
    }
  }

  it('não há foto de tela com campo, assunto ou valor de segredo', async () => {
    const { telaComSegredo } = await regras();
    const ver = (tela: unknown) => comTela(tela, () => telaComSegredo(['VALOR-REGISTRADO']));
    expect(await ver(documento('Vendas de hoje', [elemento('INPUT', { name: 'cliente' }, { value: 'Maria' })]))).toBe(false);
    for (const texto of ['Sua chave: abc', `Senha provisória: ${provisoria}`, 'Códigos de recuperação', 'Token de acesso', 'Informe o código', 'Leia o QR code', 'valor VALOR-REGISTRADO']) {
      expect(await ver(documento(texto)), texto).toBe(true);
    }
    for (const campo of [
      elemento('INPUT', { type: 'password' }),
      elemento('INPUT', { autocomplete: 'one-time-code' }, { value: '' }),
      elemento('INPUT', { 'aria-label': 'Senha atual' }, { value: 'x' }),
      elemento('INPUT', { name: 'apiToken' }, { value: 'x' }),
      elemento('TEXTAREA', {}, { value: 'VALOR-REGISTRADO' }),
      elemento('IFRAME'),
      elemento('DIV', {}, { shadowRoot: { querySelectorAll: () => [elemento('SPAN', {}, { textContent: 'sua chave' })] } }),
    ]) expect(await ver(documento('Entrar', [campo])), campo.tagName).toBe(true);
  });

  /** Uma jornada de mentira: um contexto aberto pelo roteiro e fechado por ele, outro que o executor mantém aberto. */
  async function jornada({ ci, erros, telas }: { ci: boolean; erros: ErroDoTeste[]; telas: string[] }) {
    const { rodarJornada } = await regras();
    const raiz = mkdtempSync(join(tmpdir(), 'dz23-e2e-contrato-'));
    usadas.push(raiz);
    mkdirSync(join(raiz, 'e2e'));
    writeFileSync(join(raiz, 'e2e/venda.spec.ts'), '');
    const fotografadas: string[] = [];
    const contexto = (inicial: string) => {
      let texto = inicial;
      return {
      pages: () => [{
        evaluate: (funcao: (segredos: string[]) => boolean, segredos: string[]) => comTela(documento(texto.split('|')[0]!), () => funcao(segredos)),
        // `antes|depois`: a tela muda enquanto a foto é tirada.
        screenshot: async () => { fotografadas.push(texto); texto = texto.split('|').at(-1)!; return png; },
      }],
      close: async () => {},
      };
    };
    const abertos = [contexto(telas[0]!)];
    const browser = { newContext: async () => contexto(telas[1]!), contexts: () => abertos };
    const testInfo: InfoDoTeste = { project: { name: 'chromium' }, titlePath: ['venda.spec.ts', 'vende à vista'], file: join(raiz, 'e2e/venda.spec.ts'), line: 7, errors: [] };
    const segredos = new Set(['VALOR-REGISTRADO']);
    await rodarJornada({ browser, testInfo, ci, segredos, gravados: [], gravarAbertos: async () => {}, raiz }, async () => {
      const proprio = await browser.newContext();
      await proprio.close();
      testInfo.errors.push(...erros);
    });
    const pasta = join(raiz, 'ci-falhas');
    const nomes = existsSync(pasta) ? readdirSync(pasta).sort() : [];
    const resumo = nomes.filter((nome) => nome.endsWith('.txt')).map((nome) => readFileSync(join(pasta, nome), 'utf8')).join('');
    return { raiz, pasta, nomes, resumo, fotografadas };
  }

  it('o resumo leva só os campos montados aqui, nada da mensagem, do endereço ou do corpo', async () => {
    const { conferirPasta } = await regras();
    const erros = VAZAMENTOS.map((vazamento) => ({
      message: `Error: ${vazamento}\n\nexpect(locator).toHaveValue(expected) failed\n${vazamento}`,
      stack: `Error: ${vazamento}\n    at fazer (C:\\x\\e2e\\venda.spec.ts:21:5)\n    at ${vazamento}/e2e/inexistente.ts:1:1`,
    }));
    const { pasta, resumo } = await jornada({ ci: true, erros, telas: ['Vendas', 'Estoque'] });
    const bloco = 'passo: expect.toHaveValue\ntipo: conferência\nlocal: e2e/venda.spec.ts:21:5\n';
    expect(resumo).toBe(`arquivo: e2e/venda.spec.ts\nlinha: 7\nteste: chromium › vende à vista\n${bloco.repeat(VAZAMENTOS.length)}fotos: 2\n`);
    expect(conferirPasta(pasta, ['VALOR-REGISTRADO'])).toEqual([]);
  });

  it('diz o passo e o tipo por uma lista fixa; o que não está nela fica sem nome', async () => {
    const { resumo } = await jornada({ ci: true, telas: ['Vendas', 'Estoque'], erros: [
      { message: 'TimeoutError: locator.click: Timeout 30000ms exceeded.' },
      { message: 'Error: expect(received).toBeSenhaSecreta(expected)', stack: `Error\n    at (/x/e2e/${chaveNaHora}.ts:1:1)` },
    ] });
    expect(resumo).toContain('passo: locator.click\ntipo: tempo esgotado\nlocal: sem linha\npasso: sem nome\ntipo: erro\nlocal: sem linha\n');
    expect(resumo).not.toMatch(/SenhaSecreta|kx9Qm2Zr7/u);
  });

  it('fotografa só a tela sem segredo; fora do CI ou sem falha, não grava nada', async () => {
    const erros = [{ message: 'Error: x' }];
    const mista = await jornada({ ci: true, erros, telas: ['Vendas', `Senha provisória: ${provisoria}`] });
    expect(mista.fotografadas).toEqual(['Vendas']);
    expect(mista.nomes.filter((nome) => nome.endsWith('.png'))).toHaveLength(1);
    const secreta = await jornada({ ci: true, erros, telas: [`Sua chave: ${chaveNaHora}`, 'Códigos de recuperação'] });
    expect(secreta.nomes).toEqual([expect.stringMatching(/\.txt$/u)]);
    expect(secreta.resumo).toContain('fotos: 0\n');
    const mudou = await jornada({ ci: true, erros, telas: ['Vendas|Sua chave', 'Códigos de recuperação'] });
    expect(mudou.nomes).toEqual([expect.stringMatching(/\.txt$/u)]);
    for (const opcoes of [{ ci: false, erros }, { ci: true, erros: [] }]) {
      expect((await jornada({ ...opcoes, telas: ['Vendas', 'Estoque'] })).nomes).toEqual([]);
    }
  });

  it('o `test` das jornadas só liga o executor a essas regras', () => {
    expect(read('e2e/helpers/jornada.ts').replace(/\r\n/gu, '\n')).toContain(`jornada: [async ({ browser }, use, testInfo) => {
    await rodarJornada({ browser, testInfo, ci: Boolean(process.env.CI), segredos, gravarAbertos, gravados }, use);
  }, { auto: true }],`);
  });
});

describe('o `test` das jornadas', () => {
  it('todo arquivo que o job e2e roda usa o `test` que guarda foto e resumo', () => {
    const rodados = [...new Set(everything.flatMap((part) => specsRunBy(part.comando)))];
    expect(rodados.filter((spec) => {
      const source = read(spec);
      return !/import \{ test \} from ["']\.\/helpers\/jornada["'];/u.test(source) || /import \{[^}]*\btest\b[^}]*\} from ["']@playwright\/test["']/u.test(source);
    })).toEqual([]);
  });

  it('todo começo de traço é registrado', () => {
    const files = ['helpers', '.'].flatMap((dir) => readdirSync(resolve(root, 'e2e', dir))
      .filter((name) => (dir === 'helpers' ? name.endsWith('.ts') : /^f[2-6]-.*\.spec\.ts$/u.test(name))).map((name) => `${dir}/${name}`));
    for (const name of files) {
      const source = read(`e2e/${name}`);
      const starts = source.split('tracing.start(').length - 1;
      if (starts > 0) expect(source.split('tracoAberto(context)').length - 1, name).toBe(starts);
    }
  });
});
