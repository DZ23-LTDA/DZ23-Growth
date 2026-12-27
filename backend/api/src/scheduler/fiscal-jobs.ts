/**
 * F4-D4: rotinas do worker fiscal (`worker:fiscal`). ARQUIVO DE JUNÇÃO a partir daqui: cada tarefa da F4 que cria uma
 * rotina entrega ao coordenador UMA linha (import + item na lista), por exemplo:
 *
 *   import { receivedDistributionFiscalJob } from '../fiscal/received/received-distribution.job.js';
 *   export const FISCAL_JOBS: readonly FiscalJob[] = [fiscalRecheckJob, receivedDistributionFiscalJob];
 *
 * Nome em kebab-case e único; `everyMs` entre 1 min e 31 dias. Nenhuma rotina emite, cancela ou manifesta por conta
 * própria (regra 6): rotina fiscal só consulta, captura ou alerta; a emissão automática (H2) só roda depois que o dono
 * a liga, com a autorização permanente gravada em cada nota.
 */
import { fiscalArchivePendingJob } from '../fiscal/archive/archive-pending.job.js';
import { certificateExpiryFiscalJob } from '../fiscal/certificates/certificate-expiry.job.js';
import { fiscalBatchExportJob, fiscalDeliveryJob } from '../fiscal/delivery/delivery.job.js';
import { correctionLetterRecheckFiscalJob } from '../fiscal/events/correction-letter-recheck.job.js';
import { eventSendsFiscalJob } from '../fiscal/events/event-sends.job.js';
import { numberVoidRecheckFiscalJob } from '../fiscal/events/void-numbers-recheck.job.js';
import { issuerWaitFiscalJob, prepareIssuerFiscalJob } from '../fiscal/issuer-account/prepare-issuer.job.js';
import { providerRequestRetentionFiscalJob } from '../fiscal/issuance/provider-request-retention.job.js';
import { fiscalRecheckJob } from '../fiscal/issuance/recheck.job.js';
import { openManifestsFiscalJob } from '../fiscal/manifest/open-manifests.job.js';
import { fiscalAutoIssueJob } from '../fiscal/origins/auto-issue.job.js';
import { manifestationDeadlinesFiscalJob } from '../fiscal/received/manifestation-deadlines.job.js';
import { receivedDistributionFiscalJob } from '../fiscal/received/received-distribution.job.js';
import { settlementLinkFiscalJob } from '../fiscal/settlement/settlement-wiring.js';

import type { FiscalJob } from './fiscal-worker.runtime.js';
import type { WorkerLoop } from './worker-loop.js';

// F4-D6 (junção feita na D5): `certificados-vencendo`, uma vez por dia de negócio a partir das 8h.
// F4-G1: `arquivo-fiscal-pendente` baixa o XML/PDF que faltou. F4-F1 (junção O4): `captura-recebidas` a cada 15 min.
// F4-F2 (junção O5): `prazos-manifestacao` (a cada hora): ciência automática só onde a dona ligou, alertas de prazo e XML do evento.
// F4-M3 (junção O5): manifestos-abertos (a cada 15 min): reenvia eventos do MDF-e sem prova e grava o alerta de manifesto aberto.
// F4-G2 (junção O6): `envio-fiscal` (envio automático só onde a dona ligou) e `exportacao-fiscal-lote` (pacote do mês).
// Correções da auditoria: `inutilizacao-pendente` e `carta-correcao-pendente` (a cada 10 min) consultam o emissor antes de qualquer reenvio.
// F4-H2: `emissao-automatica` (a cada 2 min): emite SÓ onde o dono ligou, com a autorização permanente gravada em cada nota.
// F4-H5: `corpo-envio-vencido` (uma vez por dia, de madrugada): apaga o corpo cifrado da 1ª transmissão guardado há mais de 30 dias (LGPD).
// F4-H4: `conferencia-liquidacao` (a cada 10 min): recalcula o vínculo nota × liquidação pelo cursor `fiscal-liquidacao` (nunca grava no financeiro).
// F7-FILA-EXTERNA: `eventos-de-nota` (a cada minuto): cancelamento, carta, inutilização e manifestação que alguém confirmou e ficaram na fila.
// F7-ON-AUTO: `preparar-emissor` e `emissor-em-espera` (a cada minuto): criam a conta da empresa no emissor próprio, guardam a chave cifrada e avisam
// quem espera há mais de 1 hora. Não emitem nada. No programa contínuo rodam em laço próprio (`fiscal.main.ts`).
export const ISSUER_JOBS: readonly FiscalJob[] = [prepareIssuerFiscalJob, issuerWaitFiscalJob];
export const FISCAL_JOBS: readonly FiscalJob[] = [
  fiscalRecheckJob, certificateExpiryFiscalJob, fiscalArchivePendingJob, receivedDistributionFiscalJob, manifestationDeadlinesFiscalJob,
  openManifestsFiscalJob, fiscalDeliveryJob, fiscalBatchExportJob, numberVoidRecheckFiscalJob, correctionLetterRecheckFiscalJob,
  fiscalAutoIssueJob, settlementLinkFiscalJob, providerRequestRetentionFiscalJob, eventSendsFiscalJob, ...ISSUER_JOBS,
];
/** Os laços do programa contínuo. */
export const FISCAL_LOOPS: ReadonlyArray<WorkerLoop<FiscalJob>> = [
  { name: 'fiscal', jobs: FISCAL_JOBS.filter((job) => !ISSUER_JOBS.includes(job)), overlap: true },
  { name: 'emissor', jobs: ISSUER_JOBS, overlap: false },
];
