/** Remove trailing "/" characters (no regex, so no backtracking on long input). */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

/** Remove leading and trailing "/" characters. */
export function trimSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s[start] === "/") start++;
  return trimTrailingSlashes(s.slice(start));
}
