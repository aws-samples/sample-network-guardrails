#!/usr/bin/env node
/**
 * Test_Runner entry point.
 *
 *   node dist/bin/guardrail.js fast                     no AWS calls
 *   node dist/bin/guardrail.js deploy [scope-ids]       deploy and analyze, keep everything to explore
 *   node dist/bin/guardrail.js destroy                  delete everything deploy created
 *   node dist/bin/guardrail.js full                     deploy, analyze, and clean up (CI)
 *   node dist/bin/guardrail.js scopes <scope-ids>       the same for selected scopes (CI)
 *
 * Exit status: 0 = everything passed (and, for full/scopes/destroy, cleanup
 * succeeded); 1 = a fixture failed or errored, or cleanup failed; 2 = usage or
 * configuration error (nothing was deployed or deleted); 130/143 = interrupted
 * by SIGINT/SIGTERM (after cleanup).
 */
import { setMaxListeners } from 'events';
import { AwsCloudOps } from '../src/runner/aws-cloud-ops';
import { AwsDestroyOps } from '../src/runner/aws-destroy-ops';
import { readQuotaStatus } from '../src/runner/aws-quotas';
import { EXIT_USAGE, RunnerConfig, USAGE, UsageError, parseArgs } from '../src/runner/config';
import { destroySucceeded, formatDestroyReport, planDestroy, runDestroy } from '../src/runner/destroy';
import { formatFastTierReport, runFastTier } from '../src/runner/fast-tier';
import { runFullSuite, runSucceeded } from '../src/runner/full-suite';
import { formatDeployGuide } from '../src/runner/guide';
import { LoadedManifest } from '../src/runner/manifest';
import { SynthesizedPair, loadRepositoryManifests, planPair, synthesizePair } from '../src/runner/pairs';
import { PreflightError, TargetIdentity, confirmTarget, resolveTarget } from '../src/runner/preflight';
import { countNeeds, formatQuotaStatus, quotaProblems } from '../src/runner/quotas';
import { formatSummary, writeResultsFile } from '../src/runner/results';
import { generateRunId } from '../src/runner/run-id';

function allStackNames(manifests: LoadedManifest[]): string[] {
  return manifests.flatMap((m) => [m.expectation.compliantStackName, m.expectation.brokenStackName]);
}

