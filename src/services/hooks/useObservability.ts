import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useTenant } from '@/hooks/useTenant';
import { observabilityService } from '@/services/observability.service';
import type { IncidentSeverity } from '@/stores/monitoringStore';

const key = (companyId: string) => ['observability', companyId, 'incidents'] as const;
const integrationKey = (companyId: string) => ['observability', companyId, 'integrations'] as const;
const metricsKey = (companyId: string) => ['observability', companyId, 'metrics'] as const;
const sofiaKey = (companyId: string) => ['observability', companyId, 'sofia'] as const;

export function useSofiaObservability() {
  const { tenant } = useTenant();
  return useQuery({ queryKey: sofiaKey(tenant.company.id), queryFn: () => observabilityService.sofiaSnapshot() });
}

export function useObservabilityMetrics() {
  const { tenant } = useTenant();
  return useQuery({ queryKey: metricsKey(tenant.company.id), queryFn: () => observabilityService.latestMetrics() });
}

export function useIncidents() {
  const { tenant } = useTenant();
  return useQuery({ queryKey: key(tenant.company.id), queryFn: () => observabilityService.listIncidents() });
}

export function useOpenIncident() {
  const { tenant } = useTenant();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { service: string; severity: IncidentSeverity; message: string; source: string }) => observabilityService.openIncident(input),
    onSuccess: () => client.invalidateQueries({ queryKey: key(tenant.company.id) }),
  });
}

export function useResolveIncident() {
  const { tenant } = useTenant();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => observabilityService.resolveIncident(id),
    onSuccess: () => client.invalidateQueries({ queryKey: key(tenant.company.id) }),
  });
}

export function useObservabilityIntegrations() {
  const { tenant } = useTenant();
  return useQuery({ queryKey: integrationKey(tenant.company.id), queryFn: () => observabilityService.listIntegrations() });
}

export function useCreateObservabilityIntegration() {
  const { tenant } = useTenant();
  const client = useQueryClient();
  return useMutation({
    mutationFn: observabilityService.createIntegration,
    onSuccess: () => client.invalidateQueries({ queryKey: integrationKey(tenant.company.id) }),
  });
}

export function useToggleObservabilityIntegration() {
  const { tenant } = useTenant();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => observabilityService.setIntegrationEnabled(id, enabled),
    onSuccess: () => client.invalidateQueries({ queryKey: integrationKey(tenant.company.id) }),
  });
}

export function useRemoveObservabilityIntegration() {
  const { tenant } = useTenant();
  const client = useQueryClient();
  return useMutation({
    mutationFn: observabilityService.removeIntegration,
    onSuccess: () => client.invalidateQueries({ queryKey: integrationKey(tenant.company.id) }),
  });
}
