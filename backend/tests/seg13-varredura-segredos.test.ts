import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { inspectLine, scanForSecrets, scanHistory } from '../scripts/check-secrets.js';

/*
 * SEG-13: a varredura do CI tem de pegar um segredo falso onde quer que ele seja versionado.
 * Os segredos abaixo são inventados e montados em tempo de execução: nunca ficam inteiros no arquivo.
 */
const body = (size: number) => 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6'.repeat(4).slice(0, size);
const fakes: Record<string, string> = {
  openai: ['sk', 'proj', body(40)].join('-'),
  anthropic: ['sk', 'ant', 'api03', body(60)].join('-'),
  deepseek: ['sk', body(32).toLowerCase()].join('-'),
  stripe: ['sk', 'live', body(28)].join('_'),
  stripeWebhook: ['whsec', body(32)].join('_'),
  aws: `AKIA${body(40).toUpperCase().slice(0, 16)}`,
  googleApi: `AIza${body(35)}`,
  googleOauth: ['GOCSPX', body(28)].join('-'),
  github: ['ghp', body(36)].join('_'),
  resend: ['re', body(8), body(24)].join('_'),
  grafana: ['glsa', body(32), 'a1b2c3d4'].join('_'),
  meta: `EAA${body(120)}`,
  asaas: `$aact_prod_${body(60)}`,
  gitlab: ['glpat', body(20)].join('-'),
  npm: ['npm', body(36)].join('_'),
  sendgrid: ['SG', body(22), body(43)].join('.'),
  mercadoPago: ['APP_USR', '1234567890123456', '010203', body(32).toLowerCase(), '123456789'].join('-'),
  slackHook: ['https://hooks.slack.com', 'services', `T0${body(8).toUpperCase()}`, `B0${body(8).toUpperCase()}`, body(24)].join('/'),
};
const roots: string[] = [];

async function folder(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'seg13-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('SEG-13: varredura de segredos', () => {
  for (const [name, value] of Object.entries(fakes)) {
    it(`pega ${name}, mesmo com "test" ou "localhost" no resto da linha, e nunca imprime o valor`, () => {
      const findings = inspectLine('src/x.ts', `const chave = '${value}'; // test example localhost`, 0);
      expect(findings.length).toBeGreaterThan(0);
      expect(JSON.stringify(findings)).not.toContain(value);
    });
  }

  it('pega em qualquer pasta e tipo de arquivo de texto do repositório', async () => {
    const names = ['src/tela.tsx', 'scripts/deploy.mjs', 'scripts/deploy.ps1', 'infra/run.sh', 'public/index.html', 'backend/x.sql', 'nginx.conf', 'Dockerfile', 'packages/a/b.cjs', 'e2e/c.spec.ts'];
    const root = await folder(Object.fromEntries(names.map((name) => [name, `valor ${fakes.stripe}\n`])));
    expect((await scanForSecrets(root)).map((finding) => finding.file).sort()).toEqual([...names].sort());
  });

  it('pega atribuição em minúsculas, JSON e YAML; aceita valor de exemplo e leitura de variável', () => {
    const real = body(24);
    for (const line of [`  password: "${real}"`, `"client_secret": "${real}",`, `const apiKey = '${real}';`, `export DB_PASSWORD=${real}`]) {
      expect(inspectLine('x.yml', line, 0).map((finding) => finding.rule), line).toContain('sensitive-assignment');
    }
    for (const line of ['password: "placeholder-senha"', 'const apiKey = process.env.API_KEY;', 'JWT_SECRET=replace-with-real-value', "token: 'token-do-usuario'", 'password: ${{ secrets.DB_PASSWORD }}']) {
      expect(inspectLine('x.yml', line, 0), line).toEqual([]);
    }
  });

  it('pega valor sem aspas, com símbolo, curto, hexadecimal, em cabeçalho e com palavra de exemplo no meio', () => {
    const real = body(24);
    const hex = '9f3a1c7e5b2d8046'.repeat(4);
    for (const line of [
      `password: ${real}`, `  api_key: ${body(32)}`, `db_password=${real}`, `password: "${real.toLowerCase()}"`, `const token = "${hex}"`,
      `password: "${['Xk9#mP2$', 'vL7qRt5!nB3w'].join('')}"`, `password: "${['Xk9#mP', '2$vL7q'].join('')}"`, `pwd: "${body(20)}"`,
      `DB_PASSWORD=${['Xk9mP2', 'test', body(14)].join('')}`, `DB_PASSWORD=${['Con', 'test', 'ado2026Xk9'].join('')}`, `aws_secret_access_key = ${body(40)}`,
      `Authorization: Bearer ${body(40)}`, `curl -H "Authorization: Bearer ${body(40)}"`, `postgres://app:${body(16)}@localhost/x`,
    ]) {
      const findings = inspectLine('infra/x.yml', line, 0);
      expect(findings.length, line).toBeGreaterThan(0);
      expect(JSON.stringify(findings)).not.toContain(real);
    }
  });

  it('não confunde classe de CSS, endereço de página, frase, nome de campo nem chave publicável com segredo', () => {
    for (const line of [
      '.sk-loading-indicator-variant-2-primary {', 'sk-tarefa-de-revisao-de-codigo-2026', "id: 're_enviar_mensagem_do_cliente_2'", '"passwordKey": "settings.security.password.Rule8"',
      "tokenKey: 'authTokenV2Storage'", `const stripe = '${['pk', 'live', body(24)].join('_')}';`, 'password: string;', 'token: request.headers.authorization,', 'const password = await hashPassword(input.password);',
      'password: z.string().min(12)', "password: 'Senha com 12 caracteres'", 'Authorization: `Bearer ${token}`', 'api_key: ${API_KEY}', 'password: <a senha do banco>', 'secret_name: dz23_app_password_v2',
    ]) expect(inspectLine('src/x.ts', line, 0), line).toEqual([]);
  });

  it('o histórico passa pelas mesmas regras: atribuição e endereço com senha apagados depois ainda aparecem', async () => {
    const root = await folder({ 'a.yml': `password: ${body(24)}\n`, 'b.txt': `postgres://app:${body(16)}@db/x\n`, 'c.css': '.sk-loading-indicator-variant-2-primary {}\n' });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@exemplo.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'um');
    git('rm', '-q', 'a.yml', 'b.txt');
    git('commit', '-qm', 'dois');
    expect((await scanForSecrets(root)).map((finding) => finding.file)).toEqual([]);
    expect((await scanHistory(root)).map((finding) => finding.file.split(':').at(-1)).sort()).toEqual(['a.yml', 'b.txt']);
  });

  it('recusa arquivo de chave, certificado, .env real e cópia de banco versionados', async () => {
    const root = await folder({ 'certs/a.pfx': 'x', 'k.pem': 'x', 'server.key': 'x', '.env': 'A=1', 'backend/.env.production': 'A=1', 'copia.dump': 'x', 'b.sql.gz': 'x', '.env.example': 'A=1' });
    expect((await scanForSecrets(root)).filter((finding) => finding.rule === 'forbidden-file').map((finding) => finding.file).sort())
      .toEqual(['.env', 'b.sql.gz', 'backend/.env.production', 'certs/a.pfx', 'copia.dump', 'k.pem', 'server.key']);
  });
});