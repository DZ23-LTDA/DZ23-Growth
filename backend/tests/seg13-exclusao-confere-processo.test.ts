import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { ERASE_PATHS } from './helpers/caminhos-de-exclusao.js';

import type { ErasePath } from './helpers/caminhos-de-exclusao.js';

/*
 * R-SEG-19: vigia das exclusões. Todo ponto do servidor que apaga arquivo, memória da Sofia, conversa ou registro da empresa está aqui, com
 * os caminhos da matriz (seg13-processo-matriz) que o percorrem ou o motivo de não alcançar conversa de ninguém. Apareceu um ponto novo?
 * Confira o processo com `holdReached` (legal-hold-reach), ponha o caminho em ERASE_PATHS e só então atualize a conta.
 */
const ROOT = fileURLToPath(new URL('../api/src/', import.meta.url));
const ERASES = new RegExp([
  String.raw`\b(?:deleteObject|deleteWhere|deleteDocuments?|forgetMessageMemory|forgetRecordMemory|eraseConversations|eraseMessageBatch|erasePlaces|eraseSofiaRows)\(`,
  String.raw`\bassets\.remove\(`,
  String.raw`(?:\b(?:workspaceRecords|records)|\b(?:auditedRecordWritesFor|writes)\([^)]*\))\.(?:delete|update)(?:Many)?\(\{`,
  String.raw`\.(?:delete|update)\((?:inbox(?:Messages|Conversations|Contacts)|workspaceRecords|tenantAssets|sofia(?:HumanQueue|ConversationLog|ResponseEvaluations))\b`,
  String.raw`\b(?:UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?(?:inbox_(?:messages|conversations|contacts)|workspace_records|tenant_assets|sofia_(?:human_queue|conversation_log|response_evaluations))\b`,
].join('|'), 'giu');

interface Point { count: number; paths?: readonly ErasePath[]; reason?: string }
const FORGET: readonly ErasePath[] = ERASE_PATHS.filter((path) => !path.startsWith('api-'));
const POINTS: Record<string, Point> = {
  'agent-executions/builtin-agent-tools.ts': { count: 1, reason: 'desfaz a tarefa que a própria ação acabou de criar' },
  'ai/memory/qdrant/qdrant-client.adapter.ts': { count: 2, reason: 'contrato do índice da memória; quem chama está nesta lista' },
  'ai/memory/qdrant/qdrant-http-client.adapter.ts': { count: 4, reason: 'cliente do índice da memória; quem chama está nesta lista' },
  'ai/memory/qdrant/qdrant-memory.service.ts': { count: 7, reason: 'serviço da memória; quem chama está nesta lista' },
  'ai/sofia/enterprise/multimodal/media-registry.ts': { count: 1, reason: 'marca como guardado o arquivo que acabou de chegar; não tira nada' },
  'ai/sofia/enterprise/multimodal/storage-media.store.ts': { count: 1, reason: 'desfaz a gravação do arquivo cuja linha foi apagada enquanto ele chegava' },
  'ai/sofia/enterprise/sofia-enterprise.actions.ts': { count: 1, reason: 'acrescenta a mensagem nova à conversa do mesmo número; não tira nada' },
  'ai/sofia/memory/forget-record-memory.ts': { count: 5, paths: ['api-excluir-conversa', 'api-editar-conversa', 'conversa-caixa', 'conversa-registro'] },
  'assets/asset.service.ts': { count: 2, paths: ['api-excluir-arquivo', 'conversa-caixa', 'rotina-esquecer'] },
  'assets/drizzle-asset.repository.ts': { count: 2, paths: ['api-excluir-arquivo'] },
  'audit-trail/workspace-record-audit.ts': { count: 2, reason: 'repassa a escrita com a trilha; quem chama está nesta lista' },
  'automations/automation.service.ts': { count: 4, reason: 'só o registro da automação da empresa' },
  'composition/sofia/sofia-forget.executor.ts': { count: 5, paths: FORGET },
  'documents/document.service.ts': { count: 3, reason: 'arquivo provisório do envio e documento da empresa, que espera qualquer processo aberto (eraseDocumentUnlessHeld)' },
  'finance/ledger/titles.service.ts': { count: 1, reason: 'anexo de título, que confere o processo da pessoa, do título e da parcela (assertNoLegalHold)' },
  'fiscal/delivery/batch-export.service.ts': { count: 1, reason: 'pacote de notas gerado para baixar; as notas continuam' },
  'fiscal/events/returns/return.repository.ts': { count: 1, reason: 'conclui a tarefa da devolução guardada, criada pelo próprio sistema; não é conversa' },
  'fiscal/delivery/delivery.types.ts': { count: 1, reason: 'contrato do armazenamento' },
  'inbox/drizzle-inbox.repository.ts': { count: 1, reason: 'situação, fila e responsável da conversa; não tira conteúdo' },
  'omnichannel/drizzle-omnichannel.repository.ts': { count: 5, reason: 'não lidas e situação do envio; não tira conteúdo' },
  'omnichannel/number-changed.ts': { count: 10, reason: 'separa e desfaz a separação do histórico de quem tinha o número; não tira conteúdo, e o processo continua a guardá-lo. Ao desfazer, sai só o contato repetido, já sem conversa' },
  'onboarding-missions/demo-data.repository.ts': { count: 1, reason: 'só o registro marcado como exemplo pelo próprio sistema' },
  'operational-onboarding/operational-onboarding.repository.ts': { count: 2, reason: 'configuração inicial da empresa; não é conversa' },
  'plugins/public-assets.ts': { count: 1, paths: ['api-excluir-arquivo'] },
  'plugins/public-developer.ts': { count: 6, reason: 'só avisos e entregas da área do desenvolvedor' },
  'plugins/public-documents.ts': { count: 1, reason: 'documento da empresa, que espera qualquer processo aberto (eraseDocumentUnlessHeld)' },
  'plugins/public-workspace-records.ts': { count: 1, reason: 'marca o artigo como treinado; não tira conteúdo' },
  'pos/pos.repository.ts': { count: 1, reason: 'conclui a tarefa da venda; não tira conteúdo' },
  'privacy/retention/erasure-replay.ts': { count: 5, reason: 'depois de restaurar uma cópia, refaz só o que já tinha sido apagado antes por um caminho desta lista' },
  'privacy/subject-requests/erase-doubts.ts': { count: 2, paths: ['duvida-apagar'] },
  'privacy/subject-requests/erase-jobs.ts': { count: 3, paths: ['rotina-esquecer', 'rotina-titular', 'duvida-apagar'] },
  'privacy/subject-requests/party-conversations.eraser.ts': { count: 15, paths: ['titular-dono', 'titular-ligada', 'cliente-dono', 'cliente-ligada', 'conversa-caixa', 'conversa-registro', 'rotina-titular'] },
  'recurring-contracts/adjustment.service.ts': { count: 2, reason: 'atualiza a data, a orientação e o desfecho da tarefa de aviso do contrato, criada pelo próprio sistema; não é conversa' },
  'reports/export/export-jobs.ts': { count: 1, reason: 'planilha gerada para baixar; os dados continuam' },
  'reports/export/export.service.ts': { count: 4, reason: 'planilha gerada para baixar; os dados continuam' },
  'routes/pos/pos-advanced.handlers.ts': { count: 2, reason: 'venda suspensa do caixa; não é conversa' },
  'routes/workspace-records/workspace-records.handlers.ts': { count: 5, paths: ['api-excluir-conversa', 'api-editar-conversa'] },
  'service-orders/attachments/media-retention.job.ts': { count: 3, reason: 'foto de ordem de serviço vencida, que confere o processo na função do banco' },
  'service-orders/attachments/orphan-photos.job.ts': { count: 3, reason: 'foto que nunca chegou a entrar numa ordem de serviço' },
  'service-orders/orders/order.service.ts': { count: 1, reason: 'foto de ordem de serviço, com a troca de cliente conferida (assertNoLegalHold)' },
  'service-orders/service-order.types.ts': { count: 1, reason: 'contrato do armazenamento' },
  'storage/connection/s3-storage.adapter.ts': { count: 1, reason: 'cliente do armazenamento; quem chama está nesta lista' },
  'storage/objects/object-storage-client.ts': { count: 2, reason: 'contrato do armazenamento' },
  'storage/orphans/storage-orphans.ts': { count: 1, reason: 'arquivo sem dono, por comando de quem opera e com confirmação; empresa com processo aberto fica de fora' },
  'storage/storage.service.ts': { count: 2, reason: 'serviço do armazenamento; quem chama está nesta lista' },
  'workspace-records/workspace-records.repository.ts': { count: 9, paths: ['api-excluir-conversa', 'api-editar-conversa'] },
};

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(`${folder}${entry.name}/`) : entry.name.endsWith('.ts') ? [`${folder}${entry.name}`] : []));
}

