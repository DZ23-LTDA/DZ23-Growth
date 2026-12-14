import { randomBytes } from 'node:crypto';

/**
 * F5-C1: id ordenado pelo tempo (formato UUID v7: 48 bits de milissegundos do relógio INJETADO + contador do processo +
 * aleatório) para os eventos da linha do tempo. A leitura é `ORDER BY occurred_at, id`; com dois eventos no mesmo
 * instante (mesma transação, relógio de teste fixo), o desempate pelo id preserva a ordem em que foram gravados neste
 * processo. Entre processos diferentes no mesmo milissegundo a ordem continua estável (o id é único), só não segue a
 * ordem de gravação — o que é aceitável para eventos de uma mesma operação, que acontecem numa transação só.
 */
// Começa baixo (20 bits) para o contador de 26 bits não dar a volta dentro de um mesmo milissegundo.
let sequence = Number.parseInt(randomBytes(3).toString('hex'), 16) & 0xfffff;

export function timeOrderedUuid(now: Date): string {
  const ms = Math.max(0, Math.min(now.getTime(), 0xffffffffffff));
  sequence = (sequence + 1) & 0x3ffffff;
  const time = ms.toString(16).padStart(12, '0');
  const high = ((sequence >>> 14) & 0xfff).toString(16).padStart(3, '0');
  const low = (0x8000 | (sequence & 0x3fff)).toString(16).padStart(4, '0');
  const tail = randomBytes(6).toString('hex');
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${high}-${low}-${tail}`;
}