async function destroy(config: RunnerConfig, manifests: LoadedManifest[]): Promise<number> {
  let target: TargetIdentity;
  try {
    target = await resolveTarget(config.region);
  } catch (e) {
    if (e instanceof PreflightError) {
      console.error(`error: ${e.message}\nNothing was deleted.`);
      return EXIT_USAGE;
    }
    throw e;
  }
  const ops = new AwsDestroyOps(target.region);
  const plan = await planDestroy(ops, allStackNames(manifests));
  if (plan.ours.length === 0) {
    console.log(`No fixture stacks from this sample are deployed in ${target.account} / ${target.region}.`);
  } else {
    console.log('Fixture stacks to delete:');
    plan.ours.forEach((s) => console.log(`  ${s.stackName} (${s.status})`));
    const confirmed = await confirmTarget({
      target,
      action: `delete ${plan.ours.length} fixture stack(s) and every analysis of their scopes`,
      yes: config.yes,
      interactive: Boolean(process.stdin.isTTY),
    }).catch((e) => {
      if (e instanceof PreflightError) {
        console.error(`error: ${e.message}`);
        return undefined;
      }
      throw e;
    });
    if (confirmed !== true) {
      console.error('Cancelled. Nothing was deleted.');
      return EXIT_USAGE;
    }
    // Deletion is cleanup: a Ctrl-C here should not stop it partway.
    process.on('SIGINT', () => console.error('Deletion is in progress and will continue; it is safe to wait.'));
  }
  const report = await runDestroy(ops, plan, (line) => console.log(line));
  console.log(formatDestroyReport(report, plan));
  return destroySucceeded(report) ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  let config: RunnerConfig;
  try {
    config = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`error: ${e.message}\n\n${USAGE}`);
      return EXIT_USAGE;
    }
    throw e;
  }

  if (config.mode === 'fast') {
    const started = Date.now();
    const report = runFastTier();
    console.log(formatFastTierReport(report));
    console.log(`Fast_Tier finished in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return report.failed.length === 0 ? 0 : 1;
  }

  // Everything below runs before any deployment; failures exit with status 2.
  const loaded = loadRepositoryManifests();
  if (loaded.errors.length > 0 || loaded.conflicts.length > 0) {
    loaded.errors.forEach((e) => console.error(`error: ${e.message}`));
    loaded.conflicts.forEach((c) => console.error(`error: ${c}`));
    console.error('error: nothing was deployed or deleted');
    return EXIT_USAGE;
  }

  if (config.mode === 'destroy') {
    return destroy(config, loaded.manifests);
  }

  let selected = loaded.manifests;
  if (config.scopes.length > 0) {
    const known = new Set(loaded.manifests.map((m) => m.expectation.scopeId));
    const unmatched = config.scopes.filter((s) => !known.has(s));
    if (unmatched.length > 0) {
      unmatched.forEach((s) => console.error(`error: scope identifier '${s}' matches no Expectation_Manifest`));
      console.error(`known scopes: ${[...known].sort().join(', ')}`);
      return EXIT_USAGE;
    }
    selected = loaded.manifests.filter((m) => config.scopes.includes(m.expectation.scopeId));
  }

  const runId = config.runId ?? generateRunId();
  const pairs: SynthesizedPair[] = [];
  for (const manifest of selected) {
    const plan = planPair(manifest);
    if (typeof plan === 'string') {
      console.error(`error: ${plan}`);
      return EXIT_USAGE;
    }
    try {
      pairs.push(synthesizePair(plan, runId));
    } catch (e) {
      console.error(`error: synthesis failed for scope '${manifest.expectation.scopeId}': ${(e as Error).message}`);
      return EXIT_USAGE;
    }
  }

  // Show where the fixtures will be created and ask before deploying anything.
  let target: TargetIdentity;
  try {
    target = await resolveTarget(config.region);

    // Fixtures from an earlier deploy must be removed first.
    const existing = await planDestroy(new AwsDestroyOps(target.region), allStackNames(selected));
    if (existing.ours.length + existing.foreign.length > 0) {
      [...existing.ours, ...existing.foreign].forEach((s) => console.error(`error: stack ${s.stackName} already exists (${s.status})`));
      console.error(
        existing.foreign.length > 0
          ? 'Some of these were not created by this sample; delete or rename them first. Nothing was deployed.'
          : 'They are from an earlier deploy. Run `npm run destroy` first. Nothing was deployed.',
      );
      return EXIT_USAGE;
    }

    // Quota check. A shortfall is a warning, not a stop: some accounts allow more
    // than their reported quota (observed in testing), so the operator decides.
    const needs = countNeeds(pairs.flatMap((p) => [p.compliant.template, p.broken.template]));
    let quotaShortfall = false;
    try {
      const statuses = await readQuotaStatus(target.region, needs);
      console.log(`Quota check (${target.region}):`);
      formatQuotaStatus(statuses).forEach((line) => console.log(line));
      const problems = quotaProblems(statuses, target.region);
      problems.forEach((p) => console.warn(`warning: ${p}`));
      if (problems.length > 0) {
        quotaShortfall = true;
        console.warn(
          'warning: the deployment may fail partway with "maximum number ... has been reached". Request the ' +
            'increase above, or deploy one scope at a time, for example `npm run deploy -- database-access`.',
        );
      }
    } catch (e) {
      console.warn(`warning: could not check quotas (${(e as Error).message}); continuing`);
    }

    const keep = config.mode === 'deploy' ? ' and leave them in place until you run `npm run destroy`' : '';
    const confirmed = await confirmTarget({
      target,
      action: `deploy ${pairs.length * 2} fixture stack(s) (${pairs.length} Fixture_Pair(s))${keep}${
        quotaShortfall ? ', despite the quota warning above' : ''
      }`,
      yes: config.yes,
      interactive: Boolean(process.stdin.isTTY),
    });
    if (!confirmed) {
      console.error('Cancelled. Nothing was deployed.');
      return EXIT_USAGE;
    }
  } catch (e) {
    if (e instanceof PreflightError) {
      console.error(`error: ${e.message}\nNothing was deployed.`);
      return EXIT_USAGE;
    }
    throw e;
  }

  const interrupt = new AbortController();
  // Every stack deployment and analysis wait listens on this signal so Ctrl-C can stop it.
  // With all guardrails that is more than Node's default warning threshold of 10.
  setMaxListeners(pairs.length * 4 + 10, interrupt.signal);
  let receivedSignal: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (!receivedSignal) {
      receivedSignal = signal;
      console.error(`\n${signal} received: no new deployments or analyses will start; cleaning up fixtures before exit`);
      interrupt.abort();
    } else {
      console.error(`${signal} received again: cleanup is in progress and will continue`);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  console.log(`Run ${runId}: ${pairs.length} Fixture_Pair(s): ${pairs.map((p) => p.plan.manifest.expectation.scopeId).join(', ')}`);
  const report = await runFullSuite({
    pairs,
    runId,
    pollIntervalSeconds: config.pollIntervalSeconds,
    analysisTimeoutSeconds: config.analysisTimeoutSeconds,
    keepResources: config.keepResources,
    cloud: new AwsCloudOps(target.region),
    interrupt: interrupt.signal,
    log: (line) => console.log(line),
  });

  console.log(formatSummary(report));
  if (config.mode === 'deploy' && !report.interrupted) {
    console.log(formatDeployGuide(report.pairs, pairs, target.region));
  }
  try {
    writeResultsFile(config.resultsFile, report, config.mode);
    console.log(`\nResults written to ${config.resultsFile}`);
  } catch (e) {
    console.error(`error: could not write results file ${config.resultsFile}: ${(e as Error).message}`);
    return 1;
  }

  if (receivedSignal) {
    return receivedSignal === 'SIGINT' ? 130 : 143;
  }
  return runSucceeded(report) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e);
    process.exitCode = 1;
  },
);
