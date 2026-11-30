import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_CREDENTIALS_ROOT,
  assertCredentialPathInsideFolder,
  runSeedEmpresasTesteCommand,
  shutdownInOrder,
} from '../scripts/seed-empresas-teste.js';
import { validEnv } from './helpers/env.js';

// F0-B8: o arquivo de senhas só vale na pasta de credenciais do workspace (fora do git) ou numa
// raiz configurada explicitamente, também fora do repositório. Nome de pasta não basta.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function externalRoot(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'dz23-seed-b8-')), 'credenciais');
  tempDirs.push(dirname(dir));
  mkdirSync(dir);
  return dir;
}

describe('caminho absoluto do arquivo de senhas do seed (F0-B8)', () => {
  it('credenciais/ está no .gitignore da raiz do repositório', () => {
    const gitignore = readFileSync(join(repoRoot, '.gitignore'), 'utf8').split(/\r?\n/u).map((line) => line.trim());
    expect(gitignore).toContain('credenciais/');
  });

  it.skipIf(process.platform !== 'win32')('aceita arquivo na pasta padrão D:\\IA-Workspace\\DZ23\\credenciais', () => {
    expect(DEFAULT_CREDENTIALS_ROOT).toBe('D:\\IA-Workspace\\DZ23\\credenciais');
    expect(() => assertCredentialPathInsideFolder(join(DEFAULT_CREDENTIALS_ROOT as string, 'usuarios-teste.local'))).not.toThrow();
    expect(() => assertCredentialPathInsideFolder('d:\\ia-workspace\\dz23\\CREDENCIAIS\\sub\\u.local')).not.toThrow();
  });

  it('recusa pasta "credenciais" dentro do repositório, mesmo com raiz configurada apontando para ela', () => {
    const inside = join(repoRoot, 'credenciais', 'u.local');
    expect(() => assertCredentialPathInsideFolder(inside)).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
    expect(() => assertCredentialPathInsideFolder(inside, { root: join(repoRoot, 'credenciais') }))
      .toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
    expect(() => assertCredentialPathInsideFolder(join(repoRoot, 'backend', 'credenciais', 'u.local')))
      .toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
  });

  it('recusa qualquer pasta chamada credenciais fora da raiz permitida', () => {
    const root = externalRoot();
    expect(() => assertCredentialPathInsideFolder(join(root, 'u.local'))).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
  });

  it('aceita raiz configurada explícita fora do repositório e recusa fuga, a própria raiz e raiz relativa', () => {
    const root = externalRoot();
    expect(() => assertCredentialPathInsideFolder(join(root, 'u.local'), { root })).not.toThrow();
    expect(() => assertCredentialPathInsideFolder(join(root, 'sub', 'u.local'), { root })).not.toThrow();
    expect(() => assertCredentialPathInsideFolder(join(root, '..', 'u.local'), { root })).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
    expect(() => assertCredentialPathInsideFolder(`${root}-irmao${'/'}u.local`, { root })).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
    expect(() => assertCredentialPathInsideFolder(root, { root })).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
    expect(() => assertCredentialPathInsideFolder(join(root, 'u.local'), { root: 'credenciais' })).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
  });

  it('o comando lê a raiz explícita de SEED_EMPRESAS_CREDENCIAIS_RAIZ', async () => {
    const root = externalRoot();
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    try {
      const refused = await runSeedEmpresasTesteCommand({
        NODE_ENV: 'development',
        SEED_EMPRESAS_CREDENCIAIS: join(root, 'u.local'),
        DATABASE_URL: 'postgres://u:placeholder@127.0.0.1:1/dz23',
      });
      expect(refused).toBe(1);
      expect(errors.join('\n')).toContain('SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER');

      errors.length = 0;
      const accepted = await runSeedEmpresasTesteCommand({
        ...validEnv(),
        NODE_ENV: 'development',
        SEED_EMPRESAS_CREDENCIAIS: join(root, 'u.local'),
        SEED_EMPRESAS_CREDENCIAIS_RAIZ: root,
        DATABASE_URL: 'postgres://u:placeholder@127.0.0.1:1/dz23',
      });
      // Passa da checagem do caminho e só falha adiante, ao tentar o banco inexistente.
      expect(accepted).toBe(1);
      expect(errors.join('\n')).not.toContain('SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER');
      expect(errors.join('\n')).toMatch(/"code":"[A-Z_]+"/u);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('shutdownInOrder registra a falha sem dados sensíveis (F0-B8)', () => {
  it('loga só o passo e o nome do erro, nunca a mensagem', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
    try {
      const calls: string[] = [];
      await shutdownInOrder([
        async () => { calls.push('credentials'); throw new TypeError('postgres://u:placeholder@host/db?app=sigiloso'); },
        async () => { calls.push('database'); },
      ]);
      expect(calls).toEqual(['credentials', 'database']);
    } finally {
      spy.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({ success: false, code: 'SEED_EMPRESAS_SHUTDOWN_FAILED', step: 0, error: 'TypeError' });
    expect(lines.join(' ')).not.toContain('sigiloso');
    expect(lines.join(' ')).not.toContain('postgres://');
  });
});

describe('F0-G2: seed sem DATABASE_MIGRATION_URL falha cedo e claro', () => {
  it('recusa antes de abrir o banco, dizendo só o NOME da variável que falta', async () => {
    const root = externalRoot();
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    try {
      const code = await runSeedEmpresasTesteCommand({
        ...validEnv(),
        NODE_ENV: 'development',
        SEED_EMPRESAS_CREDENCIAIS: join(root, 'u.local'),
        SEED_EMPRESAS_CREDENCIAIS_RAIZ: root,
        DATABASE_URL: 'postgres://u:placeholder-senha@127.0.0.1:1/dz23',
        DATABASE_MIGRATION_URL: '',
      });
      expect(code).toBe(1);
      const output = errors.join('\n');
      expect(JSON.parse(output)).toEqual({ success: false, code: 'SEED_EMPRESAS_MIGRATION_URL_REQUIRED', missing: 'DATABASE_MIGRATION_URL' });
      expect(output).not.toContain('placeholder-senha');
      // Nada foi criado: o arquivo de senhas só nasce depois das checagens.
      expect(() => readFileSync(join(root, 'u.local'))).toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('DATABASE_MIGRATION_URL remoto também é recusado cedo', async () => {
    const root = externalRoot();
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    try {
      const code = await runSeedEmpresasTesteCommand({
        ...validEnv(),
        NODE_ENV: 'development',
        SEED_EMPRESAS_CREDENCIAIS: join(root, 'u.local'),
        SEED_EMPRESAS_CREDENCIAIS_RAIZ: root,
        DATABASE_URL: 'postgres://u:placeholder@127.0.0.1:1/dz23',
        DATABASE_MIGRATION_URL: 'postgres://m:placeholder-m@db.exemplo-remoto.com:5432/dz23',
      });
      expect(code).toBe(1);
      expect(errors.join('\n')).toContain('SEED_EMPRESAS_DATABASE_NOT_LOCAL');
      expect(errors.join('\n')).not.toContain('placeholder-m');
    } finally {
      spy.mockRestore();
    }
  });
});
