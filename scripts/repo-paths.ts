/** Repo-relative path with forward slashes and no leading "./". Shared by the repo scripts. */
export const normalizeRelPath = (relPath: string): string =>
  relPath.replace(/\\/g, "/").replace(/^\.\//, "");
