import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  slug,
  homeRoot,
  canonicalProjectDir,
  createPathResolver,
  memoryHomeFor,
  existingMemoryHomeFor,
  findSplitMemoryAlias,
  globalMemoryHome,
  existingGlobalMemoryHome,
  legacyHomeFor,
  findLegacyHomes,
} from "../src/core/paths.ts";

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
}

function makeTempGitRepo(): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-git-")));
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init"]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"]);
  return repo;
}

test("slug replaces every non-alphanumeric char", () => {
  assert.equal(slug("/Users/alice.smith"), "-Users-alice-smith");
  assert.equal(slug("/tmp/x"), "-tmp-x");
});

test("homeRoot honors AGENT_MEMORY_HOME override", () => {
  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = "/tmp/amh";
  assert.equal(homeRoot(), resolve("/tmp/amh"));
  if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
});

test("homeRoot resolves a RELATIVE AGENT_MEMORY_HOME against the cwd (no per-cwd fragmentation)", () => {
  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = "rel-mem";
  // A relative override must resolve to ONE absolute root — baking the raw
  // relative value wired per-cwd memory homes that never matched each other.
  const root = homeRoot();
  assert.ok(isAbsolute(root), `resolved root is not absolute: ${root}`);
  assert.ok(root.endsWith(join("", "rel-mem")));
  // and it is stable regardless of where it is re-derived from
  assert.equal(memoryHomeFor("/tmp/x"), join(root, "projects", slug(resolve("/tmp/x")), "memory"));
  if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
});

test("memoryHomeFor composes root/projects/slug/memory", () => {
  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = "/tmp/amh";
  assert.equal(memoryHomeFor("/tmp/x"), join(resolve("/tmp/amh"), "projects", slug(resolve("/tmp/x")), "memory"));
  if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
});

test("existingMemoryHomeFor returns null when missing, path when present", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-"));
  const dir = join(root, "projects", slug(resolve("/tmp/x")), "memory");
  mkdirSync(dir, { recursive: true });
  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = root;
  assert.equal(existingMemoryHomeFor("/tmp/x"), dir);
  assert.equal(existingMemoryHomeFor("/tmp/y"), null);
  if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
});

test("findLegacyHomes lists existing ~/.claude/projects/*/memory dirs", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-legacy-"));
  const claude = join(root, ".claude", "projects");
  const mem = join(claude, "-p1", "memory");
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, "MEMORY.md"), "# Index\n");
  const prev = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  assert.deepEqual(findLegacyHomes(), [mem]);
  if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
});

test("legacyHomeFor mirrors the claude path convention", () => {
  const prev = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = "/tmp/h";
  process.env.USERPROFILE = "/tmp/h";
  assert.equal(legacyHomeFor("/tmp/x"), join("/tmp/h", ".claude", "projects", "-tmp-x", "memory"));
  if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
});

test("canonicalProjectDir resolves non-existent paths, symlinks, subdirs, and git worktrees", () => {
  assert.equal(canonicalProjectDir("/tmp/does-not-exist-am-test"), resolve("/tmp/does-not-exist-am-test"));

  // Non-git directory + symlink
  const nonGitBase = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-nongit-")));
  const nonGitDir = join(nonGitBase, "dir");
  const nonGitLink = join(nonGitBase, "link");
  mkdirSync(nonGitDir, { recursive: true });
  symlinkSync(nonGitDir, nonGitLink);
  assert.equal(canonicalProjectDir(nonGitDir), nonGitDir);
  assert.equal(canonicalProjectDir(nonGitLink), nonGitDir);

  // Real git repo + subdirectory + worktree + symlink
  const repo = makeTempGitRepo();
  const subdir = join(repo, "packages", "app");
  mkdirSync(subdir, { recursive: true });
  const wt = join(repo, "..", "wt-1");
  git(repo, ["worktree", "add", wt, "-b", "wt-branch"]);
  const wtSub = join(wt, "packages", "app");
  mkdirSync(wtSub, { recursive: true });
  const linkToSub = join(repo, "..", "link-to-sub");
  symlinkSync(subdir, linkToSub);
  const linkToWt = join(repo, "..", "link-to-wt");
  symlinkSync(wt, linkToWt);

  assert.equal(canonicalProjectDir(repo), repo);
  assert.equal(canonicalProjectDir(subdir), repo);
  assert.equal(canonicalProjectDir(wt), repo);
  assert.equal(canonicalProjectDir(wtSub), repo);
  assert.equal(canonicalProjectDir(linkToSub), repo);
  assert.equal(canonicalProjectDir(linkToWt), repo);
});

