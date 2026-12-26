/**
 * F3-I7 — régua de cobrança: palavras da tela, conferência igual à do servidor (E7) e a PRÉVIA dos textos com dados
 * de exemplo. A prévia nunca leva CPF nem CNPJ: o exemplo não tem documento e qualquer sequência com cara de
 * documento (no nome da empresa, por exemplo) é cortada, como o servidor faz antes de enviar.
 */
import type { ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { brl } from "@/features/finance/format";

import { DUNNING_CHANNELS, DUNNING_TEMPLATE_KEYS, type DunningChannel, type DunningPolicy, type DunningStep, type DunningTemplateKey } from "./api";

export const CHANNEL_LABELS: Record<DunningChannel, string> = { email: "E-mail", sms: "SMS", whatsapp: "WhatsApp" };

export const TEMPLATE_LABELS: Record<DunningTemplateKey, string> = {
  lembrete_antes: "Lembrete antes do vencimento",
  vence_hoje: "Vence hoje",
  atraso_leve: "Atraso leve (aviso educado)",
  atraso_medio: "Atraso médio (oferece ajuda)",
  atraso_final: "Atraso longo (propõe combinar)",
};

export const WINDOW_MIN = "08:00";
export const WINDOW_MAX = "20:00";
export const MAX_STEPS = 10;
export const WHATSAPP_OPT_OUT = "Para não receber mais estes lembretes, responda SAIR.";

/** "3 dias antes do vencimento", "No dia do vencimento", "5 dias depois do vencimento". */
export function offsetPhrase(offsetDays: number): string {
  if (offsetDays === 0) return "No dia do vencimento";
  const days = Math.abs(offsetDays);
  const unit = days === 1 ? "1 dia" : `${days} dias`;
  return offsetDays < 0 ? `${unit} antes do vencimento` : `${unit} depois do vencimento`;
}

export interface StepDraft {
  key: string;
  /** Texto do campo: negativo = antes do vencimento. */
  offsetText: string;
  channels: DunningChannel[];
  templateKey: DunningTemplateKey;
  attachCharge: boolean;
}

export interface PolicyDraft {
  active: boolean;
  quietStart: string;
  quietEnd: string;
  allowSunday: boolean;
  whatsappTemplateName: string;
  whatsappTemplateLanguage: string;
  steps: StepDraft[];
}

let counter = 0;
export const newStepKey = (): string => `passo-${++counter}`;

export function draftFromPolicy(policy: DunningPolicy): PolicyDraft {
  return {
    active: policy.active,
    quietStart: policy.quietStart,
    quietEnd: policy.quietEnd,
    allowSunday: policy.allowSunday,
    whatsappTemplateName: policy.whatsappTemplateName ?? "",
    whatsappTemplateLanguage: policy.whatsappTemplateLanguage,
    steps: [...policy.steps]
      .sort((a, b) => a.offsetDays - b.offsetDays)
      .map((step) => ({ key: newStepKey(), offsetText: String(step.offsetDays), channels: [...step.channels], templateKey: step.templateKey, attachCharge: step.attachCharge })),
  };
}

export interface DunningCheck {
  steps: Map<string, string[]>;
  general: string[];
  /** Avisos que não impedem de salvar. */
  warnings: string[];
  /** Pronto para enviar ao servidor; `null` quando há erro. */
  policy: DunningPolicy | null;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;
const minutes = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const parseOffset = (text: string): number | null => (/^-?\d{1,3}$/u.test(text.trim()) ? Number(text.trim()) : null);

export function checkDunning(draft: PolicyDraft): DunningCheck {
  const steps = new Map<string, string[]>();
  const general: string[] = [];
  const warnings: string[] = [];
  const add = (key: string, message: string) => steps.set(key, [...(steps.get(key) ?? []), message]);

  if (!TIME.test(draft.quietStart) || !TIME.test(draft.quietEnd)) general.push("Informe o horário de início e de fim.");
  else {
    if (minutes(draft.quietStart) < minutes(WINDOW_MIN) || minutes(draft.quietEnd) > minutes(WINDOW_MAX)) general.push(`O horário de envio vai de ${WINDOW_MIN} às ${WINDOW_MAX}: a lei do consumidor não deixa cobrar fora dele.`);
    if (minutes(draft.quietStart) >= minutes(draft.quietEnd)) general.push("O horário de início tem de ser antes do fim.");
  }
  const whatsappName = draft.whatsappTemplateName.trim();
  if (whatsappName !== "" && !/^[a-z0-9_]{1,512}$/u.test(whatsappName)) general.push("O nome do modelo do WhatsApp usa só letras minúsculas, números e sublinhado (_).");
  if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(draft.whatsappTemplateLanguage.trim())) general.push("Idioma do modelo do WhatsApp inválido. Exemplo: pt_BR.");
  if (draft.steps.length === 0) general.push("A régua precisa de pelo menos um passo.");
  if (draft.steps.length > MAX_STEPS) general.push(`No máximo ${MAX_STEPS} passos.`);

  const seen = new Map<number, string>();
  for (const step of draft.steps) {
    const offset = parseOffset(step.offsetText);
    if (offset === null || offset < -30 || offset > 120) add(step.key, "Use um número de dias de −30 (antes) a 120 (depois). Zero é o dia do vencimento.");
    else if (seen.has(offset)) add(step.key, `Já existe um passo para ${offsetPhrase(offset).toLowerCase()}. Cada dia só pode ter um passo.`);
    else seen.set(offset, step.key);
    if (step.channels.length === 0) add(step.key, "Escolha pelo menos um canal.");
  }
  if (draft.steps.some((s) => s.channels.includes("whatsapp")) && whatsappName === "") {
    warnings.push("Há passos com WhatsApp, mas falta o nome do modelo aprovado na Meta. Sem ele o WhatsApp é pulado.");
  }

  const clean = steps.size === 0 && general.length === 0;
  const policy: DunningPolicy | null = clean
    ? {
        active: draft.active,
        quietStart: draft.quietStart,
        quietEnd: draft.quietEnd,
        allowSunday: draft.allowSunday,
        whatsappTemplateName: whatsappName === "" ? null : whatsappName,
        whatsappTemplateLanguage: draft.whatsappTemplateLanguage.trim(),
        steps: [...draft.steps]
          .map((s): DunningStep => ({ offsetDays: parseOffset(s.offsetText)!, channels: DUNNING_CHANNELS.filter((c) => s.channels.includes(c)), templateKey: s.templateKey, attachCharge: s.attachCharge }))
          .sort((a, b) => a.offsetDays - b.offsetDays),
      }
    : null;
  return { steps, general, warnings, policy };
}

/** Passos que o servidor teria de cancelar: estavam gravados e saíram (mensagens que ainda não foram enviadas). */
export function removedOffsets(saved: readonly DunningStep[], next: readonly DunningStep[]): number[] {
  const kept = new Set(next.map((s) => s.offsetDays));
  return saved.map((s) => s.offsetDays).filter((offset) => !kept.has(offset)).sort((a, b) => a - b);
}

const stepsKey = (steps: readonly StepDraft[]) => JSON.stringify(steps.map(({ key: _key, ...step }) => step));

/** FIX-REV-E: a régua mudou no meio. O que a pessoa mexeu fica; o que ela não mexeu passa a ser o que vale agora. */
export function rebaseDraft(draft: PolicyDraft, opened: DunningPolicy, current: DunningPolicy): PolicyDraft {
  const before = draftFromPolicy(opened);
  const now = draftFromPolicy(current);
  const pick = <K extends keyof PolicyDraft>(key: K): PolicyDraft[K] => (draft[key] === before[key] ? now[key] : draft[key]);
  return {
    active: pick("active"),
    quietStart: pick("quietStart"),
    quietEnd: pick("quietEnd"),
    allowSunday: pick("allowSunday"),
    whatsappTemplateName: pick("whatsappTemplateName"),
    whatsappTemplateLanguage: pick("whatsappTemplateLanguage"),
    steps: stepsKey(draft.steps) === stepsKey(before.steps) ? now.steps : draft.steps,
  };
}

/** O que muda na régua de AGORA se a pessoa salvar o que está na tela. */
export function dunningDifferences(current: DunningPolicy, draft: PolicyDraft): ChangedRow[] {
  const now = draftFromPolicy(current);
  const yesNo = (value: boolean) => (value ? "sim" : "não");
  const steps = (list: readonly StepDraft[]) => list.map((step) => {
    const offset = parseOffset(step.offsetText);
    return `${offset === null ? "dia a informar" : offsetPhrase(offset).toLowerCase()}, ${step.channels.map((channel) => CHANNEL_LABELS[channel]).join(" e ") || "sem canal"}, ${TEMPLATE_LABELS[step.templateKey]}${step.attachCharge ? "" : ", sem link"}`;
  }).join("; ");
  const fields: Array<[string, (value: PolicyDraft) => string]> = [
    ["Régua ligada", (value) => yesNo(value.active)],
    ["Começa a enviar às", (value) => value.quietStart || "em branco"],
    ["Para de enviar às", (value) => value.quietEnd || "em branco"],
    ["Envia aos domingos", (value) => yesNo(value.allowSunday)],
    ["Passos", (value) => steps(value.steps)],
    ["Modelo do WhatsApp", (value) => value.whatsappTemplateName.trim() || "em branco"],
    ["Idioma do modelo", (value) => value.whatsappTemplateLanguage.trim() || "em branco"],
  ];
  return fields.map(([label, read]) => ({ label, now: read(now), typed: read(draft) })).filter((row) => row.now !== row.typed);
}

/* ------------------------------------------------------------------------------------------------
 * Prévia
 * ---------------------------------------------------------------------------------------------- */

export const SAMPLE = { firstName: "Maria", amountCents: 35_000, dueDate: "10/12/2026", link: "[link da cobrança]" } as const;

const asciiOf = (text: string): string => text.normalize("NFD").replace(/[̀-ͯ]/gu, "");

/** Tira CPF e CNPJ (com ou sem máscara) e qualquer sequência longa de dígitos; datas e valores ficam. */
export function stripDocuments(text: string): string {
  return text
    .replace(/\b[0-9A-Z]{2}\.[0-9A-Z]{3}\.[0-9A-Z]{3}\/[0-9A-Z]{4}-\d{2}\b/gu, "")
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/gu, "")
    .replace(/\d{9,}/gu, "")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

interface Parts { subject: string; lead: string; help?: string; sms: string }

function parts(key: DunningTemplateKey, company: string, amount: string, days: number): Parts {
  const s = SAMPLE;
  const late = days === 1 ? "1 dia" : `${days} dias`;
  switch (key) {
    case "lembrete_antes":
      return { subject: `Lembrete de pagamento — ${company}`, lead: `Passando para lembrar que o pagamento de ${amount} para ${company} vence em ${s.dueDate}.`, sms: `${company}: Ola, ${s.firstName}. Lembrete: ${amount} vence em ${s.dueDate}.` };
    case "vence_hoje":
      return { subject: `Seu pagamento vence hoje — ${company}`, lead: `O pagamento de ${amount} para ${company} vence hoje (${s.dueDate}).`, sms: `${company}: Ola, ${s.firstName}. ${amount} vence hoje (${s.dueDate}).` };
    case "atraso_leve":
      return { subject: `Pagamento em aberto — ${company}`, lead: `Notamos que o pagamento de ${amount} para ${company}, com vencimento em ${s.dueDate}, ainda está em aberto.`, help: "Se precisar de ajuda ou de outra forma de pagamento, é só responder.", sms: `${company}: Ola, ${s.firstName}. ${amount} de ${s.dueDate} esta em aberto.` };
    case "atraso_medio":
      return { subject: `Podemos ajudar com o seu pagamento? — ${company}`, lead: `O pagamento de ${amount} para ${company}, com vencimento em ${s.dueDate}, está em aberto há ${late}.`, help: "Podemos ajudar a encontrar a melhor forma de pagar: é só responder.", sms: `${company}: Ola, ${s.firstName}. ${amount} de ${s.dueDate} segue em aberto. Podemos ajudar?` };
    case "atraso_final":
      return { subject: `Vamos combinar o seu pagamento? — ${company}`, lead: `Ainda consta em aberto o pagamento de ${amount} para ${company}, com vencimento em ${s.dueDate}.`, help: "Fale com a gente para combinarmos a melhor solução para você.", sms: `${company}: Ola, ${s.firstName}. ${amount} de ${s.dueDate} segue em aberto. Fale com a gente.` };
  }
}

export interface Preview {
  channel: DunningChannel;
  /** E-mail: assunto. */
  subject?: string;
  body: string;
  /** WhatsApp: o que preenche cada {{n}} do modelo aprovado. */
  params?: Array<{ slot: string; meaning: string; value: string }>;
}

/** Texto de exemplo do passo no canal (mesmos modelos do servidor, com a Maria, R$ 350,00 e a empresa). */
export function previewMessage(step: Pick<DunningStep, "offsetDays" | "templateKey" | "attachCharge">, channel: DunningChannel, companyName: string): Preview {
  const company = stripDocuments(companyName.trim()) || "Sua empresa";
  const amount = brl(SAMPLE.amountCents);
  const lateDays = Math.max(0, step.offsetDays);
  const p = parts(step.templateKey, company, amount, lateDays);
  const link = step.attachCharge ? SAMPLE.link : null;
  if (channel === "email") {
    const lines = [`Olá, ${SAMPLE.firstName}!`, "", p.lead];
    if (link) lines.push("", `Para pagar, acesse: ${link}`);
    if (p.help) lines.push("", p.help);
    lines.push("", "Se já pagou, desconsidere esta mensagem.", "", "Obrigado,", company);
    return { channel, subject: p.subject, body: stripDocuments(lines.join("\n")).replace(/\n{3,}/gu, "\n\n") };
  }
  if (channel === "sms") {
    const text = [asciiOf(p.sms), link ?? "", "Se ja pagou, desconsidere.", "Sair: [link para sair]"].filter(Boolean).join(" ");
    return { channel, body: stripDocuments(text) };
  }
  return {
    channel,
    body: `Este canal usa o modelo aprovado na Meta; o DZ23 só preenche os campos. O texto do modelo deve terminar com “${WHATSAPP_OPT_OUT}”`,
    params: [
      { slot: "{{1}}", meaning: "Nome", value: SAMPLE.firstName },
      { slot: "{{2}}", meaning: "Empresa", value: company },
      { slot: "{{3}}", meaning: "Valor", value: amount },
      { slot: "{{4}}", meaning: "Vencimento", value: SAMPLE.dueDate },
      { slot: "{{5}}", meaning: "Link da cobrança", value: link ?? "-" },
    ],
  };
}

export { DUNNING_TEMPLATE_KEYS };
