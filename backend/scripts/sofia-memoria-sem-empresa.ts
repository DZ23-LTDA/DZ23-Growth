/**
 * SEG-13: esquece os itens da memória da Sofia gravados antes da etiqueta de empresa (ninguém mais os lê).
 *
 *   npm run sofia:memoria-sem-empresa              só conta
 *   npm run sofia:memoria-sem-empresa -- --apply   apaga
 *
 * O aprendizado de conversas antigas se perde. Artigo da base volta com "Treinar Sofia" na tela dele.
 */
import { QdrantHttpClientAdapter, createQdrantMemoryConfig } from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';

const apply = process.argv.includes('--apply');
const adapter = new QdrantHttpClientAdapter(createQdrantMemoryConfig(ConfigService.fromEnv(process.env).env));
const found = await adapter.forgetUnowned(apply);

console.log(JSON.stringify({ apagado: apply, total: found.reduce((sum, item) => sum + item.count, 0), colecoes: found.length }));
