import {
  validateEmail,
  validatePhone,
  validateCpfFormat,
  validateCnpjFormat,
} from "@/services/public-apis/validators.service";

export function useValidators() {
  return { validateEmail, validatePhone, validateCpfFormat, validateCnpjFormat };
}
