import { randomBytes } from 'node:crypto';

/**
 * F5-B3 (limpeza de foto órfã da OS): o id do anexo (foto ou traço do aceite) passa a ser ordenado pelo tempo — formato UUID
 * v7: 48 bits de milissegundos do relógio INJETADO da OS + aleatório. O id vai no nome do objeto no armazenamento
 * (`service-orders/<inquilino>/<empresa>/<OS>/<anexo>-<sha256[0..16]>.<ext>`), então a rotina `limpeza-fotos-os` sabe a
 * idade de um objeto pelo próprio nome, sem marca nova no banco: objeto com mais de 24 h e SEM linha em
 * `service_order_attachments` é sobra de um envio que caiu entre gravar o objeto e gravar o anexo.
 *
 * O id continua um UUID válido (versão 7, variante RFC 9562) na coluna `uuid`; nada mais muda no anexo.
 */
export function serviceOrderAttachmentId(nowIso: string): string {
  const parsed = Date.parse(nowIso);
  // Relógio inválido nunca vira "objeto antigo" (a limpeza poderia apagar um envio em andamento): recusa.
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0xffffffffffff) throw new Error('SERVICE_ORDER_ATTACHMENT_CLOCK_INVALID');
  const ms = parsed;
  const time = ms.toString(16).padStart(12, '0');
  const random = randomBytes(10);
  const high = (random.readUInt16BE(0) & 0x0fff).toString(16).padStart(3, '0');
  const variant = (0x8000 | (random.readUInt16BE(2) & 0x3fff)).toString(16).padStart(4, '0');
  const tail = random.subarray(4, 10).toString('hex');
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${high}-${variant}-${tail}`;
}

const V7 = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Milissegundos gravados no id v7; `null` se o id não é v7 (anexo anterior à mudança: idade desconhecida). */
export function attachmentIdTimestamp(id: string): number | null {
  const match = V7.exec(id);
  if (!match) return null;
  return Number.parseInt(`${match[1]}${match[2]}`, 16);
}
