const unsafeCharacters = /[^a-zA-Z0-9._-]/g;

export function sanitizeFilename(input: string): string {
  const filename = input.trim();

  if (filename.length === 0) {
    throw new Error('Filename cannot be empty.');
  }

  if (
    filename.includes('..')
    || filename.includes('/')
    || filename.includes('\\')
    || filename.includes('\0')
    || /^[a-zA-Z]:/.test(filename)
  ) {
    throw new Error('Filename contains an unsafe path segment.');
  }

  const sanitized = filename
    .replace(/\s+/g, '_')
    .replace(unsafeCharacters, '')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');

  if (sanitized.length === 0) {
    throw new Error('Filename does not contain safe characters.');
  }

  return sanitized;
}
