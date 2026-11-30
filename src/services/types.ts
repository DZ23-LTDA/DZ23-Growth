/**
 * Shared service-layer contracts.
 *
 * Every domain service implements ICrudService<T>. Components depend on the
 * interface, never on a concrete implementation (Mock or REST API).
 */

export interface PaginationParams {
  page?: number;
  pageSize?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface SearchParams extends PaginationParams {
  query?: string;
  filters?: Record<string, unknown>;
}

export interface ICrudService<T, CreateDTO = Partial<T>, UpdateDTO = Partial<T>> {
  list(): Promise<T[]>;
  getById(id: string): Promise<T | undefined>;
  create(data: CreateDTO): Promise<T>;
  update(id: string, patch: UpdateDTO): Promise<T | undefined>;
  delete(id: string): Promise<void>;
  search(params: SearchParams): Promise<T[]>;
  paginate(params: PaginationParams): Promise<PaginatedResult<T>>;
  /** Reactive hook returning the current collection. Wraps the underlying provider. */
  useAll(): T[];
}

/** Marker interfaces per domain — kept as semantic aliases for clarity. */
export type IContactsService<T> = ICrudService<T>;
export type ICRMService<T> = ICrudService<T>;
export type IProductsService<T> = ICrudService<T>;
export type ITasksService<T> = ICrudService<T>;
export type IFinanceService<T> = ICrudService<T>;
export type IInventoryService<T> = ICrudService<T>;
export type ICalendarService<T> = ICrudService<T>;
export type IModulesService<T> = ICrudService<T>;
export type IUsersService<T> = ICrudService<T>;
export type ICompaniesService<T> = ICrudService<T>;
export type IWhatsAppService<T> = ICrudService<T>;
export type IAutomationService<T> = ICrudService<T>;
export type IReportsService<T> = ICrudService<T>;
export type IKnowledgeService<T> = ICrudService<T>;
export type IAgentsService<T> = ICrudService<T>;
export type ICampaignsService<T> = ICrudService<T>;
export type IContractsService<T> = ICrudService<T>;
export type IDocumentsService<T> = ICrudService<T>;
export type IPurchasesService<T> = ICrudService<T>;
export type IWorkOrdersService<T> = ICrudService<T>;
