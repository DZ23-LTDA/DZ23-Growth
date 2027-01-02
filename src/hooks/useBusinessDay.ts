import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch, type SetStateAction } from "react";

import { useCompanyTimezone, useFinanceSettingsCompanyId } from "@/features/finance-settings/hooks";
import { FUSO_PADRAO, hojeNoFuso } from "@/lib/date-br";

import { isBusinessTimeZone, msUntilNextBusinessDay } from "../../backend/shared/src/business-date";

/**
 * FUSO-TELAS (R-F6-31): o "hoje" das telas é o dia da EMPRESA ativa, nunca o de Brasília por chute e nunca o do computador.
 *
 * Não cria outra regra de data: lê o fuso pelo `useCompanyTimezone` e calcula o dia por `hojeNoFuso` (`src/lib/date-br.ts`) e
 * `msUntilNextBusinessDay` (a função do servidor, `backend/shared/src/business-date.ts`).
 *
 * - `loading`/`error`: a tela NÃO tem dia. `today` e `todayNow()` valem "" — quem grava mostra o estado e deixa a pessoa escolher.
 * - Tela aberta desde ontem: um temporizador vira o dia na meia-noite DA EMPRESA; voltar para a aba (`focus`/`visibilitychange`)
 *   também refaz a conta, porque o navegador atrasa temporizador de aba em segundo plano e computador que dormiu.
 * - Trocar de empresa troca a chave da consulta: o dia da empresa anterior nunca aparece na nova.
 * - Sem empresa ativa (tela fora do provedor de empresa, só testes isolados) vale o padrão do produto, o mesmo do servidor para
 *   empresa sem fuso gravado.
 */
export type BusinessDayState = "ready" | "loading" | "error";

export interface BusinessDay {
  state: BusinessDayState;
  /** Fuso IANA da empresa; `null` enquanto carrega ou com erro. */
  timeZone: string | null;
  /** Dia da empresa (AAAA-MM-DD) na última renderização; "" sem fuso. Vira sozinho à meia-noite da empresa. */
  today: string;
  /** Dia da empresa lido do relógio NESTE instante; "" sem fuso. É o que vale na hora de gravar. */
  todayNow: () => string;
  /** Lê o fuso de novo (depois de erro). */
  retry: () => void;
}

/**
 * Quem grava espera: a data está vazia e o dia da empresa ainda vem vindo (internet lenta). Data digitada vale na hora; com
 * `error` não há o que esperar e a tela pede a data.
 */
export function awaitingDay(day: Pick<BusinessDay, "state">, value: string): boolean {
  return day.state === "loading" && value === "";
}

/**
 * `options.timeZone` (FUSO-TELAS, telas fiscais): o dia fiscal é o do ESTABELECIMENTO, que já vem na tela. Passando a chave
 * `timeZone` o hook NÃO lê o fuso da empresa: nome válido → pronto; ausente, vazio ou inválido → `error` (nada de chute).
 */
export function useBusinessDay(options?: { timeZone?: string | null }): BusinessDay {
  const companyId = useFinanceSettingsCompanyId();
  const override = options !== undefined && "timeZone" in options;
  const query = useCompanyTimezone(!override);
  const [, bump] = useReducer((count: number) => count + 1, 0);

  let state: BusinessDayState;
  let timeZone: string | null;
  if (override) {
    const given = options.timeZone;
    const known = typeof given === "string" && isBusinessTimeZone(given);
    state = known ? "ready" : "error";
    timeZone = known ? given : null;
  } else if (companyId === "") {
    state = "ready";
    timeZone = FUSO_PADRAO;
  } else if (query.isError) {
    state = "error";
    timeZone = null;
  } else if (query.isSuccess) {
    const known = typeof query.data === "string" && isBusinessTimeZone(query.data);
    state = known ? "ready" : "error";
    timeZone = known ? query.data : null;
  } else {
    state = "loading";
    timeZone = null;
  }

  useEffect(() => {
    if (timeZone === null) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { bump(); arm(); }, msUntilNextBusinessDay(new Date(), timeZone) + 250);
    };
    const refresh = () => { bump(); arm(); };
    const onVisible = () => { if (document.visibilityState !== "hidden") refresh(); };
    arm();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [timeZone]);

  const todayNow = useCallback(() => (timeZone === null ? "" : hojeNoFuso(timeZone, new Date())), [timeZone]);
  const refetch = query.refetch;
  const retry = useCallback(() => { if (!override) void refetch(); }, [refetch, override]);
  return { state, timeZone, today: todayNow(), todayNow, retry };
}

export interface BusinessDayField {
  /** O que a tela mostra: o dia que a pessoa escolheu ou, sem escolha, o dia da empresa ("" sem fuso). */
  value: string;
  /** A pessoa escolheu (ou apagou) o dia. */
  set: (value: string) => void;
  /** Volta a seguir o dia da empresa. */
  reset: () => void;
  touched: boolean;
  /** O valor para gravar, lido do relógio neste instante: sem escolha, o dia da empresa de agora. */
  current: () => string;
  day: BusinessDay;
}

/**
 * Campo de data único que segue o "hoje" da empresa enquanto a pessoa não mexe. Substitui `useState(() => hojeLocal())`.
 * Quem apaga o campo fica com o campo vazio (nada de devolver o dia sozinho). `options`: como em `useBusinessDay`.
 */
export function useBusinessDayField(options?: { timeZone?: string | null }): BusinessDayField {
  const day = useBusinessDay(options);
  const [chosen, setChosen] = useState<string | null>(null);
  const set = useCallback((value: string) => setChosen(value), [setChosen]);
  const reset = useCallback(() => setChosen(null), [setChosen]);
  const todayNow = day.todayNow;
  const current = useCallback(() => chosen ?? todayNow(), [chosen, todayNow]);
  return { value: chosen ?? day.today, set, reset, touched: chosen !== null, current, day };
}

/**
 * Formulário com vários campos de data que nascem com "hoje" (emissão, competência, vencimento…). Preenche os campos
 * ainda vazios quando o fuso chega e leva junto o campo que ainda está no dia anterior quando o dia vira. Campo que a pessoa
 * mudou ou apagou fica como está. `enabled: false` (edição de documento já gravado) nunca troca data nenhuma.
 */
export function useSeedDays<T extends object>(
  day: Pick<BusinessDay, "today">,
  setValues: Dispatch<SetStateAction<T>>,
  keys: readonly (keyof T)[],
  options: { enabled?: boolean } = {},
): void {
  const enabled = options.enabled ?? true;
  const seeded = useRef("");
  const keyList = useRef(keys);
  keyList.current = keys;
  const { today } = day;
  useEffect(() => {
    if (!enabled || today === "" || today === seeded.current) return;
    const previous = seeded.current;
    seeded.current = today;
    setValues((current) => {
      let next = current;
      for (const key of keyList.current) {
        if (current[key] === previous) next = { ...next, [key]: today };
      }
      return next;
    });
  }, [enabled, setValues, today]);
}
