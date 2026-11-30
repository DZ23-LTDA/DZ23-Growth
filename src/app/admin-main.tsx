import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { installGlobalErrorLogging } from "@/lib/logger";
import AdminMasterRoot from "./AdminMasterRoot";

installGlobalErrorLogging();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("ADMIN_MASTER_ROOT_MISSING");
}

createRoot(rootElement).render(
  <StrictMode>
    <AdminMasterRoot />
  </StrictMode>,
);
