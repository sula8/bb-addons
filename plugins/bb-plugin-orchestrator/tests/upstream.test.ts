import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { fetchTargetBranch, probeRemoteEmpty, type UpstreamGit } from "../src/upstream.js";

function initBare(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", dir]);
}

function initLocal(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Agent"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "agent@example.test"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "--allow-empty", "-m", "init"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

test("§37.1 probeRemoteEmpty: empty bare origin -> empty", async () => {
  const tmp = makeTempDir("up-empty-");
  const bare = join(tmp, "origin.git");
  const repo = join(tmp, "repo");
  initBare(bare);
  initLocal(repo);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);

  const res = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(res, { state: "empty" });
});

test("§37.1 probeRemoteEmpty: bare origin with branch -> has-heads", async () => {
  const tmp = makeTempDir("up-heads-");
  const bare = join(tmp, "origin.git");
  const repo = join(tmp, "repo");
  initBare(bare);
  initLocal(repo, "main");
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);
  execFileSync("git", ["-C", repo, "push", "-q", "origin", "main"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });

  const res = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(res, { state: "has-heads", heads: ["main"] });
});

test("§37.1 probeRemoteEmpty: no origin -> no-origin", async () => {
  const tmp = makeTempDir("up-noorigin-");
  const repo = join(tmp, "repo");
  initLocal(repo);

  const res = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(res, { state: "no-origin" });
});

test("§37.1 probeRemoteEmpty: unreachable origin / non-zero exit / timeout -> unknown (fail-closed)", async () => {
  const tmp = makeTempDir("up-unreach-");
  const repo = join(tmp, "repo");
  initLocal(repo);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", join(tmp, "missing-remote.git")]);

  const realRes = await probeRemoteEmpty(createCmd(), repo);
  assert.deepEqual(realRes, { state: "unknown" });

  const timeoutCmd: CmdRunner = {
    run: async (_file, args) => {
      if (args.includes("get-url")) return { exitCode: 0, stdout: "https://example.test/r.git\n", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true };
    },
  };
  assert.deepEqual(await probeRemoteEmpty(timeoutCmd, repo), { state: "unknown" });
});


function raceRepo() {
  const tmp = makeTempDir("fetch-race-");
  const remote = join(tmp, "remote.git");
  const repo = join(tmp, "repo");
  const config = join(tmp, "gitconfig");
  writeFileSync(config, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
  const git = (...args: string[]) => execFileSync("git", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--bare", "-q", "-b", "main", remote);
  git("clone", "-q", remote, repo);
  git("-C", repo, "config", "user.name", "Agent");
  git("-C", repo, "config", "user.email", "agent@example.test");
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "base");
  git("-C", repo, "push", "-q", "origin", "main");
  const publisher = join(tmp, "publisher");
  git("clone", "-q", remote, publisher);
  git("-C", publisher, "config", "user.name", "Agent");
  git("-C", publisher, "config", "user.email", "agent@example.test");
  git("-C", publisher, "commit", "-q", "--allow-empty", "-m", "head");
  const head = git("-C", publisher, "rev-parse", "HEAD");
  git("-C", publisher, "push", "-q", "origin", "main");
  const results: Awaited<ReturnType<UpstreamGit>>[] = [];
  const runner = createCmd();
  const run: UpstreamGit = async (dir, args, opts) => {
    const result = await runner.run("git", ["-C", dir, ...args], { ...opts, env });
    results.push(result);
    return result;
  };
  return { tmp, repo, config, env, git, head, results, run };
}

test("F1: fetch retries a real moved-ref race", async () => {
  const r = raceRepo();
  const hook = join(r.tmp, "pack-hook");
  const cleanConfig = join(r.tmp, "clean-config");
  writeFileSync(cleanConfig, "");
  writeFileSync(hook, `#!/bin/sh
for v in $(git rev-parse --local-env-vars); do unset "$v"; done
GIT_CONFIG_GLOBAL='${cleanConfig}' git -C '${r.repo}' fetch origin main >&2 || exit $?
exec "$@"
`);
  chmodSync(hook, 0o755);
  r.git("config", "--file", r.config, "uploadpack.packObjectsHook", hook);
  const result = await fetchTargetBranch(r.run, r.repo, "main");
  assert.deepEqual(r.results.map(x => x.exitCode), [1, 0]);
  assert.match(r.results[0]!.stderr, /incorrect old value provided|cannot lock ref/);
  assert.equal(result.exitCode, 0);
  assert.equal(r.git("-C", r.repo, "rev-parse", "refs/remotes/origin/main"), r.head);
});

for (const removeLock of [true, false]) {
  test(removeLock ? "F2: fetch retries after lock released" : "F3: fetch returns second failure when lock remains", async () => {
    const r = raceRepo();
    const lock = join(r.repo, ".git", "refs", "remotes", "origin", "main.lock");
    writeFileSync(lock, "");
    const run: UpstreamGit = async (...args) => {
      if (removeLock && r.results.length === 1) rmSync(lock);
      return r.run(...args);
    };
    const result = await fetchTargetBranch(run, r.repo, "main");
    assert.deepEqual(r.results.map(x => x.exitCode), removeLock ? [1, 0] : [1, 1]);
    assert.deepEqual(result, r.results[1]);
  });
}

test("F4: fetch retries each recognized race wording", async () => {
  for (const stderr of ["cannot lock ref", "lock ref", "another process", "fetching ref refs/remotes/origin/main failed: incorrect old value provided", "fetching ref refs/remotes/origin/main failed: reference already exists"]) {
    let calls = 0;
    await fetchTargetBranch(async () => { calls++; return { exitCode: 1, stdout: "", stderr }; }, "/repo", "main");
    assert.equal(calls, 2, stderr);
  }
});

test("F5: fetch does not retry unrelated errors or success", async () => {
  for (const [exitCode, stderr] of [
    [128, "fatal: couldn't find remote ref nope"],
    [1, "error: some local refs could not be updated; try running"],
    [1, "reference already exists"],
    [1, "fetching ref refs/remotes/origin/main failed: refname conflict"],
    [0, "fetching ref refs/remotes/origin/main failed: incorrect old value provided"],
  ] as const) {
    let calls = 0;
    const expected = { exitCode, stdout: "", stderr };
    const result = await fetchTargetBranch(async () => { calls++; return expected; }, "/repo", "main");
    assert.equal(calls, 1, stderr);
    assert.deepEqual(result, expected);
  }
});
