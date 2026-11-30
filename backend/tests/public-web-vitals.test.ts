import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

/**
 * O endpoint de web vitals é público: qualquer visitante da landing bate nele,
 * sem conta e sem sessão. Endereço aberto exige desconfiar de tudo que chega.
 *
 * Estes testes cobram o que impede o endpoint de virar um canal de lixo ou de
 * rastreamento: só as três métricas declaradas, faixa de valor plausível, rota
 * de lista fechada, e nenhum identificador de pessoa saindo daqui.
 */
async function comApp<T>(uso: (app: Awaited<ReturnType<typeof buildTestApp>>['app']) => Promise<T>): Promise<T> {
  const { app } = await buildTestApp();
  try {
    return await uso(app);
  } finally {
    await app.close();
  }
}

const medicaoValida = {
  metrica: 'LCP',
  valor: 1600,
  avaliacao: 'good',
  rota: '/',
};

describe('POST /api/public/web-vitals', () => {
  it('aceita uma medição válida sem exigir autenticação', async () => {
    await comApp(async (app) => {
      const resposta = await app.inject({ method: 'POST', url: '/api/public/web-vitals', payload: medicaoValida });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json().data).toMatchObject({ registrado: true });
    });
  });

  it('recusa métrica fora das três declaradas', async () => {
    await comApp(async (app) => {
      const resposta = await app.inject({
        method: 'POST', url: '/api/public/web-vitals',
        payload: { ...medicaoValida, metrica: 'FID' },
      });
      expect(resposta.statusCode).toBe(400);
    });
  });

  it('recusa campo não declarado em vez de repassar adiante', async () => {
    await comApp(async (app) => {
      const resposta = await app.inject({
        method: 'POST', url: '/api/public/web-vitals',
        payload: { ...medicaoValida, email: 'visitante@exemplo.com.br' },
      });
      expect(resposta.statusCode).toBe(400);
    });
  });

  it('recusa valor negativo', async () => {
    await comApp(async (app) => {
      const resposta = await app.inject({
        method: 'POST', url: '/api/public/web-vitals',
        payload: { ...medicaoValida, valor: -1 },
      });
      expect(resposta.statusCode).toBe(400);
    });
  });

  it('descarta valor absurdo sem devolver erro ao navegador do visitante', async () => {
    await comApp(async (app) => {
      // Aba que ficou horas em segundo plano produz número que estragaria a
      // mediana. Não vale responder falha para o visitante por causa disso.
      const resposta = await app.inject({
        method: 'POST', url: '/api/public/web-vitals',
        payload: { ...medicaoValida, valor: 9_999_999 },
      });
      expect(resposta.statusCode).toBe(200);
      expect(resposta.json().data).toMatchObject({ registrado: false, motivo: 'VALOR_FORA_DA_FAIXA' });
    });
  });

  it('rota fora da lista pública vira "outra" e não é ecoada', async () => {
    await comApp(async (app) => {
      const resposta = await app.inject({
        method: 'POST', url: '/api/public/web-vitals',
        payload: { ...medicaoValida, rota: '/dashboard/financeiro/conta-do-cliente-123' },
      });
      expect(resposta.statusCode).toBe(200);
      expect(JSON.stringify(resposta.json())).not.toContain('conta-do-cliente-123');
    });
  });

  it('aceita as três métricas de Core Web Vitals', async () => {
    await comApp(async (app) => {
      for (const [metrica, valor] of [['LCP', 1600], ['CLS', 0.02], ['INP', 180]] as const) {
        const resposta = await app.inject({
          method: 'POST', url: '/api/public/web-vitals',
          payload: { ...medicaoValida, metrica, valor },
        });
        expect(resposta.statusCode, `${metrica} foi recusada`).toBe(200);
      }
    });
  });
});
