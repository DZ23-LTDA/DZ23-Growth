export function isPublicSigningToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/u.test(value);
}
