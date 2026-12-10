import * as fs from 'fs';
import * as path from 'path';

/** In-memory form of an Expectation_Manifest. */
export interface Expectation {
  readonly scopeId: string;
  readonly compliantStackName: string;
  readonly brokenStackName: string;
  readonly expectedCompliantFindingCount: number;
  readonly plantedViolationLogicalIds: string[];
}

export const MANIFEST_FIELDS = [
  'scopeId',
  'compliantStackName',
  'brokenStackName',
  'expectedCompliantFindingCount',
  'plantedViolationLogicalIds',
] as const;

export const SCOPE_ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
export const STACK_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;
export const MAX_EXPECTED_FINDINGS = 1000;
export const MIN_PLANTED = 1;
export const MAX_PLANTED = 10;
export const MAX_LOGICAL_ID_LENGTH = 255;

/** Error describing every invalid or missing field of one manifest file. */
export class ManifestError extends Error {
  constructor(
    public readonly file: string,
    public readonly problems: string[],
  ) {
    super(`Invalid Expectation_Manifest '${file}': ${problems.join('; ')}`);
    this.name = 'ManifestError';
  }
}

export type ParseResult = { ok: true; value: Expectation } | { ok: false; error: ManifestError };

/**
 * Manifest_Parser: parses Expectation_Manifest content. Returns every problem
 * found rather than stopping at the first one. Unknown fields are ignored.
 */
export function parseManifest(content: string, file: string, registeredScopeIds: ReadonlySet<string>): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch (e) {
    return { ok: false, error: new ManifestError(file, [`content is not valid JSON (${(e as Error).message})`]) };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: new ManifestError(file, ['content must be a JSON object']) };
  }
  const obj = data as Record<string, unknown>;
  const problems: string[] = [];

  for (const field of MANIFEST_FIELDS) {
    if (!(field in obj) || obj[field] === null || obj[field] === undefined) {
      problems.push(`field '${field}' is missing`);
    }
  }

  const { scopeId, compliantStackName, brokenStackName, expectedCompliantFindingCount, plantedViolationLogicalIds } =
    obj;

  if (scopeId !== undefined && scopeId !== null) {
    // Each repeat in SCOPE_ID_PATTERN starts with a literal '-', so there is only one way to
    // match and no catastrophic backtracking. Input is a manifest file in this repository.
    // nosemgrep: detect-redos
    if (typeof scopeId !== 'string' || !SCOPE_ID_PATTERN.test(scopeId)) {
      problems.push(`field 'scopeId' must be a kebab-case identifier starting with a letter (got ${show(scopeId)})`);
    } else if (!registeredScopeIds.has(scopeId)) {
      problems.push(`field 'scopeId' value '${scopeId}' does not match a Network_Access_Scope registered in the Scope_Library`);
    }
  }

  for (const [field, value] of [
    ['compliantStackName', compliantStackName],
    ['brokenStackName', brokenStackName],
  ] as const) {
    if (value !== undefined && value !== null && (typeof value !== 'string' || !STACK_NAME_PATTERN.test(value))) {
      problems.push(
        `field '${field}' must be 1 to 128 characters, start with a letter, and contain only letters, digits, and hyphens (got ${show(value)})`,
      );
    }
  }
  if (typeof compliantStackName === 'string' && compliantStackName === brokenStackName) {
    problems.push(`fields 'compliantStackName' and 'brokenStackName' must differ (both are '${compliantStackName}')`);
  }

  if (expectedCompliantFindingCount !== undefined && expectedCompliantFindingCount !== null) {
    const n = expectedCompliantFindingCount;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_EXPECTED_FINDINGS) {
      problems.push(
        `field 'expectedCompliantFindingCount' must be an integer from 0 to ${MAX_EXPECTED_FINDINGS} (got ${show(n)})`,
      );
    }
  }

  if (plantedViolationLogicalIds !== undefined && plantedViolationLogicalIds !== null) {
    const ids = plantedViolationLogicalIds;
    if (!Array.isArray(ids)) {
      problems.push(`field 'plantedViolationLogicalIds' must be a list`);
    } else {
      if (ids.length < MIN_PLANTED || ids.length > MAX_PLANTED) {
        problems.push(
          `field 'plantedViolationLogicalIds' must contain ${MIN_PLANTED} to ${MAX_PLANTED} entries (got ${ids.length})`,
        );
      }
      ids.forEach((id, i) => {
        if (typeof id !== 'string' || id.length < 1 || id.length > MAX_LOGICAL_ID_LENGTH) {
          problems.push(
            `field 'plantedViolationLogicalIds' entry ${i} must be a string of 1 to ${MAX_LOGICAL_ID_LENGTH} characters (got ${show(id)})`,
          );
        }
      });
      const seen = new Set<unknown>();
      for (const id of ids) {
        if (seen.has(id)) {
          problems.push(`field 'plantedViolationLogicalIds' contains duplicate entry ${show(id)}`);
        }
        seen.add(id);
      }
    }
  }

  if (problems.length > 0) {
    return { ok: false, error: new ManifestError(file, problems) };
  }
  return {
    ok: true,
    value: {
      scopeId: scopeId as string,
      compliantStackName: compliantStackName as string,
      brokenStackName: brokenStackName as string,
      expectedCompliantFindingCount: expectedCompliantFindingCount as number,
      plantedViolationLogicalIds: [...(plantedViolationLogicalIds as string[])],
    },
  };
}

