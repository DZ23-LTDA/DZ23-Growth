import { useState } from "react";

import { useBusinessDay, type BusinessDay } from "@/hooks/useBusinessDay";

import { monthStartOf } from "./format";

export interface ReformaPeriod {
  from: string;
  to: string;
  setFrom: (value: string) => void;
  setTo: (value: string) => void;
  day: BusinessDay;
  /**
   * Pode consultar: o fuso da empresa foi lido (período padrão do 1º do mês até hoje) ou a pessoa escolheu as duas datas.
   * Sem isso a consulta fica desligada (nunca vai com o período de Brasília por chute).
   */
  ready: boolean;
}

/**
 * FUSO-TELAS: período padrão do quadro de notas e do crédito por fornecedor, "do 1º do mês de hoje até hoje" no dia da EMPRESA.
 * Enquanto a pessoa não mexe, o período acompanha a virada do dia e do mês; a data que ela escolheu fica como ela deixou.
 */
export function useReformaPeriod(): ReformaPeriod {
  const day = useBusinessDay();
  const [chosenFrom, setFrom] = useState<string | null>(null);
  const [chosenTo, setTo] = useState<string | null>(null);
  const from = chosenFrom ?? monthStartOf(day.today);
  const to = chosenTo ?? day.today;
  return { from, to, setFrom, setTo, day, ready: day.state === "ready" || (chosenFrom !== null && chosenTo !== null) };
}