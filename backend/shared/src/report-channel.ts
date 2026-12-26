import { reportValueLabel } from './report-value-labels.js';

/**
 * FUSO-3: nome do canal nos relatórios de venda. O servidor guarda, filtra e agrupa pelo código (`vendas`, `pdv`); a pessoa lê o nome, igual
 * na tela e no arquivo exportado. Canal de atendimento (WhatsApp, Chat) já chega como nome e passa direto.
 */
const CHANNEL_NAMES: Readonly<Record<string, string>> = Object.freeze({ vendas: 'Vendas', pdv: 'PDV (caixa)', todos: 'Vendas e PDV (caixa)' });

/** Texto de uma célula: o canal e as outras colunas de lista (`report-value-labels.ts`) saem pelo nome; o resto, como veio. */
export function reportTextLabel(columnKey: string, value: string): string {
  return columnKey === 'canal' && Object.hasOwn(CHANNEL_NAMES, value) ? CHANNEL_NAMES[value]! : reportValueLabel(columnKey, value) ?? value;
}