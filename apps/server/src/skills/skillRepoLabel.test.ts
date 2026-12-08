import { describe, expect, it } from "vite-plus/test";

import { repoLabel } from "./skillRepoLabel.ts";

const config = (url: string) => `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n`;

describe("repoLabel", () => {
  it("names a repository the same however it was cloned", () => {
    for (const url of [
      "https://github.com/garrytan/gstack.git",
      "git@github.com:garrytan/gstack.git",
      "ssh://git@github.com:22/garrytan/gstack",
    ]) {
      expect(repoLabel(config(url))).toBe("garrytan/gstack");
    }
    expect(repoLabel(config("https://gitlab.example.com/team/skills.git"))).toBe(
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
      expect(repoLabel(config(url))).toBe("owner/repo");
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
      expect(repoLabel(config(url)) ?? "").not.toContain("s3cret");
    }
  });

  it("shows only the folder name of a local remote, and nothing without an origin", () => {
    expect(repoLabel(config("/Users/me/private/skills.git"))).toBe("skills");
    expect(repoLabel(config("/Users/me/My Skills/repo.git"))).toBe("repo");
    expect(repoLabel("[core]\n")).toBeUndefined();
    expect(repoLabel('# [remote "origin"]\n\turl = https://github.com/a/b\n')).toBeUndefined();
  });
});
