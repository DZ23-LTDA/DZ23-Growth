import { describe, expect, it } from 'vitest';

import { linkedAnonymizationResponseText } from '../api/src/privacy/subject-requests/subject-requests.service.js';

/*
 * FIX-F5-O2 (item 8): o texto da resposta ao titular (pedido de privacidade) não mostra nome interno de sistema — nem a
 * classe de guarda (`ordem_servico`) nem o recurso técnico (`service_orders`, ou o de um módulo novo). Cada recurso tem um
 * nome legível; recurso desconhecido vira "outros registros do sistema".
 */
const SLUG = /\b[a-z]+_[a-z_]+\b/u;

describe('FIX-F5-O2: resposta ao titular sem nome interno', () => {
  it('ordens de serviço: diz o que mudou e o que ficou guardado, sem a classe ordem_servico', () => {
    const [text] = linkedAnonymizationResponseText([{ resource: 'service_orders', anonymized: 2 }]);
    expect(text).toContain('Ordens de serviço: 2 aceite(s) do cliente com nome e documento trocados pelo rótulo');
    expect(text).toContain('ficam guardados');
    expect(text).not.toMatch(SLUG);
    expect(text).not.toContain('ordem_servico');
  });

  it('recurso de outro módulo: nome legível do mapa; desconhecido não vaza o nome técnico', () => {
    const texts = linkedAnonymizationResponseText([
      { resource: 'appointments', anonymized: 1 },
      { resource: 'modulo_futuro_x', anonymized: 3 },
      { resource: 'service_orders', anonymized: 0 },
    ]);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toBe('Agendamentos: 1 registro(s) anonimizado(s).');
    expect(texts[1]).toBe('Outros registros do sistema: 3 anonimizado(s).');
    for (const text of texts) expect(text).not.toMatch(SLUG);
  });
});
