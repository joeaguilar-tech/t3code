// Fork-only: a fork build of upstream X.Y.Z is versioned X.Y.(Z*1000+100+n) so every
// build updates in place, and a fork nightly of upstream X.Y.Z-nightly.D.R is
// X.Y.(Z*1000+100)-nightly.D.(R*1000+i). Runtime downloads must still name the upstream release.
export function upstreamReleaseVersion(version: string): string {
  const nightly = /^(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/.exec(version);
  if (nightly !== null) {
    const patch = Number(nightly[3]);
    if (patch < 100) return version;
    const run = Math.floor(Number(nightly[5]) / 1000);
    return `${nightly[1]}.${nightly[2]}.${Math.floor(patch / 1000)}-nightly.${nightly[4]}.${run}`;
  }
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null) return version;
  const patch = Number(match[3]);
  return patch < 100 ? version : `${match[1]}.${match[2]}.${Math.floor(patch / 1000)}`;
}
