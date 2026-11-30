import { describe, expect, it, vi } from 'vitest';

import { QdrantHttpClientAdapter } from '../api/src/ai/memory/qdrant/qdrant-http-client.adapter.js';

/**
 * O Qdrant só aceita identificador de ponto como inteiro sem sinal ou UUID.
 * Verificado contra o Qdrant de produção: uma chave como
 * `sofia:meta:wamid.HBgNNTU2MTk4:in` é recusada com HTTP 400,
 * "is not a valid point ID".
 *
 * A Sofia identifica memória de conversa exatamente assim, porque a chave é
 * legível e naturalmente idempotente. Enviada crua, a gravação falhava calada:
 * 416 falhas na auditoria de produção, todas as coleções `_conversations`
 * vazias, e a Sofia sem memória de conversa nenhuma.
 */
function adaptadorComEspiao() {
  const chamadas: Array<{ url: string; corpo: Record<string, unknown> }> = [];
  const fetchFalso = vi.fn(async (url: string, init: RequestInit) => {
    chamadas.push({ url: String(url), corpo: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ result: {}, status: 'ok' }), { status: 200 });
  });
  const adaptador = new QdrantHttpClientAdapter(
    { url: 'http://qdrant:6333', apiKey: 'chave', timeoutMs: 1000, retryAttempts: 1, retryBackoffMs: 0,
      collectionPrefix: 'dz23', vectorSize: 4, distance: 'Cosine' } as never,
    fetchFalso as unknown as typeof fetch,
  );
  return { adaptador, chamadas };
}

const documento = (id: string) => ({
  id, tenantId: 't1', module: 'conversations', content: 'olá', metadata: {}, vector: [0.1, 0.2, 0.3, 0.4],
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

describe('identificador de ponto do Qdrant', () => {
  it('converte a chave da Sofia para UUID', async () => {
    const { adaptador, chamadas } = adaptadorComEspiao();
    await adaptador.upsertDocument('col', documento('sofia:meta:wamid.HBgNNTU2MTk4:in') as never);
    const ponto = (chamadas[0]!.corpo as { points: Array<{ id: string }> }).points[0]!;
    expect(String(ponto.id)).toMatch(UUID);
  });

  it('é determinístico: reprocessar a mesma mensagem sobrescreve, não duplica', async () => {
    const chave = 'sofia:meta:wamid.ABC:out';
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const { adaptador, chamadas } = adaptadorComEspiao();
      await adaptador.upsertDocument('col', documento(chave) as never);
      ids.push(String((chamadas[0]!.corpo as { points: Array<{ id: string }> }).points[0]!.id));
    }
    expect(ids[0]).toBe(ids[1]);
  });

  it('chaves diferentes produzem identificadores diferentes', async () => {
    const ids: string[] = [];
    for (const chave of ['sofia:meta:wamid.A:in', 'sofia:meta:wamid.A:out']) {
      const { adaptador, chamadas } = adaptadorComEspiao();
      await adaptador.upsertDocument('col', documento(chave) as never);
      ids.push(String((chamadas[0]!.corpo as { points: Array<{ id: string }> }).points[0]!.id));
    }
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('preserva UUID que já vem pronto', async () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const { adaptador, chamadas } = adaptadorComEspiao();
    await adaptador.upsertDocument('col', documento(uuid) as never);
    expect((chamadas[0]!.corpo as { points: Array<{ id: string }> }).points[0]!.id).toBe(uuid);
  });

  it('guarda a chave original no payload, para o documento seguir rastreável', async () => {
    const chave = 'sofia:evolution:wamid.XYZ:in';
    const { adaptador, chamadas } = adaptadorComEspiao();
    await adaptador.upsertDocument('col', documento(chave) as never);
    const ponto = (chamadas[0]!.corpo as { points: Array<{ payload: { documentKey: string } }> }).points[0]!;
    expect(ponto.payload.documentKey).toBe(chave);
  });

  it('apagar usa a MESMA conversão da gravação', async () => {
    // Sem isto, o esquecimento pedido pelo titular procuraria um identificador
    // que nunca existiu, e não removeria nada — falhando calado.
    const chave = 'sofia:meta:wamid.DEL:in';
    const gravacao = adaptadorComEspiao();
    await gravacao.adaptador.upsertDocument('col', documento(chave) as never);
    const idGravado = String((gravacao.chamadas[0]!.corpo as { points: Array<{ id: string }> }).points[0]!.id);

    const remocao = adaptadorComEspiao();
    await remocao.adaptador.deleteDocument('col', chave);
    const idApagado = String((remocao.chamadas[0]!.corpo as { points: string[] }).points[0]);

    expect(idApagado).toBe(idGravado);
  });

  it('aproveita a forma numérica quando ela é exata', async () => {
    const { adaptador, chamadas } = adaptadorComEspiao();
    await adaptador.upsertDocument('col', documento('4815162342') as never);
    const id = (chamadas[0]!.corpo as { points: Array<{ id: unknown }> }).points[0]!.id;

    expect(id).toBe(4_815_162_342);
  });

  it('não deixa dois identificados longos colidirem no mesmo ponto', async () => {
    // Acima de 2^53 o `Number` arredonda. Estes dois só diferem no último
    // dígito: sem a guarda de inteiro seguro viravam o MESMO número, e o
    // segundo documento sobrescreveria calado o primeiro.
    const a = '12345678901234567890';
    const b = '12345678901234567891';
    expect(Number(a)).toBe(Number(b));

    const ida = adaptadorComEspiao();
    await ida.adaptador.upsertDocument('col', documento(a) as never);
    const idb = adaptadorComEspiao();
    await idb.adaptador.upsertDocument('col', documento(b) as never);

    const pa = (ida.chamadas[0]!.corpo as { points: Array<{ id: unknown }> }).points[0]!.id;
    const pb = (idb.chamadas[0]!.corpo as { points: Array<{ id: unknown }> }).points[0]!.id;

    expect(typeof pa).toBe('string');
    expect(pa).not.toBe(pb);
  });
});
