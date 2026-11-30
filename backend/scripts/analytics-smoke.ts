/**
 * Prova de ingestão do analytics server-side.
 *
 * Existe por causa de um comportamento verificado em produção: a ingestão do
 * PostHog (`/batch/`) responde 200 `{"status":"Ok"}` mesmo para uma chave
 * completamente inválida. Um smoke que só olhasse o código HTTP diria "operante"
 * com o analytics inteiramente quebrado.
 *
 * Então este script separa o que é prova do que não é:
 *
 *   1. CREDENCIAL  — provável por `/decide/`, que autentica (401 se inválida).
 *   2. TRANSPORTE  — o lote foi aceito pelo endpoint de ingestão.
 *   3. PERSISTÊNCIA — exige credencial de LEITURA, que não está provisionada.
 *
 * Uso:  npm run analytics:smoke
 */
import { ConfigService } from '../api/src/config/config.service.js';
import { PostHogAnalyticsProvider, looksLikeIngestionKey } from '../api/src/analytics/index.js';

const config = ConfigService.fromEnv();
const key = config.get('POSTHOG_KEY');
const host = config.get('POSTHOG_HOST');
const projectId = config.get('POSTHOG_PROJECT_ID');

function linha(rotulo: string, valor: string): void {
  console.log(`  ${rotulo.padEnd(26)} ${valor}`);
}

async function main(): Promise<number> {
  console.log('\nPROVA DE INGESTÃO — ANALYTICS SERVER-SIDE\n');

  if (!key || !host) {
    linha('configuração', 'AUSENTE — provider noop, nada é enviado');
    return 1;
  }

  // O valor nunca é impresso: só o formato.
  linha('POSTHOG_HOST', host);
  linha('POSTHOG_PROJECT_ID', projectId ?? '(não definido)');
  linha('POSTHOG_KEY', `${key.slice(0, 4)}… (${key.length} caracteres)`);
  linha('formato da chave', looksLikeIngestionKey(key) ? 'chave de ingestão (phc_)' : 'NÃO é chave de ingestão');

  if (!looksLikeIngestionKey(key)) {
    console.log('\n  FALHA: a chave configurada não é de ingestão. Nada foi enviado.\n');
    return 1;
  }

  const provider = new PostHogAnalyticsProvider({ ingestionKey: key, host });

  console.log('\n1. CREDENCIAL');
  const credencial = await provider.verifyCredential();
  linha('/decide/', `HTTP ${credencial.status} → ${credencial.valid ? 'projeto vivo, chave aceita' : 'REJEITADA'}`);
  if (!credencial.valid) {
    console.log('\n  FALHA: a chave não autentica. Não faz sentido enviar evento.\n');
    return 1;
  }

  console.log('\n2. TRANSPORTE');
  const marcador = `homologacao_${process.env.ANALYTICS_SMOKE_ID ?? String(Date.now())}`;
  await provider.deliver([
    {
      name: 'login_succeeded',
      distinctId: `tenant_${marcador}`,
      properties: { funnel_stage: 'ativacao', effective_role: 'smoke_test', session_issued: false },
      dedupeKey: `smoke:${marcador}`,
      occurredAt: new Date(),
    },
  ]);
  linha('lote enviado', 'aceito pelo endpoint de ingestão');
  linha('distinct_id', `tenant_${marcador}`);
  linha('$insert_id', `smoke:${marcador}`);

  console.log('\n3. PERSISTÊNCIA');
  linha('verificação automática', 'NÃO DISPONÍVEL');
  console.log(`
  Ler eventos de volta exige uma chave PESSOAL do PostHog (prefixo phx_), com
  permissão de leitura no projeto ${projectId ?? '?'}. Só a chave de ingestão está
  provisionada, e ela não lê.

  Para fechar esta prova, uma das duas:
    a) provisionar POSTHOG_PERSONAL_API_KEY e consultar
       ${host}/api/projects/${projectId ?? '<id>'}/events/
    b) abrir o PostHog e localizar o evento pelo distinct_id acima
`);

  console.log('CONCLUSÃO: credencial e transporte comprovados; persistência pendente de leitura.\n');
  return 0;
}

main().then((code) => process.exit(code)).catch((error: unknown) => {
  console.error('\nFALHA:', error instanceof Error ? error.message : error, '\n');
  process.exit(1);
});
