/** Code-unit string ordering (same as `a < b`), independent of locale. */
export const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Joins a repo-relative parent path and a child name with "/". */
export const childPath = (parent: string, name: string) => (parent ? `${parent}/${name}` : name);
