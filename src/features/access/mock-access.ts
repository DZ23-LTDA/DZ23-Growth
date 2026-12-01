import type { EffectiveAccess } from "../../../backend/shared/src/access-control";

/**
 * Modo mock (desenvolvimento sem servidor): não há quem calcule o acesso, então a pessoa entra como
 * dona da empresa de exemplo. Não é uma matriz de papel: é o mesmo "dono pode tudo" do servidor
 * (`isOwner`), para a tela de desenvolvimento não esconder nada. Com a API real isto nunca é usado.
 */
export function mockOwnerAccess(): EffectiveAccess {
  return {
    profileId: "mock:dono",
    profileName: "Dono",
    isOwner: true,
    grants: [],
    scopes: { bankAccountIds: "all", costCenterIds: "all" },
  };
}