it('toda exclusão do servidor está num caminho da matriz ou tem o motivo escrito', () => {
  const found = Object.fromEntries(sources(ROOT).flatMap((file) => {
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
    const count = [...code.matchAll(ERASES)].length;
    return count === 0 ? [] : [[file.slice(ROOT.length), count]];
  }).sort());
  expect(found).toEqual(Object.fromEntries(Object.entries(POINTS).map(([file, point]) => [file, point.count]).sort()));
});

it('o vigia vê o SQL escrito de qualquer jeito', () => {
  const written = ['UPDATE public.inbox_messages SET', 'update inbox_messages set', 'delete from inbox_contacts where', 'DELETE FROM  "public"."tenant_assets" WHERE', 'update only workspace_records set'];
  expect(written.filter((code) => code.match(ERASES) === null)).toEqual([]);
});

it('todo caminho da matriz passa por algum ponto da lista, e ponto sem caminho diz por quê', () => {
  const points = Object.entries(POINTS);
  expect(points.filter(([, point]) => !point.paths?.length && (point.reason ?? '').length < 15).map(([file]) => file)).toEqual([]);
  const walked = new Set(points.flatMap(([, point]) => point.paths ?? []));
  expect(ERASE_PATHS.filter((path) => !walked.has(path))).toEqual([]);
});

/** Só o alcance decide de quem é a conversa: nenhum outro arquivo do servidor consulta os telefones guardados do processo por conta própria. */
it('só o alcance, o apagamento e a consulta de processos leem os vínculos guardados no processo', () => {
  const readers = sources(ROOT).filter((file) => readFileSync(file, 'utf8').includes('privacy_legal_hold_links')).map((file) => file.slice(ROOT.length));
  expect(readers.sort()).toEqual(['privacy/subject-requests/legal-hold-reach.ts', 'privacy/subject-requests/party-conversations.finder.ts', 'privacy/subject-requests/subject-requests.repository.ts']);
});
