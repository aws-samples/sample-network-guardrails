#!/usr/bin/env node
/**
 * Reads changed file paths (one per line) from stdin and prints the
 * Changed_Scope_Set classification in GitHub Actions output format:
 *
 *   mode=none|scopes|full
 *   scopes=<comma-separated scope ids>
 */
import { classifyChanges } from '../src/runner/changed-scopes';
import { registeredScopeIds } from '../src/scopes/registry';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const result = classifyChanges(input.split('\n'), registeredScopeIds());
  if (result.sharedFiles.length > 0) {
    console.error(`Full_Suite required by shared files: ${result.sharedFiles.join(', ')}`);
  }
  console.log(`mode=${result.mode}`);
  console.log(`scopes=${result.scopes.join(',')}`);
});
