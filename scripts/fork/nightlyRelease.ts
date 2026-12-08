import { compareSemverVersions } from "@t3tools/shared/semver";

const UPSTREAM_NIGHTLY_TAG = /^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/;
const FORK_NIGHTLY_TAG = /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
const MAX_BUILDS_PER_UPSTREAM_NIGHTLY = 1000;

export function forkNightlyVersion(upstreamTag: string, index: number): string {
  const match = UPSTREAM_NIGHTLY_TAG.exec(upstreamTag);
  if (match === null) throw new Error(`Not an upstream nightly tag: ${upstreamTag}`);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_BUILDS_PER_UPSTREAM_NIGHTLY) {
    throw new Error(`No fork nightly versions left for ${upstreamTag} (build ${index}).`);
  }
  const [, major, minor, patch, date, run] = match;
  const forkPatch = Number(patch) * 1000 + 100;
  const forkRun = Number(run) * MAX_BUILDS_PER_UPSTREAM_NIGHTLY + index;
  return `${major}.${minor}.${forkPatch}-nightly.${date}.${forkRun}`;
}

export function nextForkNightlyVersion(
  upstreamTag: string,
  existingForkTags: ReadonlyArray<string>,
): string {
  // One past the highest, never the first gap: pruning frees low indexes, and reusing one
  // would publish a nightly older than the newest.
  const base = forkNightlyVersion(upstreamTag, 0).slice(0, -3);
  const used = existingForkTags
    .filter((tag) => tag.startsWith(`v${base}`) && tag.length === base.length + 4)
    .map((tag) => Number(tag.slice(-3)));
  return forkNightlyVersion(upstreamTag, used.length === 0 ? 0 : Math.max(...used) + 1);
}

export function nightlyTagsToPrune(forkTags: ReadonlyArray<string>, keep: number): string[] {
  return forkTags
    .filter((tag) => FORK_NIGHTLY_TAG.test(tag))
    .toSorted((left, right) => compareSemverVersions(right.slice(1), left.slice(1)))
    .slice(keep);
}
