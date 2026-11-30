import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D8e item 6: o exemplo de development aponta TODAS as URLs de banco para o banco único
 * `dz23`, o mesmo que dz23-plataforma/scripts/banco-v1-bootstrap.sh cria (DB=dz23). Antes havia
 * `dz23_dev`, que o bootstrap não cria.
 */
const example = readFileSync(new URL('../.env.development.example', import.meta.url), 'utf8');

describe('.env.development.example: banco único dz23 (F0-D8e item 6)', () => {
  it('toda URL postgresql aponta para o banco dz23 da porta 55433', () => {
    const urls = [...example.matchAll(/^[A-Z0-9_]+=(postgres(?:ql)?:\/\/\S+)$/gmu)].map((match) => match[1]!);
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const url of urls) {
      const parsed = new URL(url);
      expect(parsed.pathname, url).toBe('/dz23');
      expect(parsed.port, url).toBe('55433');
    }
    expect(example).not.toMatch(/dz23_dev\b/u);
  });
});
