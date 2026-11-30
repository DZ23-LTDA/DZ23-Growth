const INACTIVE_LICENSE_STATES = new Set(["no_license", "canceled", "expired"]);

export function hasUsableCurrentLicense(licenseState: string): boolean {
  return !INACTIVE_LICENSE_STATES.has(licenseState);
}
