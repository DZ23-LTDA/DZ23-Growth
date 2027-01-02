/**
 * `dhEmi` no fuso do estabelecimento (ISO 8601 com deslocamento, ONB-011), a partir do instante do cálculo. Sem relógio:
 * o instante vem de quem chama. Utilitário neutro do fiscal (origens de venda, CT-e e MDF-e usam o mesmo; F4-FIX-O7 item 5).
 */
export function dhEmiFor(instant: Date, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  const seconds = Math.floor(instant.getTime() / 1000) * 1000;
  const local = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offset = Math.round((local - seconds) / 60_000);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** O instante no mesmo deslocamento de um `dhEmi` já gravado. */
export function dhEmiAtSameOffset(dhEmi: string, instant: Date): string {
  const offset = /([+-])(\d{2}):(\d{2})$/u.exec(dhEmi);
  if (!offset) throw new TypeError('FISCAL_DH_EMI_INVALID');
  const minutes = (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1);
  return `${new Date(instant.getTime() + minutes * 60_000).toISOString().slice(0, 19)}${offset[0]}`;
}
