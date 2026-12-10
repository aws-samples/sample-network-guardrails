/**
 * Computes the Changed_Scope_Set for a pull request from its changed file paths.
 *
 * Scope-specific files follow a naming convention keyed by scope identifier:
 *   src/scopes/<scope-id>.ts, src/fixtures/<scope-id>.ts, manifests/<scope-id>.json
 *
 * Changes to the Test_Runner, Finding_Normalizer, Manifest_Parser, shared
 * fixture code, the scope and fixture registries, entry points, or the
 * dependency manifests require the Full_Suite.
 */

export type ChangeMode = 'none' | 'scopes' | 'full';

export interface ChangeClassification {
  readonly mode: ChangeMode;
  readonly scopes: string[];
  /** Files that forced Full_Suite mode. */
  readonly sharedFiles: string[];
}

const SHARED_PATTERNS: RegExp[] = [
  /^src\/runner\//,
  /^src\/fixtures\/shared\//,
  /^src\/fixtures\/registry\.ts$/,
  /^src\/scopes\/shared\.ts$/,
  /^src\/scopes\/registry\.ts$/,
  /^src\/scopes\/index\.ts$/,
  /^src\/constants\.ts$/,
  /^bin\/guardrail\.ts$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig\.json$/,
];

const SCOPE_PATTERNS: RegExp[] = [
  /^src\/scopes\/([a-z][a-z0-9-]*)\.ts$/,
  /^src\/fixtures\/([a-z][a-z0-9-]*)\.ts$/,
  /^manifests\/([a-z][a-z0-9-]*)\.json$/,
];

export function classifyChanges(files: string[], knownScopeIds: ReadonlySet<string>): ChangeClassification {
  const sharedFiles: string[] = [];
  const scopes = new Set<string>();
  for (const raw of files) {
    const file = raw.trim().replace(/^\.\//, '');
    if (!file) {
      continue;
    }
    if (SHARED_PATTERNS.some((p) => p.test(file))) {
      sharedFiles.push(file);
      continue;
    }
    for (const pattern of SCOPE_PATTERNS) {
      const match = pattern.exec(file);
      if (match) {
        if (knownScopeIds.has(match[1])) {
          scopes.add(match[1]);
        } else if (file.startsWith('manifests/')) {
          // A new or renamed manifest whose scope is not registered yet: let the
          // Fast_Tier reject it, and run everything to be safe.
          sharedFiles.push(file);
        }
        break;
      }
    }
  }
  if (sharedFiles.length > 0) {
    return { mode: 'full', scopes: [], sharedFiles };
  }
  const list = [...scopes].sort();
  return { mode: list.length > 0 ? 'scopes' : 'none', scopes: list, sharedFiles };
}
