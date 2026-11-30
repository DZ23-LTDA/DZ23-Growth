/**
 * Reports service — aggregates metrics across other domain services.
 * Aggregates through the official domain services so pages do not depend on
 * provider-specific storage details.
 */
import { DataProvider } from "@/services/providers";

export const reportsService = {
  async overview() {
    const [contacts, deals, tasks, invoices] = await Promise.all([
      DataProvider.contacts.list(),
      DataProvider.crm.list(),
      DataProvider.tasks.list(),
      DataProvider.finance.list(),
    ]);
    return {
      contacts: contacts.length,
      deals: deals.length,
      tasks: tasks.length,
      invoices: invoices.length,
    };
  },
};
