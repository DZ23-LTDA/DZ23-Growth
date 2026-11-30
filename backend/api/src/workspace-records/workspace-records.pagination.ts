import type {
  WorkspaceRecordData,
  WorkspaceRecordListInput,
  WorkspaceRecordListResult,
} from './workspace-records.types.js';

type WorkspaceRecordLister = {
  list(input: WorkspaceRecordListInput): Promise<WorkspaceRecordListResult>;
  listAll?(input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>): Promise<WorkspaceRecordData[]>;
};

export async function listAllWorkspaceRecordItems(
  records: WorkspaceRecordLister,
  input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>,
  pageSize = 100,
): Promise<WorkspaceRecordData[]> {
  if (records.listAll) return records.listAll(input);
  const items: WorkspaceRecordData[] = [];
  for (let page = 1; ; page += 1) {
    const result = await records.list({ ...input, page, pageSize });
    items.push(...result.items);
    if (page * pageSize >= result.total || result.items.length === 0) return items;
  }
}
