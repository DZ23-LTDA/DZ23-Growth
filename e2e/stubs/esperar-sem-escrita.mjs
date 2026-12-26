// Antes de um `worker:fiscal -- --once` de teste: espera o Postgres não ter transação de escrita aberta.
//
// As rotinas que leem o log contábil por cursor (emissão automática e conferência da liquidação) só andam até o "limite seguro"
// (`backend/api/src/accounting-events/event-cursor.ts`): com uma escrita aberta em QUALQUER banco do mesmo Postgres, a rodada
// termina sem passar do evento. No ar o worker fica de pé e a rodada seguinte passa; no `--once` não há rodada seguinte, e o
// teste falharia por causa de outra pessoa usando o mesmo Postgres. A espera tem prazo e não roda a rotina de novo.

const SEM_ESCRITA_ABERTA = 'SELECT pg_snapshot_xmin(s)::text = pg_snapshot_xmax(s)::text AS livre FROM (SELECT pg_current_snapshot() AS s) AS retrato';

export async function esperarSemEscritaAberta({ Client, connectionString, prazoMs = 60_000, intervaloMs = 100 }) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const fim = Date.now() + prazoMs;
    for (;;) {
      // O retrato só conta uma escrita aberta se alguma transação nascida depois dela já terminou: esta termina na hora.
      await client.query('SELECT pg_current_xact_id()');
      const { rows } = await client.query(SEM_ESCRITA_ABERTA);
      if (rows[0].livre) return;
      if (Date.now() >= fim) {
        throw new Error(`A rotina não foi rodada: o Postgres ficou ${Math.round(prazoMs / 1000)} s com uma transação de escrita aberta (em qualquer banco do servidor). `
          + 'Veja em pg_stat_activity quem está com backend_xid e rode o teste de novo.');
      }
      await new Promise((resolve) => setTimeout(resolve, intervaloMs));
    }
  } finally {
    await client.end();
  }
}
