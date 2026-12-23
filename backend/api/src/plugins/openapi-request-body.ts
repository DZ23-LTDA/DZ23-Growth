/**
 * PONTOS-W2 (achado F23): o corpo da rota na documentação da API, tirado do MESMO schema que a rota confere.
 *
 * Não usa o `schema.body` do Fastify de propósito: ele passaria a conferir o corpo antes da rota, com outras mensagens e fora da ordem
 * "acesso antes do corpo". Aqui o schema só acompanha a rota; quem o lê é a montagem do OpenAPI (`openapi-metadata.ts`).
 *
 *   schema: { ...docs('Resumo', 'Texto'), ...documentBody(resolveBody) }
 */
import { z } from 'zod';

export function documentBody(schema: z.ZodType): { documentedBody: z.ZodType } {
  return { documentedBody: schema };
}

/** Troca `documentedBody` pelo `body` em JSON Schema, só na cópia que vai para o documento. */
export function withDocumentedBody(schema: Record<string, unknown>): Record<string, unknown> {
  const { documentedBody, ...rest } = schema;
  if (!(documentedBody instanceof z.ZodType)) return schema;
  // `input`: o que quem chama manda (com valor padrão, o campo é opcional).
  const { $schema: _dialect, ...body } = z.toJSONSchema(documentedBody, { io: 'input', target: 'openapi-3.0', unrepresentable: 'any' });
  return { ...rest, body };
}
