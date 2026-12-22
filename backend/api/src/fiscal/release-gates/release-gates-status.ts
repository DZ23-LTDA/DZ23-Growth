/**
 * JUNCAO-R27-W1 (junção 4 da A5): o estado da trava para uma data e um contribuinte, em linguagem de tela. Só lê o arquivo de liberação;
 * não abre nada. "Aberto" aqui quer dizer que existe liberação para o modelo: preço, emissor e condições são conferidos nota a nota,
 * na emissão (`assertReleased`).
 */
import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { TAXPAYER_LABEL, brDate, dayBefore } from './release-gates.js';

import type { DocumentKind } from '../providers/fiscal-provider.port.js';
import type { GateTaxpayer, ReleaseGates } from './release-gates.types.js';

export interface ReleaseStatusModel {
  model: DocumentKind;
  label: string;
  open: boolean;
  /** Os três são `null` quando o modelo está aberto. */
  gateId: string | null;
  message: string | null;
  nextStep: string | null;
}

export interface ReleaseStatus {
  on: string;
  /** Primeiro dia (data do fato) em que a trava vale. */
  startsOn: string;
  taxpayer: GateTaxpayer | null;
  state: 'liberada' | 'parcial' | 'travada';
  models: ReleaseStatusModel[];
  /** Resumo dos modelos travados e o que a pessoa faz; `null` = nada travado. */
  message: string | null;
  nextStep: string | null;
}

export function profileReleaseStatus(gates: ReleaseGates, taxpayer: GateTaxpayer | null, on: string): ReleaseStatus {
  const models = gates.models.map((model): ReleaseStatusModel => {
    const answer = gates.screen({ factDate: on, model, purpose: 'normal', taxpayer });
    return { model, label: FISCAL_MODEL_INFO[model].label, open: answer.open,
      gateId: answer.open ? null : answer.gateId, message: answer.open ? null : answer.message, nextStep: answer.open ? null : answer.nextStep };
  });
  const closed = models.filter((item) => !item.open);
  const which = closed.length === models.length ? 'nenhum documento fiscal' : closed.map((item) => item.label).join(', ');
  const who = taxpayer ? TAXPAYER_LABEL[taxpayer] : 'o regime tributário cadastrado neste estabelecimento';
  return {
    on, startsOn: gates.startsOn, taxpayer, state: closed.length === 0 ? 'liberada' : closed.length === models.length ? 'travada' : 'parcial', models,
    message: closed.length === 0 ? null
      : `Com data a partir de ${brDate(gates.startsOn)}, ainda não ${closed.length === 1 || closed.length === models.length ? 'sai' : 'saem'} pelo DZ23 para ${who}: ${which}. `
        + 'Se você tentar emitir, o DZ23 recusa antes de usar um número da sua série e antes de enviar qualquer coisa à SEFAZ, e explica o motivo na tela.',
    nextStep: closed.length === 0 ? null
      : `Emita a nota por outro sistema autorizado e avise o seu contador. Notas com data até ${brDate(dayBefore(gates.startsOn))} continuam saindo normalmente pelo DZ23.`,
  };
}
