export const product = "HiveVibe Code";
export const releaseID = "com.hivevibe.code";
export const previewID = `${releaseID}.preview`;
export const releaseSigner = "BD4A065918A7C625960338A55969126B2D57E998";
export const repository = "wim-web/hivevibe-code";
export const asset = "HiveVibe-Code.zip";
export const versionPattern = /^\d{4}\.\d{2}\.\d{2}-([a-f0-9]{7,40})$/;

export function appIdentity(release: boolean) {
  return release
    ? { name: product, bundleID: releaseID }
    : { name: `${product} Preview`, bundleID: previewID };
}

export interface Build { version: string; commit: string; time: number }
export function validBuild(build: Build) {
  const prefix = versionPattern.exec(build.version)?.[1];
  return !!prefix && /^[0-9a-f]{40}$/.test(build.commit) && build.commit.startsWith(prefix)
    && Number.isSafeInteger(build.time) && build.time > 0;
}
