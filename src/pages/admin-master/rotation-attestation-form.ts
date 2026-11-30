import type { PlatformSecretRotationAttestationInput } from "@/types/platform-admin";

export type RotationAttestationForm = Omit<PlatformSecretRotationAttestationInput, "rotatedAt" | "expiresAt"> & {
  rotatedAt: string;
  expiresAt: string;
};

export function emptyRotationAttestationForm(): RotationAttestationForm {
  return {
    rotatedAt: "",
    expiresAt: "",
    evidenceRef: "",
    evidenceSha256: "",
    revocationEvidenceRef: "",
    revocationEvidenceSha256: "",
    validationState: "operator_attested",
    validationEvidenceRef: "",
    validationEvidenceSha256: "",
  };
}

export function parseRotationAttestationForm(form: RotationAttestationForm):
  | { ok: true; value: PlatformSecretRotationAttestationInput }
  | { ok: false; message: string } {
  const rotatedAt = new Date(form.rotatedAt);
  const expiresAt = new Date(form.expiresAt);
  if (!form.rotatedAt || !form.expiresAt || !Number.isFinite(rotatedAt.getTime()) || !Number.isFinite(expiresAt.getTime())) return { ok: false, message: "Informe datas válidas para rotação e validade." };
  const now = Date.now();
  if (rotatedAt.getTime() > now) return { ok: false, message: "A rotação não pode estar no futuro." };
  if (now - rotatedAt.getTime() > 90 * 24 * 60 * 60 * 1_000) return { ok: false, message: "A rotação precisa ter ocorrido nos últimos 90 dias." };
  if (expiresAt <= rotatedAt) return { ok: false, message: "A validade precisa ser posterior à rotação." };
  if (expiresAt.getTime() - now > 90 * 24 * 60 * 60 * 1_000) return { ok: false, message: "A validade máxima da evidência é de 90 dias." };
  const refs = [form.evidenceRef, form.revocationEvidenceRef, form.validationEvidenceRef].map((value) => value.trim());
  if (refs.some((value) => !isSafeRotationEvidenceRef(value))) return { ok: false, message: "Informe referências seguras sem credenciais, parâmetros ou fragmentos (HTTPS, audit, ticket, vault, S3 ou OCI)." };
  if (new Set(refs).size !== refs.length) return { ok: false, message: "Use uma referência diferente para cada evidência." };
  const hashes = [form.evidenceSha256, form.revocationEvidenceSha256, form.validationEvidenceSha256].map((value) => value.trim().toLowerCase());
  if (hashes.some((value) => !/^[0-9a-f]{64}$/u.test(value))) return { ok: false, message: "Cada evidência exige um hash SHA-256 com 64 caracteres hexadecimais." };
  if (new Set(hashes).size !== hashes.length) return { ok: false, message: "Cada evidência precisa ter um hash SHA-256 diferente." };
  return { ok: true, value: { rotatedAt: rotatedAt.toISOString(), expiresAt: expiresAt.toISOString(), evidenceRef: refs[0]!, evidenceSha256: hashes[0]!, revocationEvidenceRef: refs[1]!, revocationEvidenceSha256: hashes[1]!, validationState: form.validationState, validationEvidenceRef: refs[2]!, validationEvidenceSha256: hashes[2]! } };
}

function isSafeRotationEvidenceRef(value: string): boolean {
  if (value.length < 3 || value.length > 500) return false;
  try {
    const url = new URL(value);
    return new Set(["https:", "audit:", "ticket:", "vault:", "s3:", "oci:"]).has(url.protocol)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}
