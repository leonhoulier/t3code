/**
 * A name for a git config's `origin` remote that is safe to show: never the user name,
 * password or token a clone URL can carry. A remote in a form not understood gets none.
 */
export function repoLabel(gitConfig: string): string | undefined {
  const value = /^[ \t]*\[remote "origin"\][^[]*?^[ \t]*url[ \t]*=[ \t]*(.*)$/m.exec(
    gitConfig,
  )?.[1];
  const url = value
    ?.replace(/[ \t]+[#;].*$/, "")
    .trim()
    .replace(/^"(.*)"$/, "$1");
  // A trailing backslash continues the value on the next line, so this is only part of it.
  if (!url || url.endsWith("\\")) return undefined;
  // A path on this machine: its folder name says enough.
  if (/^(file:|\/|\.|~|[A-Za-z]:[\\/])/.test(url)) {
    return withoutSuffix(url).split(/[\\/]/).pop() || undefined;
  }
  // `helper::address` can carry a login anywhere in the address.
  if (url.includes("::")) return undefined;
  let hosted: string;
  if (url.includes("://")) {
    try {
      const { hostname, pathname } = new URL(url);
      hosted = `${hostname}${pathname}`;
    } catch {
      return undefined;
    }
  } else {
    // `user@host:owner/repo`
    const scp = /^(?:[^@/:]*@)?([^@/:]+):\/?(.+)$/.exec(url);
    if (scp === null) return undefined;
    hosted = `${scp[1]}/${scp[2]!.replace(/[?#].*$/, "")}`;
  }
  const label = withoutSuffix(hosted).replace(/^(www\.)?github\.com\//i, "");
  // Anything still shaped like a login is not shown.
  return /[@:]/.test(label) ? undefined : label || undefined;
}

function withoutSuffix(address: string): string {
  return address.replace(/(\.git)?\/*$/, "");
}
