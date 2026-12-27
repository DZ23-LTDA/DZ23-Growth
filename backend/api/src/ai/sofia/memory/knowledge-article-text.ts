import { redactAiMemoryContent } from '../../memory/index.js';

import type { WorkspaceRecordData } from '../../../workspace-records/index.js';

/** SEG-13: texto de um artigo da base para a Sofia. O treino grava este texto; a leitura o refaz com o registro de hoje. */
export function knowledgeArticleText(article: WorkspaceRecordData): string {
  const tags = textList(article.tags);
  const modules = textList(article.modules);
  return redactAiMemoryContent([
    `Título: ${text(article.title)}`,
    `Categoria: ${text(article.category) || 'Geral'}`,
    ...(tags.length ? [`Tags: ${tags.join(', ')}`] : []),
    ...(modules.length ? [`Módulos: ${modules.join(', ')}`] : []),
    '',
    text(article.content),
  ].join('\n'));
}

/** A edição mexeu no que a Sofia lê ou em quem pode ler (a publicação)? Só então o treino antigo deixa de valer. */
export function knowledgeArticleChanged(before: WorkspaceRecordData, after: WorkspaceRecordData): boolean {
  return before.status !== after.status || knowledgeArticleText(before) !== knowledgeArticleText(after);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter((item) => item !== '').slice(0, 100) : [];
}
