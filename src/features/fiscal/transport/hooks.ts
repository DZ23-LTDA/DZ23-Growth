import { useMutation, useQuery } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { listAllParties } from "@/features/parties/lookups";
import { keepWithinCompany } from "@/features/keep-within-company";

import type { FiscalDocumentModel } from "../api";
import { useRefreshFiscalViews } from "../detail/hooks";
import { useFiscalCompanyId } from "../hooks";

import {
  addDocuments,
  addDriver,
  cancelDeliveryProof,
  closeMdfe,
  createDriver,
  createManifest,
  createTransportService,
  createVehicle,
  getCarrierSettings,
  getMdfeStatus,
  issueFromTransportOrigin,
  listAuthorizedNfe,
  listDrivers,
  listManifests,
  listOpenManifestAlerts,
  listOriginDocuments,
  listTransportDocuments,
  listTransportServices,
  listVehicles,
  previewAddDocuments,
  previewAddDriver,
  previewClose,
  previewManifestIssue,
  previewTransportTax,
  registerDeliveryProof,
  saveCarrierRntrc,
  updateDriver,
  updateManifest,
  updateTransportService,
  updateVehicle,
  type DeliveryProofInput,
  type DocumentsFields,
  type CloseFields,
  type TransportOrigin,
  type TransportServiceKind,
  type Vehicle,
} from "./api";
import { transportKeys } from "./keys";
import { documentsByOrigin, type OriginDocuments } from "./labels";

/** Prestações (todas ou de um tipo). Só quem vê as notas consulta; o servidor confere de novo. */
export function useTransportServices(kind: TransportServiceKind | undefined) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: transportKeys.services(companyId, kind),
    queryFn: () => listTransportServices({ kind }),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
  });
}

export function useManifests() {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: transportKeys.manifests(companyId), queryFn: listManifests, placeholderData: keepWithinCompany(companyId), retry: false });
}

/** Notas dos modelos (para ligar cada nota à prestação ou ao manifesto de origem). */
export function useTransportDocuments(models: readonly FiscalDocumentModel[], enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: transportKeys.documents(companyId, models),
    queryFn: () => listTransportDocuments(models),
    placeholderData: keepWithinCompany(companyId),
    enabled,
    retry: false,
  });
}

/** Situação do MDF-e (aberto, encerramento pedido ou encerrado) pela resposta do servidor. */
export function useMdfeStatus(documentId: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: transportKeys.mdfeStatus(companyId, documentId), queryFn: () => getMdfeStatus(documentId), enabled, retry: false });
}

export function useOpenManifestAlerts(enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: transportKeys.openAlerts(companyId), queryFn: listOpenManifestAlerts, enabled, retry: false });
}

export function useAuthorizedNfe(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: transportKeys.authorizedNfe(companyId), queryFn: listAuthorizedNfe, enabled, retry: false, staleTime: 60_000 });
}

export function useVehicles(options: { kind?: Vehicle["kind"]; active?: boolean; establishmentId?: string; enabled?: boolean } = {}) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: transportKeys.vehicles(companyId, options.kind, options.active, options.establishmentId),
    queryFn: () => listVehicles({
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.active === undefined ? {} : { active: options.active }),
      ...(options.establishmentId ? { establishmentId: options.establishmentId } : {}),
    }),
    enabled: options.enabled ?? true,
    retry: false,
  });
}

export function useDrivers(enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: transportKeys.drivers(companyId), queryFn: listDrivers, enabled, retry: false });
}

/** Pessoas do cadastro (clientes, fornecedores e transportadoras) para escolher remetente, destinatário e contratante. */
export function usePartyOptions(enabled = true) {
  const { can } = useAccess();
  // FIX-J2: cada papel tem o seu acesso (cliente → clientes; fornecedor e transportadora → fornecedores); só se pede o que a pessoa vê.
  const roles = [...(can("customers") ? ["customer" as const] : []), ...(can("suppliers") ? ["supplier" as const, "carrier" as const] : [])];
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: transportKeys.parties(companyId, roles),
    queryFn: async () => {
      const lists = await Promise.all(roles.map((role) => listAllParties(role)));
      const seen = new Map<string, { id: string; name: string }>();
      for (const party of lists.flat()) if (!seen.has(party.id)) seen.set(party.id, { id: party.id, name: party.name });
      return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    },
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * Prévia dos impostos do CT-e. É uma leitura (nada é gravado), mas vai por POST: por isso nunca é refeita sozinha — só quando a
 * pessoa pede (`nonce` novo) — e a chave de cache some assim que a tela fecha.
 */
export function useTransportTaxPreview(serviceId: string, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: transportKeys.taxPreview(companyId, serviceId, nonce),
    queryFn: () => previewTransportTax(serviceId),
    enabled: serviceId !== "",
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useManifestIssuePreview(manifestId: string, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: transportKeys.manifestPreview(companyId, manifestId, nonce),
    queryFn: () => previewManifestIssue(manifestId),
    enabled: manifestId !== "",
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/* ------------------------------------------------------------------------------------------------
 * Gravações: depois de gravar (ou falhar sem saber), as telas de notas e de transporte são lidas de novo.
 * ---------------------------------------------------------------------------------------------- */

export function useIssueTransport() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: { origin: TransportOrigin; type: string; establishmentId: string; previewHash: string; idempotencyKey: string }) =>
      issueFromTransportOrigin(input.origin, { type: input.type, establishmentId: input.establishmentId, previewHash: input.previewHash, idempotencyKey: input.idempotencyKey }),
    onSettled: refresh,
  });
}

