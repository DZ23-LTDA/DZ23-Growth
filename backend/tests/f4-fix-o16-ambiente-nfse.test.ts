import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FakeFiscalProvider, SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O16 (M-4 da revisão independente): a conferência de ambiente do resultado do envio comparava `outcome.environment` (o
 * adaptador preenche com o contexto da própria chamada) e o `tpAmb` da prova. A NFS-e municipal (número + código de verificação)
 * não tem `tpAmb`: sem ele, nada era conferido. Agora, sem `tpAmb`, vale o `ambiente` que o emissor DECLARA no corpo (o
 * open_notas_br v2 manda `ambiente` em todo documento): declarado diferente do ambiente da nota → situação incerta, nunca
 * autorizada. Sem `tpAmb` e sem `ambiente` declarado (a Focus, cujo host já é escolhido pelo ambiente), como antes. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o16m4' };

function setup() {
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const service = new FiscalIssuanceService({
    backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins(), composer, calculations: calculations(), providers: fakeResolver(provider, 'simulacao'),
    quota: fakeQuota(), clock: { now: () => new Date('2026-12-12T15:00:00.000Z') },
  });
  const actor: FiscalActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  let seq = 0;
  const issueNfse = async (raw: Record<string, unknown>) => {
    // NFS-e municipal: prova = número + código de verificação, SEM tpAmb (o leiaute não tem).
    provider.issueScript = (_reference, type) => ({
      ...authorizedOutcome(type), accessKey: undefined, protocol: undefined, number: '202600000001', verificationCode: 'SINT-VERIF-01',
      raw: { estado: 'autorizado', prova: { numero: '202600000001', codigoVerificacao: 'SINT-VERIF-01' }, marca: 'SINTETICO', ...raw },
    });
    return (await service.issue(actor, {
      origin: { kind: 'manual', id: `origem-o16-m4-${++seq}` }, type: 'nfse', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-o16-m4-${seq}-sintetico`,
    })).document;
  };
  return { issueNfse };
}

describe('FIX-O16 (M-4): ambiente declarado confere a NFS-e sem tpAmb', () => {
  it('emissor declara "producao" numa nota de simulação → situação incerta (nunca autorizada)', async () => {
    expect((await setup().issueNfse({ ambiente: 'producao' })).status).toBe('situacao_incerta');
    expect((await setup().issueNfse({ ambiente: 'homologacao' })).status).toBe('situacao_incerta');
  });

  // FIX-O18 (R1): `ambiente` PRESENTE mas fora do conjunto reconhecido não confere nada — falha fechada.
  it.each([['PRODUCAO'], ['prod'], [''], [null], [2], ['Simulacao']] as const)('ambiente declarado fora do conjunto (%j) → situação incerta', async (ambiente) => {
    expect((await setup().issueNfse({ ambiente })).status).toBe('situacao_incerta');
  });

  it('ambiente declarado igual ao da nota, ou não declarado: autorizada como antes', async () => {
    expect((await setup().issueNfse({ ambiente: 'simulacao' })).status).toBe('autorizada');
    expect((await setup().issueNfse({})).status).toBe('autorizada');
  });
});
