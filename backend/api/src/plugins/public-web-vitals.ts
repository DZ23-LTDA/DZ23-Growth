import { z } from 'zod';

import { successResponse } from '../core/responses.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

/**
 * Recebe Core Web Vitals medidos no navegador do visitante.
 *
 * LCP, CLS e INP não existem no servidor: são medições do que o visitante
 * viveu, e o INP em particular só pode ser observado em campo. O CrUX seria a
 * outra fonte, mas exige volume de tráfego e chave de API.
 *
 * O endpoint é público de propósito — o visitante da landing não tem conta. Em
 * troca, aceita o mínimo possível e não confia em nada:
 *
 *  - só as três métricas declaradas, com faixa de valor plausível;
 *  - a rota vem de uma lista fechada, não do que o cliente mandar;
 *  - nada de identificador de visitante, cookie, IP ou cabeçalho de origem;
 *  - limite de requisições por janela, porque é endereço aberto.
 *
 * O `distinct_id` do evento é aleatório por medição: serve para o PostHog
 * contar, não para reconhecer quem voltou. Isso é deliberado — medir
 * desempenho não exige rastrear pessoa.
 */

/** Rotas públicas conhecidas. Qualquer outra coisa vira 'outra'. */
const ROTAS_PUBLICAS = ['/', '/termos', '/privacidade', '/excluir-conta'] as const;

/** Teto por métrica: acima disso é medição corrompida ou aba em segundo plano. */
const LIMITE_POR_METRICA = {
  LCP: 120_000,
  CLS: 10,
  INP: 120_000,
} as const;

const corpoSchema = z.object({
  metrica: z.enum(['LCP', 'CLS', 'INP']),
  valor: z.number().finite().nonnegative(),
  avaliacao: z.enum(['good', 'needs-improvement', 'poor']),
  rota: z.string().max(120),
  tipoDeConexao: z.string().max(20).optional(),
  eMovel: z.boolean().optional(),
}).strict();

export async function registerPublicWebVitalsRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const rateLimit = {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 120),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };

  app.post('/api/public/web-vitals', { config: rateLimit }, async (request) => {
    const corpo = corpoSchema.parse(request.body);

    // Valor fora da faixa plausível é descartado sem erro: uma aba que ficou
    // horas em segundo plano produz números que estragariam a mediana, e não
    // vale devolver falha ao navegador de um visitante por causa disso.
    if (corpo.valor > LIMITE_POR_METRICA[corpo.metrica]) {
      return successResponse({ registrado: false, motivo: 'VALOR_FORA_DA_FAIXA' }, request.id);
    }

    const rota = (ROTAS_PUBLICAS as readonly string[]).includes(corpo.rota) ? corpo.rota : 'outra';

    app.analytics.capture({
      name: 'web_vital_reported',
      // Sem tenant e sem usuário: é visitante anônimo. O identificador é da
      // medição, não da pessoa.
      identity: { anonymousId: `vital_${crypto.randomUUID()}` },
      properties: {
        metrica: corpo.metrica,
        // Duas casas bastam para CLS e milissegundo inteiro para o resto.
        valor: corpo.metrica === 'CLS' ? Number(corpo.valor.toFixed(3)) : Math.round(corpo.valor),
        avaliacao: corpo.avaliacao,
        rota,
        ...(corpo.tipoDeConexao ? { tipo_de_conexao: corpo.tipoDeConexao } : {}),
        ...(corpo.eMovel !== undefined ? { e_movel: corpo.eMovel } : {}),
      },
    });

    return successResponse({ registrado: true }, request.id);
  });
}
