// FIX-O13 (itens 13 e 14): guardas da pilha do aceite da F4 (e2e/stubs/f4-stack.mjs).
//   13 — a imagem do armazenamento local (MinIO) tem de existir no Docker local; nunca deixar o `docker run` baixar da rede.
//   14 — a pasta da execução (senhas, chaves e certificados SINTÉTICOS) é privada (0700) e o execucao.json, 0600, onde o sistema
//        suporta. No Windows o modo POSIX não vale: a pasta fica no %TEMP% do usuário (perfil dele) e é apagada a cada subida.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assertLocalDockerImage, assertPrivateFile, createPrivateRunDir, writePrivateFile } from './f4-pilha-guardas.mjs';

const POSIX = process.platform !== 'win32';

test('13: imagem presente no Docker local → segue; o pedido é só `docker image inspect`, nunca pull', () => {
  const calls = [];
  assertLocalDockerImage('dz23/minio:TESTE', (command, args) => { calls.push([command, ...args]); return Buffer.from('[]'); });
  assert.deepEqual(calls, [['docker', 'image', 'inspect', 'dz23/minio:TESTE']]);
});

test('13: imagem ausente → erro claro em português, sem tentar baixar', () => {
  const calls = [];
  assert.throws(
    () => assertLocalDockerImage('dz23/minio:AUSENTE', (command, args) => { calls.push([command, ...args]); throw new Error('No such image'); }),
    /imagem dz23\/minio:AUSENTE não está no Docker local.*não baixa nada da rede/su,
  );
  assert.equal(calls.length, 1);
  assert.ok(calls.every((call) => !call.includes('pull') && !call.includes('run')));
});

test('14: a pasta da execução é recriada vazia e privada; o arquivo da execução é 0600 onde o sistema suporta', () => {
  const base = mkdtempSync(join(tmpdir(), 'dz23-fixo13-guardas-'));
  try {
    const dir = join(base, 'execucao');
    createPrivateRunDir(dir);
    writeFileSync(join(dir, 'sobra.txt'), 'de uma rodada anterior');
    createPrivateRunDir(dir);
    assert.equal(existsSync(join(dir, 'sobra.txt')), false, 'a subida apaga o que sobrou da rodada anterior');
    const file = join(dir, 'execucao.json');
    writePrivateFile(file, '{"senha":"SINTETICA"}\n');
    assert.equal(readFileSync(file, 'utf8'), '{"senha":"SINTETICA"}\n');
    if (POSIX) {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    assert.doesNotThrow(() => assertPrivateFile(file));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('14: arquivo da execução lido por outros (POSIX) é recusado antes de ler; no Windows a conferência não se aplica', () => {
  const base = mkdtempSync(join(tmpdir(), 'dz23-fixo13-guardas-'));
  try {
    const file = join(base, 'execucao.json');
    writeFileSync(file, '{}', { mode: 0o644 });
    const fakeStat = () => ({ mode: 0o100644 });
    assert.throws(() => assertPrivateFile(file, { platform: 'linux', stat: fakeStat }), /aberto para outros usuários \(modo 644\)/u);
    assert.doesNotThrow(() => assertPrivateFile(file, { platform: 'win32', stat: fakeStat }));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
