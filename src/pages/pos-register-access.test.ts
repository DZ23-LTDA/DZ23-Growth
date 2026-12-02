import { describe, expect, it } from "vitest";

import { posRegisterAccess } from "./pos-register-access";

/*
 * F2-FIX13: os botões do caixa seguem a mesma regra do servidor (F1-FIX13): abrir caixa pede pos.create;
 * fechar e reabrir pedem pos.edit. Sem a permissão, o botão some (reabrir) ou fica desabilitado com o
 * motivo (abrir e fechar), em vez de o servidor responder 403 depois do clique.
 */
describe("posRegisterAccess", () => {
  const can = (granted: string[]) => (resource: string, action = "view") => granted.includes(`${resource}.${action}`);

  it("abrir = pos.create; fechar e reabrir = pos.edit", () => {
    expect(posRegisterAccess(can(["pos.view"]))).toEqual({ canOpen: false, canClose: false, canReopen: false });
    expect(posRegisterAccess(can(["pos.view", "pos.create"]))).toEqual({ canOpen: true, canClose: false, canReopen: false });
    expect(posRegisterAccess(can(["pos.view", "pos.edit"]))).toEqual({ canOpen: false, canClose: true, canReopen: true });
    expect(posRegisterAccess(can(["pos.create", "pos.edit"]))).toEqual({ canOpen: true, canClose: true, canReopen: true });
  });
});
