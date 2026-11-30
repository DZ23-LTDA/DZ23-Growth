import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ANALYTICS_TAXONOMY } from '../api/src/analytics/index.js';

/**
 * A abstração só vale se ninguém puder contorná-la. Estes testes falham no dia
 * em que alguém chamar o PostHog direto de um controller — que é exatamente o
 * jeito de tornar a troca de provider uma reescrita do produto.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../api/src');
const ANALYTICS_DIR = path.join(SRC, 'analytics');

async function typescriptFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...await typescriptFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      found.push(full);
    }
  }
  return found;
}

describe('guarda de arquitetura de analytics', () => {
  it('só o módulo analytics/ fala com o PostHog', async () => {
    const files = await typescriptFiles(SRC);
    const infratores: string[] = [];

    // Nomear a variável de ambiente é legítimo — `config/env.ts` a declara e a
    // tela de diagnóstico a exibe. O que nenhum arquivo fora de `analytics/`
    // pode ter é o SDK, o endereço de ingestão ou o formato de payload.
    const acoplamentoDireto = [
      /from '[^']*posthog-node'/,
      /['"`][^'"`]*\.posthog\.com/,
      /\/batch\/['"`]/,
    ];

    for (const file of files) {
      if (file.startsWith(ANALYTICS_DIR)) {
        continue;
      }
      const content = await readFile(file, 'utf8');
      if (acoplamentoDireto.some((padrao) => padrao.test(content))) {
        infratores.push(path.relative(SRC, file));
      }
    }

    expect(infratores).toEqual([]);
  });

  it('o produto captura evento só pelo AnalyticsService', async () => {
    const files = await typescriptFiles(SRC);
    const infratores: string[] = [];

    for (const file of files) {
      if (file.startsWith(ANALYTICS_DIR)) {
        continue;
      }
      const content = await readFile(file, 'utf8');
      // Importar tipo do módulo é esperado; importar o provider concreto não.
      if (/import\s+\{[^}]*PostHogAnalyticsProvider/.test(content)) {
        infratores.push(path.relative(SRC, file));
      }
    }

    expect(infratores).toEqual([]);
  });

  it('todo evento capturado no código está declarado na taxonomia', async () => {
    const files = await typescriptFiles(SRC);
    const declarados = new Set<string>(ANALYTICS_TAXONOMY.map((definition) => definition.name));
    const capturados = new Set<string>();

    for (const file of files) {
      const content = await readFile(file, 'utf8');
      for (const match of content.matchAll(/capture\(\{\s*\n?\s*name:\s*'([a-z_]+)'/g)) {
        capturados.add(match[1]!);
      }
      for (const match of content.matchAll(/emit\('([a-z_]+)'\)/g)) {
        capturados.add(match[1]!);
      }
    }

    expect(capturados.size).toBeGreaterThan(0);
    expect([...capturados].filter((name) => !declarados.has(name))).toEqual([]);
  });

  it('nenhum evento CLIENT_REQUIRED é capturado no servidor', async () => {
    const clientRequired = new Set(
      ANALYTICS_TAXONOMY
        .filter((definition) => definition.observability === 'CLIENT_REQUIRED')
        .map((definition) => definition.name),
    );
    const files = await typescriptFiles(SRC);
    const infratores: string[] = [];

    for (const file of files) {
      if (file.startsWith(ANALYTICS_DIR)) {
        continue;
      }
      const content = await readFile(file, 'utf8');
      for (const name of clientRequired) {
        if (content.includes(`name: '${name}'`)) {
          infratores.push(`${path.relative(SRC, file)} → ${name}`);
        }
      }
    }

    expect(infratores).toEqual([]);
  });
});
