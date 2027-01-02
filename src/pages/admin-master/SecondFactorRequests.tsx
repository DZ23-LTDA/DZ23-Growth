import { SecondFactorRequestList, type SecondFactorRequestSource } from "@/components/security/SecondFactorRequestList";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";

const repo = getPlatformAdminRepository();
const SOURCE: SecondFactorRequestSource = {
  queryKey: ["admin-master", "second-factor-requests"],
  list: () => repo.listSecondFactorRequests(),
  resolve: (id, resolution) => repo.resolveSecondFactorRequest(id, resolution),
};

export function SecondFactorRequests() {
  return (
    <SecondFactorRequestList
      source={SOURCE}
      intro="Estas pessoas perderam o aparelho ou não reconhecem a verificação ligada na própria conta. Confirme por outro meio quem está pedindo antes de desligar."
    />
  );
}
