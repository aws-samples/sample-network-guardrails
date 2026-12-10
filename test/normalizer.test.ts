import fc from 'fast-check';
import { MalformedFindingError, normalizeFinding, normalizeFindings } from '../src/runner/normalizer';

describe('Finding_Normalizer', () => {
  test('orders resource IDs by sequence number and collects sub-components', () => {
    const finding = normalizeFinding({
      FindingId: 'f-1',
      FindingComponents: [
        {
          SequenceNumber: 3,
          Component: { Id: 'tgw-rtb-1', Arn: 'arn:aws:ec2:...:transit-gateway-route-table/tgw-rtb-1' },
          TransitGatewayRouteTableRoute: { AttachmentId: 'tgw-attach-dev', ResourceId: 'vpc-dev', DestinationCidr: '10.11.0.0/16' },
        },
        { SequenceNumber: 1, Component: { Id: 'eni-prod' }, Subnet: { Id: 'subnet-prod' }, Vpc: { Id: 'vpc-prod' } },
        { SequenceNumber: 2, Component: { Id: 'tgw-attach-prod' }, TransitGateway: { Id: 'tgw-1' } },
        {
          SequenceNumber: 4,
          Component: { Id: 'eni-dev' },
          SecurityGroupRule: { SecurityGroupId: 'sg-dev', Cidr: '10.10.0.0/16', Direction: 'ingress' },
          AdditionalDetails: [{ AdditionalDetailType: 'x', Component: { Id: 'rtb-extra' } }],
        },
      ],
    });
    expect(finding).toEqual({
      findingId: 'f-1',
      resourceIds: [
        'eni-prod',
        'subnet-prod',
        'vpc-prod',
        'tgw-attach-prod',
        'tgw-1',
        'tgw-rtb-1',
        'tgw-attach-dev',
        'vpc-dev',
        'eni-dev',
        'sg-dev',
        'rtb-extra',
      ],
    });
  });

  test('places components without a sequence number after numbered ones, in raw order', () => {
    const finding = normalizeFinding({
      FindingId: 'f',
      FindingComponents: [
        { Component: { Id: 'late-1' } },
        { SequenceNumber: 2, Component: { Id: 'b' } },
        { Component: { Id: 'late-2' } },
        { SequenceNumber: 1, Component: { Id: 'a' } },
      ],
    });
    expect(finding.resourceIds).toEqual(['a', 'b', 'late-1', 'late-2']);
  });

  test('accepts components that carry no resource ID (addresses, ports, rule data only)', () => {
    const finding = normalizeFinding({
      FindingId: 'f',
      FindingComponents: [
        { SequenceNumber: 1, Component: { Id: 'igw-1' } },
        { SequenceNumber: 2, OutboundHeader: { DestinationAddresses: ['10.0.0.5'], DestinationPortRanges: [{ From: 443, To: 443 }] } },
        { SequenceNumber: 3, Component: { Id: 'eni-1' } },
      ],
    });
    expect(finding.resourceIds).toEqual(['igw-1', 'eni-1']);
  });

  test('rejects a component with neither a sequence number nor a resource reference', () => {
    expect(() =>
      normalizeFinding({ FindingId: 'f-bad', FindingComponents: [{ SequenceNumber: 1, Component: { Id: 'a' } }, { OutboundHeader: {} }] }),
    ).toThrow(MalformedFindingError);
    expect(() => normalizeFinding({ FindingId: 'f-bad', FindingComponents: [{}] })).toThrow(/f-bad.*index 0/);
  });

  test('produces exactly one Finding per raw finding', () => {
    const raws = [
      { FindingId: 'a', FindingComponents: [{ SequenceNumber: 1, Component: { Id: 'x' } }] },
      { FindingId: 'b', FindingComponents: [] },
    ];
    expect(normalizeFindings(raws).map((f) => f.findingId)).toEqual(['a', 'b']);
  });

  // Independent oracle: find every "<...>Id": "<string>" pair in the JSON text.
  function oracleIds(raw: unknown): Set<string> {
    const ids = new Set<string>();
    JSON.stringify(raw, (key, value) => {
      if ((key === 'Id' || key.endsWith('Id')) && typeof value === 'string' && value.length > 0) ids.add(value);
      return value;
    });
    return ids;
  }

  const idArb = fc.stringMatching(/^[a-z]{2,4}-[0-9a-f]{4,8}$/);
  const leafArb = fc.record(
    {
      Id: idArb,
      Arn: fc.constant('arn:aws:ec2:region:acct:thing'),
      Name: fc.string({ maxLength: 5 }),
    },
    { requiredKeys: [] },
  );
  const componentArb = fc.record(
    {
      SequenceNumber: fc.integer({ min: 1, max: 20 }),
      Component: leafArb,
      AttachedTo: leafArb,
      Vpc: leafArb,
      Subnet: leafArb,
      SecurityGroupRule: fc.record({ SecurityGroupId: idArb, Cidr: fc.constant('0.0.0.0/0') }, { requiredKeys: [] }),
      RouteTableRoute: fc.record({ GatewayId: idArb, NatGatewayId: idArb, DestinationCidr: fc.constant('0.0.0.0/0') }, { requiredKeys: [] }),
      TransitGatewayRouteTableRoute: fc.record({ AttachmentId: idArb, ResourceId: idArb }, { requiredKeys: [] }),
      AdditionalDetails: fc.array(fc.record({ Component: leafArb, LoadBalancers: fc.array(leafArb, { maxLength: 2 }) }, { requiredKeys: [] }), { maxLength: 2 }),
    },
    { requiredKeys: ['SequenceNumber'] },
  );

  test('invariant: the set of normalized IDs equals the set of IDs in the raw finding', () => {
    fc.assert(
      fc.property(fc.array(componentArb, { maxLength: 8 }), (components) => {
        const raw = { FindingId: 'p', FindingComponents: components };
        expect(new Set(normalizeFinding(raw).resourceIds)).toEqual(oracleIds(components));
      }),
      { numRuns: 300 },
    );
  });
});
