import { readdir, readFile, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Finding = {
  file: string;
  line: number;
  rule: string;
  message: string;
};

const scanRoots = [
  resolve(process.cwd()),
  resolve(process.cwd(), '..', 'docs'),
  resolve(process.cwd(), '..', '.github'),
];

const ignoredPathParts = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.git',
]);

const ignoredFiles = new Set([
  'package-lock.json',
]);

const scannedExtensions = new Set([
  '.env',
  '.example',
  '.js',
  '.json',
  '.md',
  '.ts',
  '.tsx',
  '.yml',
  '.yaml',
]);

const sensitiveKeyPattern = /(SECRET|PASSWORD|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|JWT)/iu;
const nonSecretJwtConfigKeys = new Set([
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'JWT_ALLOWED_ALGORITHMS',
  'JWT_CLOCK_TOLERANCE_SECONDS',
]);
const placeholderPattern = /(placeholder|replace-with|example|dummy|test|fake|localhost|<owner>|<repo>)/iu;
const privateKeyPattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u;
const jwtPattern = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u;
const knownTokenPattern = /\b(?:sk|pk|ghp|github_pat|xox[baprs]|ntn)_[A-Za-z0-9_=-]{20,}\b/u;
const assignmentPattern = /^\s*([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|JWT)[A-Z0-9_]*)\s*=\s*['"]?([^'"\s#]+)['"]?/u;
const urlPasswordPattern = /:\/\/[^:\s]+:([^@\s]+)@/u;

export function shouldIgnorePath(path: string): boolean {
  const parts = path.split(/[\\/]+/u);
  return parts.some((part) => ignoredPathParts.has(part)) || ignoredFiles.has(parts.at(-1) ?? '');
}

export function shouldScanFile(path: string): boolean {
  if (shouldIgnorePath(path)) {
    return false;
  }

  return Array.from(scannedExtensions).some((extension) => path.endsWith(extension));
}

async function listFiles(root: string): Promise<string[]> {
  try {
    const rootStat = await stat(root);
    if (!rootStat.isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  const entries = await readdir(root, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = resolve(root, entry.name);

    if (shouldIgnorePath(path)) {
      return [];
    }

    if (entry.isDirectory()) {
      return listFiles(path);
    }

    return shouldScanFile(path) ? [path] : [];
  }));

  return files.flat();
}

export function isAllowedPlaceholder(value: string): boolean {
  return placeholderPattern.test(value);
}

export function inspectLine(file: string, line: string, index: number): Finding[] {
  const findings: Finding[] = [];
  const lineNumber = index + 1;

  if (privateKeyPattern.test(line)) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'private-key',
      message: 'Private keys must never be versioned.',
    });
  }

  if (jwtPattern.test(line) && !isAllowedPlaceholder(line)) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'jwt-token',
      message: 'JWT-like tokens must never be hardcoded.',
    });
  }

  if (knownTokenPattern.test(line) && !isAllowedPlaceholder(line)) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'known-token',
      message: 'API tokens must never be hardcoded.',
    });
  }

  const assignment = assignmentPattern.exec(line);
  if (assignment) {
    const [, key, value] = assignment;

    if (
      key
      && value
      && sensitiveKeyPattern.test(key)
      && !nonSecretJwtConfigKeys.has(key)
      && !isAllowedPlaceholder(value)
    ) {
      findings.push({
        file,
        line: lineNumber,
        rule: 'sensitive-assignment',
        message: `${key} must use a placeholder in versioned files.`,
      });
    }
  }

  const urlPassword = urlPasswordPattern.exec(line);
  if (urlPassword?.[1] && !isAllowedPlaceholder(urlPassword[1])) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'url-password',
      message: 'URLs with embedded passwords must use placeholder values in versioned files.',
    });
  }

  return findings;
}

async function scanFile(path: string): Promise<Finding[]> {
  const contents = await readFile(path, 'utf8');
  const displayPath = relative(resolve(process.cwd(), '..'), path).replace(/\\/gu, '/');

  return contents
    .split(/\r?\n/u)
    .flatMap((line, index) => inspectLine(displayPath, line, index));
}

export async function scanForSecrets(): Promise<Finding[]> {
  const files = (await Promise.all(scanRoots.map(listFiles))).flat();
  const findings = await Promise.all(files.map(scanFile));

  return findings.flat();
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  const findings = await scanForSecrets();

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}:${finding.line} [${finding.rule}] ${finding.message}`);
    }

    process.exit(1);
  }

  console.log('No versioned secrets detected.');
}
