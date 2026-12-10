import { randomBytes } from 'crypto';

/**
 * Run identifiers look like `20261029T210800Z-a1b2c3`: a UTC timestamp followed
 * by random hex. The timestamp lets the Orphan_Sweeper compute the age of
 * resources that carry no creation time of their own.
 */
export const RUN_ID_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{6}$/;

/** Run identifier used when synthesizing in Fast_Tier mode (never deployed). */
export const FAST_TIER_RUN_ID = '19700101T000000Z-000000';

export function generateRunId(now: Date = new Date(), random: string = randomBytes(3).toString('hex')): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  return `${stamp}-${random}`;
}

/** Returns the creation time encoded in a run identifier, or undefined if it is not well formed. */
export function runIdTimestamp(runId: string): Date | undefined {
  const m = RUN_ID_PATTERN.exec(runId);
  if (!m) {
    return undefined;
  }
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : undefined;
}
