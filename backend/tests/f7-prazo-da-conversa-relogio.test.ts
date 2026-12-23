import { describe, expect, it } from 'vitest';

import { qualitySamples } from '../api/src/plugins/public-inbox.js';

/* PONTOS-W2 (achado F19): o prazo da conversa é conferido com a hora lida uma vez na rota, igual para todas as linhas. */
const at = (time: string) => new Date(`2026-12-23T${time}:00.000Z`);
const conversation = (change: Record<string, unknown>) => ({ id: 'c1', channel: 'web_chat', createdAt: at('09:00'), ...change }) as unknown as Parameters<typeof qualitySamples>[0][number];
const late = (change: Record<string, unknown>, now: Date) => qualitySamples([conversation(change)], [], now)[0]!.slaBreached;

describe('PONTOS-W2: prazo da conversa com o relógio da rota', () => {
  it('sem resposta, vale a hora recebida: no prazo, em cima da hora e vencida', () => {
    const due = { firstResponseDueAt: at('10:00') };
    expect([late(due, at('09:59')), late(due, at('10:00')), late(due, at('10:01'))]).toEqual([false, false, true]);
  });

  it('respondida: vale a hora da resposta, não a de agora', () => {
    expect(late({ firstResponseDueAt: at('10:00'), firstRespondedAt: at('09:30') }, at('23:00'))).toBe(false);
    expect(late({ firstResponseDueAt: at('10:00'), firstRespondedAt: at('10:30') }, at('09:00'))).toBe(true);
  });

  it('o prazo de resolver usa a mesma hora', () => {
    expect(late({ resolutionDueAt: at('12:00') }, at('12:01'))).toBe(true);
  });
});
