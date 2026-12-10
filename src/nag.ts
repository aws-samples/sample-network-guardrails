import { Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { IConstruct } from 'constructs';
/**
 * Runs the cdk-nag AWS Solutions rule pack on every stack in `app`. Synthesis
 * fails if a rule is broken and not acknowledged with a reason.
 */
export function addNagChecks(app: IConstruct): void {
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
}
/**
 * Acknowledges one AWS Solutions rule (for example `AwsSolutions-EC23`, or
 * `AwsSolutions-IAM5[Resource::*]` for a single finding) on `scope` and its children.
 */
export function acknowledgeNagRule(scope: IConstruct, rule: string, reason: string): void {
  Validations.of(scope).acknowledge({ id: `AwsSolutions::${rule}`, reason });
}
