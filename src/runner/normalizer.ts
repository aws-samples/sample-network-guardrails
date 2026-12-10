/**
 * Finding_Normalizer: converts raw Network Access Analyzer findings (as
 * returned by GetNetworkInsightsAccessScopeAnalysisFindings) into ordered lists
 * of resource IDs.
 *
 * A "resource ID" is any non-empty string stored under a key named `Id` or
 * ending in `Id` anywhere inside a path component, including nested
 * sub-components such as `AttachedTo`, `Vpc`, `Subnet`, `SecurityGroupRule`,
 * `RouteTableRoute`, `TransitGatewayRouteTableRoute`, and `AdditionalDetails`.
 * `SequenceNumber` is never treated as a resource ID.
 */

/** A normalized finding. */
export interface Finding {
  readonly findingId: string;
  /** Resource IDs ordered by path component sequence number, de-duplicated (first occurrence wins). */
  readonly resourceIds: string[];
}

/** Error raised when a raw finding contains a malformed path component. */
export class MalformedFindingError extends Error {
  constructor(
    public readonly findingId: string,
    public readonly componentIndex: number,
  ) {
    super(
      `Finding '${findingId}' has a malformed path component at index ${componentIndex}: it has neither a sequence number nor any resource reference`,
    );
    this.name = 'MalformedFindingError';
  }
}

/** Returns true when a key names a resource identifier field. */
export function isResourceIdKey(key: string): boolean {
  return key === 'Id' || (key.endsWith('Id') && key !== 'SequenceNumber');
}

/** Collects resource IDs from any value, depth first, in property order. */
export function collectResourceIds(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectResourceIds(item, out);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'SequenceNumber') {
        continue;
      }
      if (isResourceIdKey(key) && typeof child === 'string') {
        if (child.length > 0) {
          out.push(child);
        }
      } else {
        collectResourceIds(child, out);
      }
    }
  }
  return out;
}

interface RawComponent {
  SequenceNumber?: unknown;
  [key: string]: unknown;
}

/** Normalizes one raw finding. Throws MalformedFindingError for malformed components. */
export function normalizeFinding(raw: unknown, fallbackId = 'unknown'): Finding {
  const finding = (raw ?? {}) as { FindingId?: unknown; FindingComponents?: unknown };
  const findingId = typeof finding.FindingId === 'string' && finding.FindingId ? finding.FindingId : fallbackId;
  const components = Array.isArray(finding.FindingComponents) ? (finding.FindingComponents as RawComponent[]) : [];

  const numbered: { seq: number; index: number; ids: string[] }[] = [];
  const unnumbered: string[][] = [];

  components.forEach((component, index) => {
    const ids = collectResourceIds(component);
    const seq = component?.SequenceNumber;
    const hasSeq = typeof seq === 'number' && Number.isFinite(seq);
    if (!hasSeq && ids.length === 0) {
      throw new MalformedFindingError(findingId, index);
    }
    if (hasSeq) {
      numbered.push({ seq: seq as number, index, ids });
    } else {
      unnumbered.push(ids);
    }
  });

  // Stable sort by sequence number; ties keep their original order.
  numbered.sort((a, b) => a.seq - b.seq || a.index - b.index);

  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const ids of [...numbered.map((n) => n.ids), ...unnumbered]) {
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
  }
  return { findingId, resourceIds: ordered };
}

/** Normalizes every raw finding of an analysis. */
export function normalizeFindings(raws: unknown[]): Finding[] {
  return raws.map((raw, i) => normalizeFinding(raw, `finding-${i}`));
}