test("memoryHomeFor canonicalizes repo root, subdir, worktree, and symlink to one memory home", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-mem-"));
  const repo = makeTempGitRepo();
  const subdir = join(repo, "sub");
  mkdirSync(subdir, { recursive: true });
  const wt = join(repo, "..", "wt-mem");
  git(repo, ["worktree", "add", wt, "-b", "wt-mem-branch"]);
  const link = join(repo, "..", "repo-link");
  symlinkSync(repo, link);

  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = root;
  try {
    const expected = join(root, "projects", slug(repo), "memory");
    assert.equal(memoryHomeFor(repo), expected);
    assert.equal(memoryHomeFor(subdir), expected);
    assert.equal(memoryHomeFor(wt), expected);
    assert.equal(memoryHomeFor(link), expected);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
  }
});

test("existingMemoryHomeFor falls back to legacy non-canonical home and prefers canonical when present", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-legacy-fb-"));
  const repo = makeTempGitRepo();
  const subdir = join(repo, "sub");
  mkdirSync(subdir, { recursive: true });
  const wt = join(repo, "..", "wt-fb");
  git(repo, ["worktree", "add", wt, "-b", "wt-fb-branch"]);
  const link = join(repo, "..", "link-fb");
  symlinkSync(repo, link);

  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = root;
  try {
    const canonical = join(root, "projects", slug(repo), "memory");
    const rawSub = join(root, "projects", slug(subdir), "memory");
    const rawWt = join(root, "projects", slug(wt), "memory");
    const rawLink = join(root, "projects", slug(link), "memory");

    // Neither exists -> null
    assert.equal(existingMemoryHomeFor(subdir), null);
    assert.equal(existingMemoryHomeFor(wt), null);
    assert.equal(existingMemoryHomeFor(link), null);

    // Only legacy raw exists -> falls back to raw
    mkdirSync(rawSub, { recursive: true });
    mkdirSync(rawWt, { recursive: true });
    mkdirSync(rawLink, { recursive: true });
    assert.equal(existingMemoryHomeFor(subdir), rawSub);
    assert.equal(existingMemoryHomeFor(wt), rawWt);
    assert.equal(existingMemoryHomeFor(link), rawLink);

    // Canonical exists too -> canonical wins
    mkdirSync(canonical, { recursive: true });
    assert.equal(existingMemoryHomeFor(subdir), canonical);
    assert.equal(existingMemoryHomeFor(wt), canonical);
    assert.equal(existingMemoryHomeFor(link), canonical);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
  }
});

test("findSplitMemoryAlias detects when both canonical and raw dirs exist as distinct paths", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-split-"));
  const repo = makeTempGitRepo();
  const subdir = join(repo, "sub");
  mkdirSync(subdir, { recursive: true });
  const wt = join(repo, "..", "wt-split");
  git(repo, ["worktree", "add", wt, "-b", "wt-split-branch"]);
  const link = join(repo, "..", "link-split");
  symlinkSync(repo, link);

  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = root;
  try {
    const canonical = join(root, "projects", slug(repo), "memory");
    const rawSub = join(root, "projects", slug(subdir), "memory");
    const rawWt = join(root, "projects", slug(wt), "memory");
    const rawLink = join(root, "projects", slug(link), "memory");

    // Only canonical exists -> null everywhere
    mkdirSync(canonical, { recursive: true });
    assert.equal(findSplitMemoryAlias(repo), null);
    assert.equal(findSplitMemoryAlias(subdir), null);
    assert.equal(findSplitMemoryAlias(wt), null);
    assert.equal(findSplitMemoryAlias(link), null);

    // Raw dirs also exist -> returns { canonical, raw } for subdir, worktree, symlink; still null for repo root
    mkdirSync(rawSub, { recursive: true });
    mkdirSync(rawWt, { recursive: true });
    mkdirSync(rawLink, { recursive: true });
    assert.equal(findSplitMemoryAlias(repo), null);
    assert.deepEqual(findSplitMemoryAlias(subdir), { canonical, raw: rawSub });
    assert.deepEqual(findSplitMemoryAlias(wt), { canonical, raw: rawWt });
    assert.deepEqual(findSplitMemoryAlias(link), { canonical, raw: rawLink });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
  }
});

test("globalMemoryHome composes root/global/memory and existingGlobalMemoryHome checks disk", () => {
  const root = mkdtempSync(join(tmpdir(), "hm-global-"));
  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = root;
  assert.equal(globalMemoryHome(), join(root, "global", "memory"));
  assert.equal(existingGlobalMemoryHome(), null);
  mkdirSync(globalMemoryHome(), { recursive: true });
  assert.equal(existingGlobalMemoryHome(), join(root, "global", "memory"));
  if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
});

