import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * FIX-REV-D/E: a versão que a tela lê e devolve ao salvar. É o `updated_at` em texto com os microssegundos do banco (o `Date` do
 * JavaScript corta em milissegundos e deixaria iguais duas gravações do mesmo milissegundo), comparada por IGUALDADE com a linha
 * travada. Consulta escrita à mão: `versionOf(sql.raw('p.updated_at'))`.
 */
export const versionOf = (column: AnyPgColumn | SQL) => sql<string>`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Sempre à frente da anterior: `now()` é o início da transação e, depois de esperar uma trava, pode ser igual ou mais velho. Só vale em
 * tabela SEM o gatilho que grava `updated_at := now()` (lá o gatilho decide; a igualdade só falharia com dois inícios de transação no
 * mesmo microssegundo).
 */
export const nextUpdatedAt = (column: AnyPgColumn) => sql`GREATEST(pg_catalog.now(), ${column} + interval '1 microsecond')`;

/** Repositório em memória: o relógio dele já é estritamente crescente em milissegundos; a versão é ele com 6 casas, como no banco. */
export const versionAt = (now: string): string => now.replace('Z', '000Z');

/** Memória com relógio que pode parar (testes): a versão nova é sempre maior que a anterior, nem que seja por 1 microssegundo. */
export function versionAfter(now: string, previous: string): string {
  const next = versionAt(now);
  if (next > previous) return next;
  const micros = Number(previous.slice(20, 26)) + 1;
  return micros < 1_000_000
    ? `${previous.slice(0, 20)}${String(micros).padStart(6, '0')}Z`
    : versionAt(new Date(Date.parse(`${previous.slice(0, 19)}Z`) + 1000).toISOString());
}

/** `version` no corpo do pedido. `source`: de onde ela veio, com o artigo ("do contrato"). */
export const versionSchema = (source: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u,
  `Envie o campo "version" como veio ${source} (não é o updatedAt).`);

/** Quem mudou o registro desde que a pessoa abriu a tela, como código (`details.changedBy`) e em frase. */
export function whoChanged(updatedBy: string | undefined, actorId: string, options: { feminine?: boolean; robot?: { actor: string; code: string; name: string } } = {}): { changedBy: string; who: string } {
  const pronoun = options.feminine ? 'nela' : 'nele';
  if (options.robot && updatedBy === options.robot.actor) return { changedBy: options.robot.code, who: `${options.robot.name} mexeu ${pronoun}` };
  if (updatedBy === actorId) return { changedBy: 'voce', who: `você mexeu ${pronoun} em outra tela ou em outro clique` };
  return { changedBy: 'outra_pessoa', who: `outra pessoa mexeu ${pronoun}` };
}

/** O fim de todo 409 de versão: o que aconteceu com o pedido e o que fazer. */
export const NOTHING_SAVED = 'Nada foi gravado. Confira os valores atuais e salve de novo se ainda quiser a mudança.';
