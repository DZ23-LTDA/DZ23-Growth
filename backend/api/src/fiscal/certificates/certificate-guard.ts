/**
 * F4-H2 (I5): guarda da emissão depois de remover o certificado A1. Se o ÚLTIMO certificado do estabelecimento foi removido
 * (e nenhum outro foi enviado depois), a emissão recusa ANTES de transmitir, com o MESMO erro de certificado ausente do
 * emissor (`CERTIFICADO_AUSENTE` do contrato v2: 422 FISCAL_PROVIDER_REJECTED, "envie o certificado em Configurações
 * fiscais"). Estabelecimento sem nenhum certificado registrado no DZ23 segue como antes (o emissor confere).
 * F4-FIX-O8 (item 7): com a remoção PEDIDA e não concluída, recusa também (`CERTIFICADO_REMOCAO_PENDENTE`, do próprio DZ23).
 *
 * Só embrulha `forIssue` (nova transmissão); consulta, cancelamento e eventos (`forDocument`) passam direto.
 */

import { OpenNotasV2Error } from '../providers/open-notas/v2/errors-v2.js';

import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { CertificateStore } from './certificate-metadata.repository.js';

type IssueResolver = {
  forIssue(scope: FiscalScope, input: { establishmentId: string } & Record<string, unknown>): Promise<unknown>;
  forDocument(...args: never[]): Promise<unknown>;
};

export function withCertificateRemovalGuard<R extends IssueResolver>(resolver: R, store: Pick<CertificateStore<unknown>, 'transaction' | 'certificateState'>): R {
  const guarded: IssueResolver = {
    forIssue: async (scope, input) => {
      const resolved = await resolver.forIssue(scope, input);
      const state = await store.transaction(scope, (tx) => store.certificateState(tx, scope, input.establishmentId));
      if (state === 'removed') throw new OpenNotasV2Error('CERTIFICADO_AUSENTE');
      // F4-FIX-O8 (item 7): remoção pedida e não concluída (o emissor pode já ter apagado o arquivo): falha fechada.
      if (state === 'removal_pending') throw new OpenNotasV2Error('CERTIFICADO_REMOCAO_PENDENTE');
      return resolved;
    },
    forDocument: (...args) => resolver.forDocument(...args),
  };
  return { ...resolver, ...guarded } as R;
}