test("canonicalProjectDir and memoryHomeFor handle nested git repos, separate-git-dir (--show-toplevel fallback), and relative AGENT_MEMORY_HOME with worktrees", () => {
  const outer = makeTempGitRepo();
  const nested = join(outer, "vendor", "inner-repo");
  mkdirSync(nested, { recursive: true });
  git(nested, ["init"]);
  git(nested, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "inner"]);
  const nestedSub = join(nested, "src");
  mkdirSync(nestedSub, { recursive: true });

  // Nested git repo resolves to its own root, not the outer repo
  assert.equal(canonicalProjectDir(nested), nested);
  assert.equal(canonicalProjectDir(nestedSub), nested);
  assert.equal(canonicalProjectDir(outer), outer);

  // Separate git-dir (common-dir basename !== '.git') exercises --show-toplevel fallback
  const sepBase = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-sepgit-")));
  const sepRepo = join(sepBase, "work");
  const sepGitDir = join(sepBase, "git-metadata");
  git(sepBase, ["init", "--separate-git-dir", sepGitDir, sepRepo]);
  const sepSub = join(sepRepo, "deep");
  mkdirSync(sepSub, { recursive: true });
  assert.equal(canonicalProjectDir(sepRepo), sepRepo);
  assert.equal(canonicalProjectDir(sepSub), sepRepo);

  // Worktree + subdir with a RELATIVE AGENT_MEMORY_HOME resolves to one canonical memory home
  const wt = join(outer, "..", "wt-rel-amh");
  git(outer, ["worktree", "add", wt, "-b", "wt-rel"]);
  const outerSub = join(outer, "packages", "core");
  mkdirSync(outerSub, { recursive: true });

  const prev = process.env.AGENT_MEMORY_HOME;
  process.env.AGENT_MEMORY_HOME = "rel-amh-store";
  try {
    const resolvedRoot = resolve("rel-amh-store");
    const expected = join(resolvedRoot, "projects", slug(outer), "memory");
    assert.equal(memoryHomeFor(outer), expected);
    assert.equal(memoryHomeFor(outerSub), expected);
    assert.equal(memoryHomeFor(wt), expected);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MEMORY_HOME; else process.env.AGENT_MEMORY_HOME = prev;
  }
});

test("pure-JS canonicalProjectDir resolves normal repo, subdir, worktree, submodule-style .git file, and non-git dir with zero git subprocesses", () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hm-purejs-")));

  // 1. Normal repo (.git directory) + deep subdir
  const normalRepo = join(base, "normal-repo");
  mkdirSync(join(normalRepo, ".git"), { recursive: true });
  const normalSub = join(normalRepo, "packages", "core", "src");
  mkdirSync(normalSub, { recursive: true });

  // 2. Worktree (.git file with gitdir -> <main>/.git/worktrees/<wt> + commondir -> ../..)
  const wtMeta = join(normalRepo, ".git", "worktrees", "wt-feature");
  mkdirSync(wtMeta, { recursive: true });
  writeFileSync(join(wtMeta, "commondir"), "../..\n");
  const wtDir = join(base, "wt-feature");
  const wtSub = join(wtDir, "apps", "web");
  mkdirSync(wtSub, { recursive: true });
  writeFileSync(join(wtDir, ".git"), `gitdir: ${wtMeta}\n`);

  // 3. Submodule-style .git file inside normalRepo (gitdir -> ../.git/modules/submod, no commondir)
  const submodGitDir = join(normalRepo, ".git", "modules", "submod");
  mkdirSync(submodGitDir, { recursive: true });
  const submodDir = join(normalRepo, "libs", "submod");
  const submodSub = join(submodDir, "src");
  mkdirSync(submodSub, { recursive: true });
  writeFileSync(join(submodDir, ".git"), "gitdir: ../../.git/modules/submod\n");

  // 4. Non-git directory
  const nonGitDir = join(base, "plain-dir", "nested");
  mkdirSync(nonGitDir, { recursive: true });

  // Clear PATH to prove zero git subprocesses are spawned on the pure-JS hot path
  const prevPath = process.env.PATH;
  const prevGitDir = process.env.GIT_DIR;
  process.env.PATH = "";
  delete process.env.GIT_DIR;
  try {
    assert.equal(canonicalProjectDir(normalRepo), normalRepo);
    assert.equal(canonicalProjectDir(normalSub), normalRepo);
    assert.equal(canonicalProjectDir(wtDir), normalRepo);
    assert.equal(canonicalProjectDir(wtSub), normalRepo);
    assert.equal(canonicalProjectDir(submodDir), submodDir);
    assert.equal(canonicalProjectDir(submodSub), submodDir);
    assert.equal(canonicalProjectDir(nonGitDir), nonGitDir);

    // createPathResolver works identically and caches results
    const resolver = createPathResolver(30_000);
    assert.equal(resolver.canonicalProjectDir(normalSub), normalRepo);
    assert.equal(resolver.canonicalProjectDir(wtSub), normalRepo);
    assert.equal(resolver.canonicalProjectDir(submodSub), submodDir);
    resolver.clear();
    assert.equal(resolver.canonicalProjectDir(normalSub), normalRepo);
  } finally {
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
  }
});
