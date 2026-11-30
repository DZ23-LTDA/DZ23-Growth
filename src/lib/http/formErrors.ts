/**
 * ApiError -> react-hook-form field errors.
 *
 * Usage:
 *   try { await mutate(values); }
 *   catch (err) { applyApiErrorToForm(err, form.setError); toastFromApiError(err, { silentCodes: ["validation"] }); }
 */

import type { FieldValues, Path, UseFormSetError } from "react-hook-form";
import { ApiError } from "@/lib/http/ApiError";

export interface ApplyFormErrorOptions {
  /** Fallback field to attach the top-level message (e.g. "root"). */
  rootField?: string;
}

export function applyApiErrorToForm<T extends FieldValues>(
  err: unknown,
  setError: UseFormSetError<T>,
  options: ApplyFormErrorOptions = {},
): boolean {
  const e = ApiError.from(err);
  if (e.code !== "validation" || !e.fieldErrors?.length) {
    if (options.rootField) {
      setError(options.rootField as Path<T>, { type: "server", message: e.message });
    }
    return false;
  }
  for (const f of e.fieldErrors) {
    setError(f.field as Path<T>, { type: "server", message: f.message });
  }
  return true;
}

/** Extract a flat field->message map (for non-RHF forms). */
export function fieldErrorMap(err: unknown): Record<string, string> {
  const e = ApiError.from(err);
  if (!e.fieldErrors?.length) return {};
  return Object.fromEntries(e.fieldErrors.map((f) => [f.field, f.message]));
}
