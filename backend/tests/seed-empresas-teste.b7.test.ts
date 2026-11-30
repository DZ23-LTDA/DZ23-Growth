import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CredentialsService, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { InMemoryBillingRepository, SeedBillingPlansUseCase } from '../api/src/billing/index.js';
import { InMemoryBillingProvisioningRepository } from '../api/src/billing/provisioning/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import {
  assertCredentialPathInsideFolder,
  loadOrCreateCredentialFile,
  runSeedEmpresasTesteCommand,
  seedTestCompanies,
  shutdownInOrder,
} from '../scripts/seed-empresas-teste.js';
import { validEnv } from './helpers/env.js';

// F0-B7: reforços do seed pedidos pelas auditorias DeepSeek, Qwen e Codex da C3.
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-seed-'));
  tempDirs.push(dir);
  return dir;
}

function credenciaisDir(): string {
  const dir = join(tempDir(), 'credenciais');
  mkdirSync(dir);
  return dir;
}

async function runCapturing(env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  const errors: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
  try {
    const code = await runSeedEmpresasTesteCommand(env);
    return { code, stderr: errors.join('\n') };
  } finally {
    spy.mockRestore();
  }
}

async function seededFixture() {
  const provisioning = new InMemoryBillingProvisioningRepository();
  const credentialRepository = new InMemoryCredentialRepository();
  const credentials = new CredentialsService(credentialRepository);
  const billing = new InMemoryBillingRepository({ plans: [] });
  await new SeedBillingPlansUseCase(billing, ConfigService.fromEnv(validEnv()).env).execute();
  const { file } = loadOrCreateCredentialFile(join(credenciaisDir(), 'usuarios-teste.local'));
  const passwords = Object.fromEntries(Object.entries(file.usuarios).map(([key, value]) => [key, value.senha]));
  await seedTestCompanies({ provisioning, credentials, billing, passwords });
  return { provisioning, credentialRepository, credentials, billing, passwords };
}

describe('reforços do seed de empresas de teste (F0-B7)', () => {
  it('o comando recusa NODE_ENV=production com código fechado', async () => {
    const result = await runCapturing({
      NODE_ENV: 'production',
      SEED_EMPRESAS_CREDENCIAIS: join(credenciaisDir(), 'u.local'),
      DATABASE_URL: 'postgres://u:placeholder@127.0.0.1:55433/dz23',
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('SEED_EMPRESAS_NOT_ALLOWED_IN_PRODUCTION');
  });

  it('o comando recusa arquivo de senhas fora de uma pasta credenciais/', async () => {
    const result = await runCapturing({
      NODE_ENV: 'development',
      SEED_EMPRESAS_CREDENCIAIS: join(tempDir(), 'u.local'),
      DATABASE_URL: 'postgres://u:placeholder@127.0.0.1:55433/dz23',
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER');
  });

  it('aceita arquivo dentro de credenciais/ e recusa nome parecido ou a própria pasta', () => {
    // F0-B8: a raiz passou a ser absoluta e explícita (ver seed-empresas-teste.b8.test.ts).
    const root = credenciaisDir();
    expect(() => assertCredentialPathInsideFolder(join(root, 'u.local'), { root })).not.toThrow();
    const dir = tempDir();
    expect(() => assertCredentialPathInsideFolder(join(dir, 'credenciais-falsas', 'u.local'), { root })).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
    expect(() => assertCredentialPathInsideFolder(root, { root })).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER$/u);
  });

  it('arquivo com formato errado (senha que não é texto) é recusado pelo esquema, sem trecho', () => {
    const path = join(credenciaisDir(), 'u.local');
    writeFileSync(path, JSON.stringify({ observacao: 'x', usuarios: { 'dono-a': { email: 'a', empresa: 'b', papel: 'c', senha: 98765 } } }), 'utf8');
    expect(() => loadOrCreateCredentialFile(path)).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_INVALID$/u);
  });

  it('credencial desativada com a senha certa volta a ativa (rotated)', async () => {
    const fx = await seededFixture();
    const donoB = await fx.provisioning.findUserByEmail('e2e+dono-b@dz23.com.br');
    const credential = await fx.credentials.getByUserId(donoB!.id);
    await fx.credentialRepository.savePasswordHash({
      userId: donoB!.id,
      passwordHash: credential!.passwordHash,
      passwordAlgorithm: credential!.passwordAlgorithm,
      passwordVersion: credential!.passwordVersion,
      status: 'revoked',
    });

    const again = await seedTestCompanies({ ...fx });

    expect(again.companies[1]?.users[0]).toMatchObject({ key: 'dono-b', password: 'rotated' });
    expect((await fx.credentials.getByUserId(donoB!.id))?.status).toBe('active');
  });

  it('o resumo mostra o plano real da assinatura, não o do spec', async () => {
    const fx = await seededFixture();
    const tenant = await fx.provisioning.findTenantBySlug('e2e-empresa-a');
    const company = await fx.provisioning.findCompanyBySlug(tenant!.id, 'e2e-empresa-a');
    const current = await fx.billing.getActiveSubscription({ tenantId: tenant!.id, companyId: company!.id });
    const starter = await fx.billing.getPlanByCode('starter');
    await fx.billing.saveSubscription({ ...current!, planId: starter!.id });

    const again = await seedTestCompanies({ ...fx });

    expect(again.companies[0]?.subscription.planCode).toBe('starter');
  });

  it('desliga o banco mesmo quando desligar as credenciais falha', async () => {
    const calls: string[] = [];
    await shutdownInOrder([
      async () => { calls.push('credentials'); throw new Error('boom'); },
      async () => { calls.push('database'); },
    ]);
    expect(calls).toEqual(['credentials', 'database']);
  });

  it('usa randomUUID importado e process.exitCode em vez de process.exit', () => {
    const source = readFileSync(new URL('../scripts/seed-empresas-teste.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/import \{[^}]*\brandomUUID\b[^}]*\} from 'node:crypto';/u);
    expect(source).not.toContain('crypto.randomUUID');
    expect(source).not.toMatch(/process\.exit\(/u);
    expect(source).toContain('process.exitCode = await runSeedEmpresasTesteCommand()');
  });
});