/** Criar (sem `id`) ou alterar (com `id` e a versão lida): a prestação nunca é gravada por duas rotas diferentes. */
export type SaveTransportServiceInput =
  | { id?: undefined; body: Parameters<typeof createTransportService>[0] }
  | { id: string; body: Parameters<typeof updateTransportService>[1] };

export function useSaveTransportService() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: SaveTransportServiceInput) => (input.id === undefined ? createTransportService(input.body) : updateTransportService(input.id, input.body)),
    onSettled: refresh,
  });
}

export type SaveManifestInput =
  | { id?: undefined; body: Parameters<typeof createManifest>[0] }
  | { id: string; body: Parameters<typeof updateManifest>[1] };

export function useSaveManifest() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: SaveManifestInput) => (input.id === undefined ? createManifest(input.body) : updateManifest(input.id, input.body)),
    onSettled: refresh,
  });
}

export function useCloseMdfe(documentId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: CloseFields & { previewHash: string; idempotencyKey: string }) => closeMdfe(documentId, input), onSettled: refresh });
}

export function useAddMdfeDriver(documentId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: { driverId: string; previewHash: string; idempotencyKey: string }) => addDriver(documentId, input), onSettled: refresh });
}

export function useAddMdfeDocuments(documentId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: DocumentsFields & { previewHash: string; idempotencyKey: string }) => addDocuments(documentId, input), onSettled: refresh });
}

export function useRegisterDeliveryProof(documentId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: DeliveryProofInput) => registerDeliveryProof(documentId, input), onSettled: refresh });
}

/** FIX-O9 (g): cancelar o comprovante de entrega (110181). */
export function useCancelDeliveryProof(documentId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (input: { proofProtocol: string; idempotencyKey: string }) => cancelDeliveryProof(documentId, input), onSettled: refresh });
}

export type SaveVehicleInput =
  | { id?: undefined; body: Parameters<typeof createVehicle>[0] }
  | { id: string; body: Parameters<typeof updateVehicle>[1] };

export function useSaveVehicle() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: SaveVehicleInput) => (input.id === undefined ? createVehicle(input.body) : updateVehicle(input.id, input.body)),
    onSettled: refresh,
  });
}

export type SaveDriverInput =
  | { id?: undefined; body: Parameters<typeof createDriver>[0] }
  | { id: string; body: Parameters<typeof updateDriver>[1] };

export function useSaveDriver() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: SaveDriverInput) => (input.id === undefined ? createDriver(input.body) : updateDriver(input.id, input.body)),
    onSettled: refresh,
  });
}

export { previewAddDocuments, previewAddDriver, previewClose };

/** FIX-O9 (e): RNTRC do transportador do estabelecimento. */
export function useCarrierSettings(establishmentId: string) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: transportKeys.carrier(companyId, establishmentId), queryFn: () => getCarrierSettings(establishmentId), retry: false });
}

export function useSaveCarrierRntrc(establishmentId: string) {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: (rntrc: string | null) => saveCarrierRntrc(establishmentId, rntrc), onSettled: refresh });
}

/**
 * FIX-O9 (f): a nota (viva e a última tentativa) de UMA operação de origem, pelo filtro do servidor (`originKind`/`originId`):
 * transporte, manifesto, DC-e, NFCom e NFGás não procuram mais entre as notas mais recentes.
 */
export function useOriginDocuments(origin: { kind: string; id: string }, options: { type?: FiscalDocumentModel; enabled?: boolean } = {}) {
  const companyId = useFiscalCompanyId();
  const enabled = options.enabled ?? true;
  return useQuery({
    queryKey: transportKeys.originDocuments(companyId, origin.kind, origin.id, options.type),
    queryFn: () => listOriginDocuments(origin, options.type),
    select: (documents): OriginDocuments => documentsByOrigin(documents).get(origin.id) ?? { live: null, last: null },
    placeholderData: keepWithinCompany(companyId),
    enabled: enabled && companyId !== "",
    retry: false,
  });
}
