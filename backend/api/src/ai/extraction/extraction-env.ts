/**
 * F7-C4 (REQ-F7-017): leitura de foto e áudio. `SOFIA_MEDIA_READER` = `none` (padrão: a pessoa digita os dados) ou `simulador`.
 * Nenhum provedor foi contratado (PEND-102): o dia em que houver, ele entra aqui e na lista fechada de `ai/safety`.
 * Não importa nada do servidor: o `config/env.ts` depende deste arquivo (junção).
 */
import { z } from 'zod';

export const SOFIA_MEDIA_READERS = ['none', 'simulador'] as const;
export type SofiaMediaReaderSetting = (typeof SOFIA_MEDIA_READERS)[number];

/** Para espalhar no `envSchema`. */
export const extractionEnvShape = { SOFIA_MEDIA_READER: z.enum(SOFIA_MEDIA_READERS).default('none') };

export type ExtractionEnv = { NODE_ENV: string; SOFIA_MEDIA_READER: SofiaMediaReaderSetting };
export type ExtractionEnvErrorCode = 'SOFIA_MEDIA_SIMULATOR_IN_PRODUCTION' | 'SOFIA_EXTRACTION_ENV_INVALID';
export type ExtractionEnvIssue = { path: 'SOFIA_MEDIA_READER'; code: ExtractionEnvErrorCode; message: string };

export class ExtractionEnvError extends Error {
  constructor(readonly code: ExtractionEnvErrorCode, message: string) {
    super(message);
    this.name = 'ExtractionEnvError';
  }
}

export function extractionEnvIssues(env: ExtractionEnv): ExtractionEnvIssue[] {
  if (env.SOFIA_MEDIA_READER !== 'simulador' || env.NODE_ENV !== 'production') return [];
  return [{ path: 'SOFIA_MEDIA_READER', code: 'SOFIA_MEDIA_SIMULATOR_IN_PRODUCTION', message: 'Em produção a leitura de foto e áudio não usa o simulador.' }];
}

export function assertExtractionEnv(env: ExtractionEnv): void {
  const [issue] = extractionEnvIssues(env);
  if (issue) throw new ExtractionEnvError(issue.code, issue.message);
}

/** Lê e confere o ambiente (vazio = ausente). O erro não repete o valor. */
export function readExtractionEnv(source: Readonly<Record<string, unknown>>): ExtractionEnv {
  const parsed = z.object({ NODE_ENV: z.string().default('development'), ...extractionEnvShape }).safeParse({
    NODE_ENV: source.NODE_ENV || undefined, SOFIA_MEDIA_READER: source.SOFIA_MEDIA_READER || undefined,
  });
  if (!parsed.success) throw new ExtractionEnvError('SOFIA_EXTRACTION_ENV_INVALID', 'SOFIA_MEDIA_READER aceita none ou simulador.');
  assertExtractionEnv(parsed.data);
  return parsed.data;
}
