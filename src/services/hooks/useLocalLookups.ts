import { useMutation } from "@tanstack/react-query";
import { lookupBarcode } from "@/services/public-apis/barcode.service";

export function useBarcodeLookup() {
  return useMutation({ mutationFn: lookupBarcode });
}
