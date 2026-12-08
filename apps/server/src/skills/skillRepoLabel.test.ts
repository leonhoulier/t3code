import { describe, expect, it } from "vite-plus/test";

import { cloneableUrl, originUrl, parseSource, repoLabel } from "./skillRepoLabel.ts";

const config = (url: string) => `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n`;
const labelOf = (gitConfig: string) => {
  const url = originUrl(gitConfig);
  return url === undefined ? undefined : repoLabel(url);
};

describe("repoLabel", () => {
  it("names a repository the same however it was cloned", () => {
    for (const url of [
      "https://github.com/garrytan/gstack.git",
      "git@github.com:garrytan/gstack.git",
      "ssh://git@github.com:22/garrytan/gstack",
    ]) {
      expect(labelOf(config(url))).toBe("garrytan/gstack");
    }
    expect(labelOf(config("https://gitlab.example.com/team/skills.git"))).toBe(
      "gitlab.example.com/team/skills",
    );
  });

  it("never carries a credential from the clone URL", () => {
    for (const url of [
      "https://user:s3cret@github.com/owner/repo.git",
      "https://s3cret@github.com/owner/repo",
      "https://user:p@s3cret@github.com/owner/repo",
      "https://github.com/owner/repo.git?token=s3cret",
    ]) {
      expect(labelOf(config(url))).toBe("owner/repo");
    }
  });

  it("shows no part of a credential in the forms git also accepts", () => {
    for (const url of [
      '"https://user:s3cret@github.com/owner/repo.git"',
      "codecommit-fips://user:s3cret@host.example/owner/repo",
      "git::https://user:s3cret@github.com/owner/repo.git",
      "user:s3cret@github.com/owner/repo",
      "https://user:12/s3cret@github.com/owner/repo",
      // Continued on a second line, which git joins.
      "https://s3cret\\\n@github.com/owner/repo",
    ]) {
      expect(labelOf(config(url)) ?? "").not.toContain("s3cret");
    }
  });

  it("shows only the folder name of a local remote, and nothing without an origin", () => {
    expect(labelOf(config("/Users/me/private/skills.git"))).toBe("skills");
    expect(labelOf(config("/Users/me/My Skills/repo.git"))).toBe("repo");
    expect(labelOf("[core]\n")).toBeUndefined();
    expect(labelOf('# [remote "origin"]\n\turl = https://github.com/a/b\n')).toBeUndefined();
  });
});

describe("cloneableUrl", () => {
  it("accepts only https and ssh addresses that cannot name a program or an option", () => {
    for (const url of ["https://github.com/a/b", "ssh://git@host/a/b", "git@github.com:a/b.git"]) {
      expect(cloneableUrl(url)).toBe(url);
    }
    for (const url of [
      "ext::sh -c id",
      "git::https://github.com/a/b",
      "file:///etc",
      "http://github.com/a/b",
      "--upload-pack=id",
      "ssh://-oProxyCommand=id/a",
      "/Users/me/repo",
    ]) {
      expect(cloneableUrl(url)).toBeUndefined();
    }
  });
});

describe("parseSource", () => {
  it("reads a GitHub shorthand and refuses an address carrying a login", () => {
    expect(parseSource(" owner/repo ")).toBe("https://github.com/owner/repo");
    expect(parseSource("git@github.com:owner/repo")).toBe("git@github.com:owner/repo");
    expect(parseSource("https://token@github.com/owner/repo")).toBeUndefined();
    expect(parseSource("./relative")).toBeUndefined();
    expect(parseSource("not a repository")).toBeUndefined();
  });
});
