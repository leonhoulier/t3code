/** The address of a git config's `origin` remote, which can carry a login. */
export function originUrl(gitConfig: string): string | undefined {
  const value = /^[ \t]*\[remote "origin"\][^[]*?^[ \t]*url[ \t]*=[ \t]*(.*)$/m.exec(
    gitConfig,
  )?.[1];
  const url = value
    ?.replace(/[ \t]+[#;].*$/, "")
    .trim()
    .replace(/^"(.*)"$/, "$1");
  // A trailing backslash continues the value on the next line, so this is only part of it.
  return !url || url.endsWith("\\") ? undefined : url;
}

/** `url` when it is a network address safe to hand to `git clone`. */
export function cloneableUrl(url: string): string | undefined {
  // Only https and ssh: other transports can run a program named in the address.
  const network = /^(https|ssh):\/\/[^-]/.test(url) || /^[A-Za-z0-9_][^/:\s]*:(?!\/\/)\S/.test(url);
  return network && !url.includes("::") && !/[\s\\]/.test(url) ? url : undefined;
}

/** A repository the user typed: `owner/repo` on GitHub, or an https or ssh address. */
export function parseSource(input: string): string | undefined {
  const text = input.trim();
  const url = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(text) ? `https://github.com/${text}` : text;
  if (cloneableUrl(url) === undefined) return undefined;
  // A password or token typed here would be written to disk.
  if (url.startsWith("https://")) {
    try {
      const { username, password } = new URL(url);
      if (username !== "" || password !== "") return undefined;
    } catch {
      return undefined;
    }
  }
  return repoLabel(url) === undefined ? undefined : url;
}

/**
 * A name for a repository address that is safe to show: never the user name, password or
 * token it can carry. An address in a form not understood gets none.
 */
export function repoLabel(url: string): string | undefined {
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
