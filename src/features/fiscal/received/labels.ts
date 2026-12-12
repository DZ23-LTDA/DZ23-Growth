/**
 * F4-I4 — textos e regras de exibição das notas recebidas. O servidor decide o que vale (estado, prazo com fonte, prévia); aqui só
 * se escolhe o que mostrar: o nome de cada manifestação, o destaque do prazo ("vence em 3 dias") e quais botões cabem em cada nota
 * (o servidor confere de novo em cada pedido). Nada aqui calcula imposto.
 */
import type { ManifestKind, ReceivedManifestationStatus, ReceivedNote, ReceivedProviderStatus } from "./api";

export const MANIFEST_TITLES: Record<ManifestKind, string> = {
  ciencia: "Ciência da operação",
  confirmacao: "Confirmação da operação",
  desconhecimento: "Desconhecimento da operação",
  nao_realizada: "Operação não realizada",
};

/** O que o botão da linha diz (o nome acessível ainda leva o emitente). */
export const MANIFEST_BUTTONS: Record<ManifestKind, string> = {
  ciencia: "Ciência",
  confirmacao: "Confirmar",
  desconhecimento: "Desconhecer",
  nao_realizada: "Operação não realizada",
};

/** O que o botão de confirmar do diálogo diz. */
export const MANIFEST_CONFIRM: Record<ManifestKind, string> = {
  ciencia: "Registrar ciência",
  confirmacao: "Confirmar a operação",
  desconhecimento: "Desconhecer a operação",
  nao_realizada: "Registrar operação não realizada",
};

export const MANIFESTATION_STATUS_LABELS: Record<ReceivedManifestationStatus, string> = {
  sem_manifestacao: "Sem manifestação",
  ciencia: "Ciência registrada",
  confirmacao: "Operação confirmada",
  desconhecimento: "Operação desconhecida",
  nao_realizada: "Operação não realizada",
};

export const PROVIDER_STATUS_LABELS: Record<ReceivedProviderStatus, string> = {
  autorizada: "Autorizada",
  cancelada: "Cancelada",
  denegada: "Denegada",
  desconhecida: "Situação desconhecida",
};

/** Só a ciência fica aberta: confirmar, desconhecer e "não realizada" encerram a manifestação (e não se desfazem). */
export const isConclusive = (kind: ManifestKind): boolean => kind !== "ciencia";

export type DeadlineTone = "danger" | "warning" | "neutral";

export interface DeadlineView {
  text: string;
  tone: DeadlineTone;
  /** Dias até o prazo (negativo = já passou). */
  days: number;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
/** Dias desde a época de uma data civil; `null` para data que não existe (FIX-O9 item 25: 31/02 não vira 03/03). */
const dayCount = (iso: string): number | null => {
  const match = ISO_DATE.exec(iso);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const instant = new Date(Date.UTC(year, month - 1, day));
  if (instant.getUTCFullYear() !== year || instant.getUTCMonth() !== month - 1 || instant.getUTCDate() !== day) return null;
  return instant.getTime() / 86_400_000;
};
const plural = (count: number): string => (count === 1 ? "1 dia" : `${count} dias`);

/** Data civil de hoje no fuso de São Paulo (o prazo da manifestação é uma data civil; o relógio da máquina não decide). */
export function todayCivil(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * "vence em 3 dias", "vence hoje", "prazo vencido há 2 dias": a distância entre a data de hoje e o prazo que o servidor gravou.
 * Até 3 dias é urgente, até 7 é atenção. `null` quando não há prazo (nada é inventado).
 */
export function deadlineView(deadline: string | null, today: string): DeadlineView | null {
  if (!deadline) return null;
  const end = dayCount(deadline);
  const start = dayCount(today);
  if (end === null || start === null) return null;
  const days = end - start;
  if (days < 0) return { text: `prazo vencido há ${plural(-days)}`, tone: "danger", days };
  if (days === 0) return { text: "vence hoje", tone: "danger", days };
  return { text: `vence em ${plural(days)}`, tone: days <= 3 ? "danger" : days <= 7 ? "warning" : "neutral", days };
}

/** O prazo só importa enquanto a manifestação conclusiva não foi feita (NF-e autorizada, sem manifestação ou só com ciência). */
export const awaitsConclusion = (note: ReceivedNote): boolean =>
  note.model === "nfe" && note.providerStatus === "autorizada"
  && (note.manifestationStatus === "sem_manifestacao" || note.manifestationStatus === "ciencia");

export interface NoteActions {
  /** As manifestações que cabem (o servidor confere a prévia de cada uma). */
  manifest: ManifestKind[];
  xml: boolean;
  payable: boolean;
  /** Importar os produtos da NF-e para o catálogo (uma vez por nota; o servidor lê o XML guardado). */
  importProducts: boolean;
}

/** Os botões que a nota recebida oferece, pelo estado que o servidor devolveu. A permissão de quem vê é conferida na lista. */
export function availableActions(note: ReceivedNote): NoteActions {
  const manifest: ManifestKind[] = [];
  if (awaitsConclusion(note)) {
    if (note.manifestationStatus === "sem_manifestacao") manifest.push("ciencia");
    manifest.push("confirmacao", "desconhecimento", "nao_realizada");
  }
  // R-F4-18: só simulação e produção geram efeito financeiro; a nota de homologação não vira conta a pagar.
  const payable = note.payableDocumentId === null
    && note.environment !== "homologacao"
    && note.providerStatus === "autorizada"
    && note.manifestationStatus !== "desconhecimento" && note.manifestationStatus !== "nao_realizada"
    && note.totalCents !== null && note.totalCents > 0;
  // Só NF-e autorizada, não recusada pelo destinatário e com o XML já guardado; uma importação por nota.
  // FIX-O10 (e): dado de teste (homologação) não entra no catálogo real; simulação e produção entram.
  const importProducts = note.productImportId === null
    && note.environment !== "homologacao"
    && note.model === "nfe"
    && note.providerStatus === "autorizada"
    && note.manifestationStatus !== "desconhecimento" && note.manifestationStatus !== "nao_realizada"
    && note.xmlDownloaded;
  return { manifest, xml: note.xmlDownloaded, payable, importProducts };
}

const SAO_PAULO_DATE = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });

/** Data de emissão (instante ISO) como a pessoa lê: dia/mês/ano no fuso de São Paulo. */
export function issuedOn(issuedAt: string | null): string {
  if (!issuedAt) return "—";
  const time = Date.parse(issuedAt);
  return Number.isNaN(time) ? "—" : SAO_PAULO_DATE.format(new Date(time));
}

/** CNPJ em 14 caracteres vira 11.222.333/0001-81; fora desse formato, como veio. */
export function cnpjText(value: string): string {
  return /^\d{14}$/u.test(value) ? value.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/u, "$1.$2.$3/$4-$5") : value;
}