/** Manifest_Printer: formats an Expectation as Expectation_Manifest content. */
export function printManifest(expectation: Expectation): string {
  const ordered = {
    scopeId: expectation.scopeId,
    compliantStackName: expectation.compliantStackName,
    brokenStackName: expectation.brokenStackName,
    expectedCompliantFindingCount: expectation.expectedCompliantFindingCount,
    plantedViolationLogicalIds: [...expectation.plantedViolationLogicalIds],
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

function show(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** A successfully parsed manifest together with its file path. */
export interface LoadedManifest {
  readonly file: string;
  readonly expectation: Expectation;
}

export interface LoadManifestsResult {
  readonly manifests: LoadedManifest[];
  readonly errors: ManifestError[];
  /** Conflicts between manifests (duplicate scope IDs or stack names). */
  readonly conflicts: string[];
}

/** Loads and validates every `*.json` Expectation_Manifest in a directory. */
// `dir` is the repository's manifests directory or a directory the local operator passes
// to the CLI on their own machine. No remote or untrusted input reaches these paths, and
// only `*.json` entries listed inside `dir` are read.
export function loadManifests(dir: string, registeredScopeIds: ReadonlySet<string>): LoadManifestsResult {
  // nosemgrep: detect-non-literal-fs-filename
  const files = fs.existsSync(dir)
    ? fs
        // nosemgrep: detect-non-literal-fs-filename
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        // nosemgrep: path-join-resolve-traversal
        .map((f) => path.join(dir, f))
    : [];
  const manifests: LoadedManifest[] = [];
  const errors: ManifestError[] = [];
  for (const file of files) {
    // nosemgrep: detect-non-literal-fs-filename
    const result = parseManifest(fs.readFileSync(file, 'utf8'), file, registeredScopeIds);
    if (result.ok) {
      manifests.push({ file, expectation: result.value });
    } else {
      errors.push(result.error);
    }
  }
  return { manifests, errors, conflicts: findConflicts(manifests) };
}

/** Reports manifests that declare the same scope identifier or the same fixture stack name. */
export function findConflicts(manifests: LoadedManifest[]): string[] {
  const conflicts: string[] = [];
  const report = (kind: string, values: Map<string, string[]>) => {
    for (const [value, files] of values) {
      const unique = [...new Set(files)];
      if (files.length > 1) {
        conflicts.push(`duplicate ${kind} '${value}' declared by: ${unique.join(', ')}`);
      }
    }
  };
  const scopes = new Map<string, string[]>();
  const stacks = new Map<string, string[]>();
  for (const m of manifests) {
    push(scopes, m.expectation.scopeId, m.file);
    push(stacks, m.expectation.compliantStackName, m.file);
    push(stacks, m.expectation.brokenStackName, m.file);
  }
  report('scope identifier', scopes);
  report('fixture stack name', stacks);
  return conflicts;
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}
