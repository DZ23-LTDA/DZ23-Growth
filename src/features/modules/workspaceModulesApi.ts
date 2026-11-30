import { useEffect, useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { runtime } from "@/config/runtime";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";
import {
  MODULES,
  defaultActiveModules,
  isKnownModuleId,
  useModulesStore,
  type ModuleSettings,
} from "@/stores/modulesStore";

const moduleStateRecordType = "module_state";

export type WorkspaceModuleState = {
  id: string;
  moduleId: string;
  enabled: boolean;
  settings: ModuleSettings;
  updatedAt?: string;
};

type ApiEnvelope<T> = {
  data?: T;
};

type WorkspaceRecordList<T> = {
  items?: T[];
  total?: number;
  page?: number;
  pageSize?: number;
};

type WorkspaceModuleRecord = {
  id?: string;
  moduleId?: unknown;
  enabled?: unknown;
  settings?: unknown;
  recordType?: unknown;
  updatedAt?: unknown;
};

type ModuleStatePatch = {
  enabled?: boolean;
  settings?: ModuleSettings;
};

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }
  return value as T;
}

export function defaultModuleActiveMap(): Record<string, boolean> {
  return defaultActiveModules();
}

export function normalizeWorkspaceModuleRecords(records: WorkspaceModuleRecord[]): WorkspaceModuleState[] {
  return records
    .filter((record) => record.recordType === moduleStateRecordType)
    .filter((record) => typeof record.id === "string" && typeof record.moduleId === "string")
    .filter((record) => isKnownModuleId(record.moduleId as string))
    .map((record) => ({
      id: record.id as string,
      moduleId: record.moduleId as string,
      enabled: record.enabled === true,
      settings: isPlainObject(record.settings) ? record.settings : {},
      ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
    }));
}

export function activeMapFromWorkspaceModules(records: WorkspaceModuleState[]): Record<string, boolean> {
  const next = defaultModuleActiveMap();
  const moduleById = new Map(MODULES.map((module) => [module.id, module]));

  for (const record of records) {
    const module = moduleById.get(record.moduleId);
    if (!module || module.isCore) continue;
    next[record.moduleId] = record.enabled;
  }

  return next;
}

export function selectEffectiveModuleActiveMap(
  useRestApi: boolean,
  localActiveMap: Record<string, boolean>,
  workspaceActiveMap: Record<string, boolean>,
): Record<string, boolean> {
  return useRestApi ? workspaceActiveMap : localActiveMap;
}

async function listWorkspaceModuleStates(): Promise<WorkspaceModuleState[]> {
  const result = await api.get<ApiEnvelope<WorkspaceRecordList<WorkspaceModuleRecord>>>("/api/modules", {
    retry: false,
    skipGlobalErrorHandler: true,
  });
  const list = unwrap(result);
  return normalizeWorkspaceModuleRecords(Array.isArray(list.items) ? list.items : []);
}

async function upsertWorkspaceModuleState(
  moduleId: string,
  patch: ModuleStatePatch,
  knownRecords?: WorkspaceModuleState[],
): Promise<WorkspaceModuleState> {
  const current = knownRecords ?? await listWorkspaceModuleStates();
  const existing = current.find((record) => record.moduleId === moduleId);
  const currentSettings = existing?.settings ?? {};
  const body = {
    recordType: moduleStateRecordType,
    moduleId,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    settings: {
      ...currentSettings,
      ...(patch.settings ?? {}),
    },
  };

  const result = existing
    ? await api.patch<ApiEnvelope<WorkspaceModuleRecord>>(`/api/modules/${encodeURIComponent(existing.id)}`, body, {
      retry: false,
      skipGlobalErrorHandler: true,
    })
    : await api.post<ApiEnvelope<WorkspaceModuleRecord>>("/api/modules", body, {
      retry: false,
      skipGlobalErrorHandler: true,
    });

  const normalized = normalizeWorkspaceModuleRecords([unwrap(result)]);
  const saved = normalized[0];
  if (!saved) {
    throw new Error("MODULE_STATE_INVALID_RESPONSE");
  }

  return saved;
}

function modulesQueryKey(companyId: string) {
  return ["workspace-modules", companyId, "state"] as const;
}

type UseWorkspaceModulesStateOptions = {
  enabled?: boolean;
};

export function useWorkspaceModulesState(options: UseWorkspaceModulesStateOptions = {}) {
  const enabled = options.enabled ?? true;
  const { tenant } = useTenant();
  const selectedCompanyId = useAuthStore((state) => state.selectedCompanyId);
  const queryClient = useQueryClient();
  const companyId = selectedCompanyId ?? tenant.company.id;
  const queryKey = modulesQueryKey(companyId);

  const query = useQuery({
    queryKey,
    queryFn: listWorkspaceModuleStates,
    enabled: enabled && (!runtime.USE_REST_API || Boolean(companyId)),
    staleTime: 5 * 60_000,
    gcTime: 5 * 60_000,
    refetchOnMount: false,
  });

  const activeMap = useMemo(
    () => activeMapFromWorkspaceModules(query.data ?? []),
    [query.data],
  );

  useEffect(() => {
    if (!enabled || !query.data) return;
    useModulesStore.setState({ active: activeMap });
  }, [activeMap, enabled, query.data]);

  const upsert = useMutation({
    mutationFn: ({ moduleId, patch }: { moduleId: string; patch: ModuleStatePatch }) =>
      upsertWorkspaceModuleState(moduleId, patch, query.data),
    onSuccess: (saved) => {
      queryClient.setQueryData<WorkspaceModuleState[]>(queryKey, (current = []) => {
        const existingIndex = current.findIndex((record) => record.moduleId === saved.moduleId);
        if (existingIndex === -1) {
          return [...current, saved];
        }

        return current.map((record, index) => (index === existingIndex ? saved : record));
      });
    },
  });

  return {
    ...query,
    activeMap,
    activate: (moduleId: string) => upsert.mutateAsync({ moduleId, patch: { enabled: true } }),
    deactivate: (moduleId: string) => upsert.mutateAsync({ moduleId, patch: { enabled: false } }),
    configure: (moduleId: string, settings: ModuleSettings) =>
      upsert.mutateAsync({ moduleId, patch: { settings } }),
    isMutating: upsert.isPending,
  };
}

export function useEffectiveModuleActiveMap(): Record<string, boolean> {
  const localActiveMap = useModulesStore((state) => state.active);
  const workspaceModules = useWorkspaceModulesState({ enabled: runtime.USE_REST_API });

  return useMemo(
    () => selectEffectiveModuleActiveMap(runtime.USE_REST_API, localActiveMap, workspaceModules.activeMap),
    [localActiveMap, workspaceModules.activeMap],
  );
}

function isPlainObject(value: unknown): value is ModuleSettings {
  return !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}
