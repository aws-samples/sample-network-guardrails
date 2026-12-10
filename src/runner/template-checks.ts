import { FIXTURE_TAG_KEY, parseFixtureTagValue } from '../constants';
import { CIDR_MAPPING_ID, SynthesizedFixtureStack } from '../fixtures/shared/fixture';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Template = any;

/** Metadata keys that describe the synthesis environment, not the network. */
const IGNORED_METADATA_KEYS = new Set(['aws:cdk:path']);

function stripResource(resource: Template): Template {
  if (!resource || typeof resource !== 'object' || !resource.Metadata) {
    return resource;
  }
  const metadata = Object.fromEntries(
    Object.entries(resource.Metadata).filter(([k]) => !IGNORED_METADATA_KEYS.has(k)),
  );
  const copy = { ...resource };
  if (Object.keys(metadata).length === 0) {
    delete copy.Metadata;
  } else {
    copy.Metadata = metadata;
  }
  return copy;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((k) => [k, canonicalize((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export interface TemplateDiff {
  /** Differences that belong to a Planted_Violation logical ID. */
  readonly attributed: string[];
  /** Differences that do not belong to any Planted_Violation logical ID. */
  readonly unattributed: string[];
}

/**
 * Compares a Compliant_Fixture template with its Broken_Fixture template.
 * Resources are compared by logical ID (added, removed, or modified). Outputs
 * keyed by a Planted_Violation logical ID are ignored. Every other top-level
 * section must be identical.
 */
export function diffFixtureTemplates(compliant: Template, broken: Template, plantedIds: string[]): TemplateDiff {
  const planted = new Set(plantedIds);
  const attributed: string[] = [];
  const unattributed: string[] = [];
  const record = (logicalId: string, description: string) => {
    (planted.has(logicalId) ? attributed : unattributed).push(description);
  };

  const cRes = compliant.Resources ?? {};
  const bRes = broken.Resources ?? {};
  for (const id of [...new Set([...Object.keys(cRes), ...Object.keys(bRes)])].sort()) {
    if (!(id in bRes)) {
      record(id, `resource '${id}' removed`);
    } else if (!(id in cRes)) {
      record(id, `resource '${id}' added`);
    } else if (!deepEqual(stripResource(cRes[id]), stripResource(bRes[id]))) {
      record(id, `resource '${id}' modified`);
    }
  }

  const cOut = compliant.Outputs ?? {};
  const bOut = broken.Outputs ?? {};
  for (const id of [...new Set([...Object.keys(cOut), ...Object.keys(bOut)])].sort()) {
    if (planted.has(id)) {
      continue; // Planted_Violation outputs are expected to differ.
    }
    if (!deepEqual(cOut[id], bOut[id])) {
      unattributed.push(`output '${id}' ${!(id in bOut) ? 'removed' : !(id in cOut) ? 'added' : 'modified'}`);
    }
  }

  const sections = new Set([...Object.keys(compliant), ...Object.keys(broken)]);
  sections.delete('Resources');
  sections.delete('Outputs');
  for (const section of [...sections].sort()) {
    if (!deepEqual(compliant[section], broken[section])) {
      unattributed.push(`section '${section}' differs`);
    }
  }
  return { attributed, unattributed };
}

function tagsOf(resource: Template): Record<string, unknown> {
  const tags = resource?.Properties?.Tags;
  if (Array.isArray(tags)) {
    return Object.fromEntries(tags.map((t: { Key: string; Value: unknown }) => [t.Key, t.Value]));
  }
  if (tags && typeof tags === 'object') {
    return tags as Record<string, unknown>;
  }
  return {};
}

/** Returns one message per taggable resource that lacks a well-formed Fixture_Tag. */
export function checkFixtureTags(stack: SynthesizedFixtureStack): string[] {
  const problems: string[] = [];
  for (const id of stack.taggableLogicalIds) {
    const resource = stack.template.Resources?.[id];
    if (!resource) {
      problems.push(`taggable resource '${id}' is missing from the template`);
      continue;
    }
    const value = tagsOf(resource)[FIXTURE_TAG_KEY];
    const parsed = typeof value === 'string' ? parseFixtureTagValue(value) : undefined;
    if (!parsed || !parsed.repositoryId || !parsed.runId) {
      problems.push(
        `resource '${id}' (${resource.Type}) lacks Fixture_Tag '${FIXTURE_TAG_KEY}' with a repository and run identifier`,
      );
    }
  }
  return problems;
}

/** Returns the Planted_Violation logical IDs that are absent from a template (as resources or outputs). */
export function missingPlantedIds(template: Template, plantedIds: string[]): string[] {
  return plantedIds.filter((id) => !(id in (template.Resources ?? {})));
}

/** Returns the VPC CIDRs that a synthesized stack's own CIDR mapping entry assigns. */
export function cidrsFromTemplate(stack: SynthesizedFixtureStack): Record<string, string> {
  const entry = stack.template.Mappings?.[CIDR_MAPPING_ID]?.[stack.stackName];
  return entry ? { ...entry } : {};
}

/** Parses an IPv4 CIDR into an inclusive [start, end] range of 32-bit integers. */
export function parseCidr(cidr: string): [number, number] {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!match) {
    throw new Error(`'${cidr}' is not an IPv4 CIDR`);
  }
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((o) => o > 255) || prefix > 32) {
    throw new Error(`'${cidr}' is not an IPv4 CIDR`);
  }
  const address = octets.reduce((acc, o) => acc * 256 + o, 0);
  const size = 2 ** (32 - prefix);
  const start = Math.floor(address / size) * size;
  return [start, start + size - 1];
}

export function cidrsOverlap(a: string, b: string): boolean {
  const [aStart, aEnd] = parseCidr(a);
  const [bStart, bEnd] = parseCidr(b);
  return aStart <= bEnd && bStart <= aEnd;
}

/** Returns one message per pair of different Fixture_Stacks whose VPC CIDRs overlap. */
export function findCidrOverlaps(stacks: { stackName: string; cidrs: Record<string, string> }[]): string[] {
  const problems: string[] = [];
  for (let i = 0; i < stacks.length; i++) {
    for (let j = i + 1; j < stacks.length; j++) {
      for (const [ka, a] of Object.entries(stacks[i].cidrs)) {
        for (const [kb, b] of Object.entries(stacks[j].cidrs)) {
          if (cidrsOverlap(a, b)) {
            problems.push(
              `Fixture_Stacks '${stacks[i].stackName}' (${ka} ${a}) and '${stacks[j].stackName}' (${kb} ${b}) have overlapping VPC CIDR ranges`,
            );
          }
        }
      }
    }
  }
  return problems;
}

const OPEN_CIDRS = new Set(['0.0.0.0/0', '::/0']);

/** Logical IDs of security group ingress definitions open to 0.0.0.0/0 or ::/0. */
export function openIngressRuleIds(template: Template): string[] {
  const ids: string[] = [];
  for (const [id, resource] of Object.entries<Template>(template.Resources ?? {})) {
    const props = resource.Properties ?? {};
    if (resource.Type === 'AWS::EC2::SecurityGroupIngress') {
      if (OPEN_CIDRS.has(props.CidrIp) || OPEN_CIDRS.has(props.CidrIpv6)) {
        ids.push(id);
      }
    } else if (resource.Type === 'AWS::EC2::SecurityGroup') {
      for (const rule of props.SecurityGroupIngress ?? []) {
        if (OPEN_CIDRS.has(rule.CidrIp) || OPEN_CIDRS.has(rule.CidrIpv6)) {
          ids.push(id);
          break;
        }
      }
    }
  }
  return ids;
}

/** Logical IDs of routes whose target is an internet gateway. */
export function internetGatewayRouteIds(template: Template): string[] {
  const resources = template.Resources ?? {};
  const igwIds = new Set(
    Object.entries<Template>(resources)
      .filter(([, r]) => r.Type === 'AWS::EC2::InternetGateway')
      .map(([id]) => id),
  );
  return Object.entries<Template>(resources)
    .filter(([, r]) => r.Type === 'AWS::EC2::Route')
    .filter(([, r]) => {
      const gw = r.Properties?.GatewayId;
      if (typeof gw === 'string') {
        return gw.startsWith('igw-');
      }
      return gw && typeof gw === 'object' && typeof gw.Ref === 'string' && igwIds.has(gw.Ref);
    })
    .map(([id]) => id);
}
