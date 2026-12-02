import { useLocation } from "react-router";

/** F2-G5 (testes) — mostra o endereço atual num `<output hidden>` para conferir navegação. */
export function G5LocationProbe() {
  const location = useLocation();
  return <output data-testid="endereco" hidden>{`${location.pathname}${location.search}`}</output>;
}
