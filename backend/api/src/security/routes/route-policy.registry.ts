import type {
  ProtectedRoutePolicy,
  RoutePolicyMatchResult,
  RoutePolicyRegistry,
} from './protected-route-policy.types.js';

export class InMemoryRoutePolicyRegistry implements RoutePolicyRegistry {
  private readonly policies: ProtectedRoutePolicy[] = [];

  register(policy: ProtectedRoutePolicy): void {
    this.policies.push({
      ...policy,
      method: normalizeMethod(policy.method),
    });
  }

  match(method: string, path: string): RoutePolicyMatchResult {
    const normalizedMethod = normalizeMethod(method);
    const normalizedPath = normalizePath(path);
    let bestMatch: RoutePolicyMatchResult | undefined;
    let bestSpecificity = -1;

    for (const policy of this.policies) {
      if (policy.method !== normalizedMethod) {
        continue;
      }

      const params = matchPath(policy.path, normalizedPath);
      if (params) {
        const specificity = staticSegmentCount(policy.path);
        if (specificity <= bestSpecificity) continue;
        bestSpecificity = specificity;
        bestMatch = {
          matched: true,
          policy,
          params,
        };
      }
    }

    if (bestMatch) return bestMatch;

    return {
      matched: false,
      params: {},
    };
  }

  list(): ProtectedRoutePolicy[] {
    return this.policies.map((policy) => ({ ...policy }));
  }
}

function staticSegmentCount(path: string): number {
  return normalizePath(path).split('/').filter((segment) => segment && !segment.startsWith(':')).length;
}

function normalizeMethod(method: string): string {
  return method.toUpperCase();
}

function normalizePath(path: string): string {
  const [withoutQuery] = path.split('?');
  const trimmed = withoutQuery?.replace(/\/+$/u, '') ?? '';

  return trimmed.length > 0 ? trimmed : '/';
}

function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  const patternSegments = normalizePath(pattern).split('/').filter(Boolean);
  const pathSegments = normalizePath(path).split('/').filter(Boolean);

  if (patternSegments.length !== pathSegments.length) {
    return undefined;
  }

  const params: Record<string, string> = {};

  for (const [index, patternSegment] of patternSegments.entries()) {
    const pathSegment = pathSegments[index];
    if (!pathSegment) {
      return undefined;
    }

    if (patternSegment.startsWith(':')) {
      params[patternSegment.slice(1)] = decodeURIComponent(pathSegment);
      continue;
    }

    if (patternSegment !== pathSegment) {
      return undefined;
    }
  }

  return params;
}
