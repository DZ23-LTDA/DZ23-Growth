import { createContext, useContext } from "react";

/*
 * F0-E1: avisa aos filhos que já existe um marco <main> acima deles (o do AppShell). Telas que
 * também rodam sozinhas (o gate do Admin Master no host adm.*) usam isto para não abrir um segundo
 * <main> quando estão dentro do painel.
 */
export const MainLandmarkContext = createContext(false);

export function useInsideMainLandmark(): boolean {
  return useContext(MainLandmarkContext);
}
