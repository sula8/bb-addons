/** BBA-5. Real store, trust snapshot, pump and queue. All processes are fake. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import Database from "better-sqlite3";
import type { BbCliResult } from "../src/bb-cli.js";
import { OrchestratorError } from "../src/errors.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { createInstanceState } from "../src/instance-state.js";
import { parsePolicy } from "../src/policy.js";
import { formatPrMerge, judgePrMerge, readPrForMerge, runPrMerge } from "../src/pr-merge.js";
import { parseReleaseConfig } from "../src/release-config.js";
import { pumpReleases, runRelease, type ReleaseDeps } from "../src/release.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { checkExecSettings } from "../src/trust.js";
import { runResume, runRunQueue } from "../src/workgraph.js";
import { createPluginHarness } from "./helpers/task-project-harness.js";
import { decideSettingChange, settingChange } from "./helpers/setting-confirmations.js";

const KEY = "DEMO-1", OTHER = "DEMO-2", URL = "https://github.com/o/r/pull/1";
const HEAD = "a".repeat(40), SHA = "b".repeat(40);
const NOW = 1_800_000_000_000;
const caller = { threadId: "coord", projectId: "demo", parentThreadId: null, title: null, originPluginId: null };
const input = { taskKey: KEY, caller };
const target = { action: "pr", branch: "main" };
const command = { type: "command", create: ["create"], view: ["view"] };
const enabled = { allowPrMerge: true };
const ok = (stdout = ""): BbCliResult => ({ stdout, exitCode: 0, stderr: "" });
const fail = { stdout: "", exitCode: 1, stderr: "raw secret=private" };
const view = (state: string) => ok(JSON.stringify({ state, mergeCommit: { oid: SHA } }));
const put = (status = 200) => ({
  ...ok(`HTTP/2.0 ${status} status\r\nX-Test: private\r\n\r\n` +
    JSON.stringify({ merged: status === 200, sha: SHA, message: "Denied token=private" })),
  exitCode: status === 200 ? 0 : 1,
});

const clean = {
  state: "OPEN", headRefOid: HEAD, headRefName: "feat", baseRefName: "main", isCrossRepository: false,
  isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null,
  lastOid: HEAD, checks: "SUCCESS", failures: [], mergeSha: null,
};
function graph(change: Record<string, unknown> = {}, contexts: unknown[] = []) {
  const { lastOid, checks, ...fields } = { ...clean, ...change };
  const statusCheckRollup = checks === null ? null : { state: checks, contexts: { nodes: contexts } };
  const pullRequest = {
    ...fields, mergeCommit: fields.state === "MERGED" ? { oid: SHA } : null,
    commits: { nodes: [{ commit: { oid: lastOid, statusCheckRollup } }] },
  };
  return ok(JSON.stringify({ data: { repository: { pullRequest } } }));
}

const template = new Database(":memory:");
for (const migration of MIGRATIONS) template.exec(migration);
const schema = template.serialize();
template.close();
const databases: Database.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
});

type Log = string[][];
function checkCalls(calls: Log) {
  for (const [i, args] of calls.entries()) {
    // I3/I4. Also check after returning so a catch in the plugin cannot swallow an assertion.
    assert.ok(!args.includes("--admin") && !args.includes("--auto"));
    assert.notEqual(args.slice(0, 3).join(" "), "gh pr merge");
    if (args.includes("PUT")) {
      assert.deepEqual(args, ["gh", "api", "--include", "--hostname", "github.com", "--method", "PUT",
        "repos/o/r/pulls/1/merge", "-f", "merge_method=merge", "-f", "sha=" + HEAD]);
      assert.deepEqual(calls[i - 1]?.slice(0, 3), ["gh", "api", "graphql"]);
    }
  }
}

async function setup(approval: "kept" | "pending" | "none" = "kept",
  project: object = enabled, defaults: object = { target }) {
  const db = new Database(schema);
  databases.push(db);
  const store = new DelegationStore(db);
  const insert = (key = KEY, url = URL) => {
    const { id } = store.insertRelease({
      taskKey: key, projectId: "queue", coordinatorThreadId: "coord", settingsProjectId: "demo",
      repoPath: "/removed-copy", commonDir: "/shared/.git", branch: "feat", targetAction: "pr", targetBranch: "main",
    });
    store.updateRelease(id, { status: "published", publishedSha: HEAD, publishBranch: "feat", prUrl: url });
    db.prepare(`UPDATE releases SET pr_state='open', pr_checked_at=?, pr_error_count=2,
      notified_at=?, updated_at=? WHERE id=?`).run(NOW - 1, NOW - 1, NOW - 120000, id);
    return id;
  };
  const id = insert();
  const row = (n = id) => store.getRelease(n)!;
  const config = (p: object, d: object = { target }) => parseReleaseConfig(JSON.stringify({ projects: { demo: p }, defaults: d }));
  let cfg = config(project, defaults);
  const configure = (p: object, d?: object) => cfg = config(p, d);
  const snapshot = () => checkExecSettings({ store, cfg: cfg.config, send: async () => {}, now: () => NOW });
  const confirmation = () => store.latestExecConfirmation("demo:allowPrMerge");
  const accept = () => assert.ok(store.resolveSettingConfirmation(confirmation()!.id, "kept", NOW));
  if (approval !== "none") await snapshot();
  if (approval === "kept") accept();
  const calls: Log = [], sent: string[] = [], warnings: string[] = [], delays: number[] = [];
  const fake = {
    git: async (args: string[]) => ok(args.includes("remote") ? "git@github.com:o/r.git" : HEAD),
    read: async (_index: number) => graph(),
    put: async () => put(),
    view: async (_url: string) => view("MERGED"),
  };
  const reads = () => calls.filter(c => c[2] === "graphql").length;
  const puts = () => calls.filter(c => c.includes("PUT")).length;
  const updates = () => calls.filter(c => c[0] === "bb" && c[2] === "update");
  const deps = {
    store, instanceState: createInstanceState(), now: () => NOW,
    sleep: async (ms: number) => { delays.push(ms); },
    loadReleaseConfig: () => cfg,
    loadPolicy: async () => parsePolicy(JSON.stringify({ version: 1,
      levels: { medium: { chain: ["r"] }, "release-audit": { chain: ["r"], autoFallback: true } },
      routes: { r: { preset: "p", provider: "codex" } } })),
    hooksDir: () => "/no-hooks",
    probes: { roleByThreadId: () => "orchestrator", delegationByThreadId: () => null, hasFreshDispatching: () => false },
    log: { warn: (line: string) => warnings.push(line) },
    cmd: { run: async (file: string, args: string[], opts?: { timeoutMs?: number }) => {
      calls.push([file, ...args]);
      checkCalls(calls);
      if (file === "git") return fake.git(args);
      if (args[1] === "view") return fake.view(args[2]);
      assert.equal(opts?.timeoutMs, 60000);
      return args.includes("PUT") ? fake.put() : fake.read(reads());
    } },
    bbCli: { run: async (args: string[]) => {
      calls.push(["bb", ...args]);
      return ok(JSON.stringify({ task: { key: args[2], title: "Test" }, project: { linkedBbProjectId: "queue" } }));
    } },
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId }),
      send: async (a: { input: { text: string }[] }) => { sent.push(a.input[0].text); },
    },
  } as unknown as ReleaseDeps;
  const queue = (node = "release", status = "pr_open") => {
    store.insertTask({ taskKey: KEY, coordinatorThreadId: "coord", projectId: "queue",
      level: "medium", route: "feature" }, NOW);
    db.prepare("UPDATE task_queue SET node=?, status=? WHERE task_key=?").run(node, status, KEY);
    deps.workGraphMode = "strict";
  };
  const run = async (overrides: Partial<Parameters<typeof runPrMerge>[0]> = {}) => {
    const before = row();
    const count = updates().filter(c => c[3] === KEY).length;
    try {
      return await runPrMerge({ ...input, ...overrides }, deps);
    } finally {
      checkCalls(calls);
      // I5. Only a pump may finish a PR.
      if (!["merging", "merged"].includes(before.pr_state!)) {
        assert.ok(!["merging", "merged"].includes(row().pr_state!));
      }
      assert.equal(updates().filter(c => c[3] === KEY).length, count);
      assert.doesNotMatch(warnings.join("\n"), /private|raw|git@|https:/);
    }
  };
  const refuse = async (code: string, opts: {
    sentPut?: boolean; noRead?: boolean; input?: Parameters<typeof run>[0]; changed?: boolean;
  } = {}) => {
    const before = db.prepare("SELECT * FROM releases").all();
    const start = calls.length;
    const task = store.getTask(KEY);
    let error!: OrchestratorError;
    await assert.rejects(run(opts.input), e => {
      assert.ok(e instanceof OrchestratorError);
      assert.equal(e.code, code, e.message);
      assert.doesNotMatch(e.message + e.hint, /private|raw|git@/);
      error = e;
      return true;
    });
    // I2. Include every column of every release, even an older PR.
    const delta = calls.slice(start);
    assert.equal(delta.filter(c => c.includes("PUT")).length, opts.sentPut ? 1 : 0);
    if (!opts.sentPut && !opts.changed) assert.deepEqual(db.prepare("SELECT * FROM releases").all(), before);
    if (!opts.changed) assert.deepEqual(store.getTask(KEY), task);
    if (opts.noRead) assert.ok(!delta.some(c => c[0] === "gh"));
    return error;
  };
  return { db, store, id, row, insert, deps, configure, snapshot, confirmation, accept,
    calls, sent, delays, warnings, fake, reads, puts, updates, queue, run, refuse,
    tick: () => pumpReleases(deps), pass: () => runRunQueue({ store, workGraphMode: "strict", now: deps.now }),
    task: () => store.getTask(KEY)!,
    due: (n = id) => db.prepare("UPDATE releases SET pr_checked_at=NULL WHERE id=?").run(n),
  };
}
type World = Awaited<ReturnType<typeof setup>>;
function watched(w: World, before: ReturnType<World["row"]>) {
  assert.deepEqual(w.row(), { ...before, pr_state: "open", pr_checked_at: null, pr_closed_at: null, pr_error_count: 0 });
}

test("M1–M5: live, project-only opt-in and latest confirmation, including the first snapshot", async () => {
  const w = await setup("none", { ...enabled, checks: ["true"] });
  await w.refuse("pr-merge-unconfirmed", { noRead: true });
  await w.snapshot();
  assert.deepEqual(w.store.pendingSettingConfirmations().map(c => c.setting), ["demo:allowPrMerge"]);
  await w.refuse("pr-merge-unconfirmed", { noRead: true });
  w.accept();
  const changed = { ...target, branch: "next" };
  for (const [own, defaults] of [[{ ...enabled, target: changed }, { target }], [enabled, { target: changed }]]) {
    w.configure(own, defaults);
    await w.refuse("pr-merge-unconfirmed", { noRead: true });
  }
  for (const own of [{}, { allowPrMerge: false }]) {
    w.configure(own);
    await w.refuse("pr-merge-disabled", { noRead: true });
  }
  const cfg = w.configure({}, { ...enabled, target });
  assert.equal(cfg.warnings[0].message, T_RU("rc.prMergeIgnored"));
  await w.refuse("pr-merge-disabled", { noRead: true });
  await w.snapshot();
  w.configure(enabled);
  await w.snapshot();
  await w.refuse("pr-merge-unconfirmed", { noRead: true });
  w.accept();
  await w.run();
  assert.equal(w.puts(), 1);
  w.configure({ allowPrMerge: "true" });
  await w.refuse("release-config-invalid", { noRead: true });
});

test("M6–M7: one pinned PUT, then exactly the owner's pump and queue transitions", async () => {
  async function complete(owner: boolean) {
    const w = await setup();
    w.queue();
    const before = w.row();
    if (owner) w.due();
    else {
      const res = await w.run();
      assert.deepEqual(res, { ok: true, taskKey: KEY, releaseId: w.id, prUrl: URL, alreadyMerged: false,
        mergeSha: SHA, headMatches: true, targetMatches: true });
      watched(w, before);
      assert.equal(w.puts(), 1);
      assert.equal(w.reads(), 2);
      assert.equal(w.task().status, "pr_open");
      assert.deepEqual(w.calls[0], ["git", "--git-dir=/shared/.git", "remote", "get-url", "--push", "origin"]);
      assert.deepEqual(w.calls[1].slice(-6), ["-f", "owner=o", "-f", "repo=r", "-F", "number=1"]);
    }
    await w.tick();
    await w.pass();
    assert.equal(w.row().pr_state, "merged");
    assert.deepEqual(w.updates(), [["bb", "tasks", "update", KEY, "--status", "done"]]);
    assert.equal(w.sent.filter(line => line.includes("PR влит")).length, 1);
    assert.equal(w.store.listEvents("pr.merged").length, 1);
    assert.deepEqual([w.task().node, w.task().status], ["release", "done"]);
    return [w.row().pr_merge_sha, w.updates(), w.sent, w.task().result_sha];
  }
  assert.deepEqual(await complete(false), await complete(true));
});

test("M2/M6: CLI and the owner confirmation RPC on a fake plugin host", async () => {
  const w = await setup();
  const { host, coordId, store } = await createPluginHarness({ onTasksShow: () => fail, cmd: w.deps.cmd });
  const { harness } = host;
  await harness.setSettings({ release: JSON.stringify({ projects: { demo: { ...enabled, target } } }) });
  const { id } = store.insertRelease({
    taskKey: KEY, projectId: "queue", coordinatorThreadId: coordId, settingsProjectId: "demo",
    repoPath: "/removed-copy", commonDir: "/shared/.git", branch: "feat", targetAction: "pr", targetBranch: "main",
  });
  store.updateRelease(id, { status: "published", publishedSha: HEAD, publishBranch: "feat", prUrl: URL });
  store.initPrTracking(id);
  const cli = () => harness.runCli(["pr-merge", KEY, "--json"], { threadId: coordId });
  const pending = await cli();
  assert.equal(JSON.parse(pending.stdout).error.code, "pr-merge-unconfirmed");
  assert.equal(w.reads(), 0);
  const item = await settingChange(harness, "demo:allowPrMerge");
  assert.deepEqual(await decideSettingChange(harness, item, "accept"), { ok: true });
  const res = await cli();
  assert.equal(res.exitCode, 0, res.stdout);
  assert.deepEqual(JSON.parse(res.stdout), { ok: true, taskKey: KEY, releaseId: id, prUrl: URL,
    alreadyMerged: false, mergeSha: SHA, headMatches: true, targetMatches: true });
  assert.equal(w.puts(), 1);
  assert.equal(store.getRelease(id)?.pr_state, "open");
  checkCalls(w.calls);
});

test("M8–M10: newest release, coordinator lineage and latest URL owner", async () => {
  const w = await setup();
  const newer = w.insert();
  for (const status of ["auditing", "publishing", "rejected", "failed"]) {
    w.db.prepare("UPDATE releases SET status=? WHERE id=?").run(status, newer);
    await w.refuse("pr-merge-not-ready", { noRead: true });
  }
  w.store.updateRelease(newer, { status: "published" });
  const successor = { caller: { ...caller, threadId: "next" } };
  await w.refuse("pr-foreign", { input: successor, noRead: true });
  w.store.metaSet("coord_failover:coord", JSON.stringify({ state: "done", targetThreadId: "next" }));
  assert.equal((await w.run(successor)).releaseId, newer);
  w.insert(OTHER);
  await w.refuse("pr-foreign", { noRead: true });
});

test("M11–M12, M14, M21: branches, fork, both OIDs, conflicts before CI, draft, review and status", async () => {
  const w = await setup();
  for (const [code, cases] of Object.entries({
    "pr-foreign": [{ isCrossRepository: true }, { headRefName: "other" }, { baseRefName: "other" }],
    "pr-head-moved": [{ headRefOid: SHA }, { lastOid: SHA }],
    "pr-conflict": [{ mergeable: "CONFLICTING", checks: null }, { mergeStateStatus: "DIRTY", checks: null }],
    "pr-closed": [{ state: "CLOSED" }],
    "pr-blocked": [{ isDraft: true }, { reviewDecision: "REVIEW_REQUIRED" }, { reviewDecision: "CHANGES_REQUESTED" },
      ...["UNSTABLE", "HAS_HOOKS", "BLOCKED", "BEHIND", "future"].map(mergeStateStatus => ({ mergeStateStatus }))],
  })) {
    for (const fields of cases) {
      w.fake.read = async () => graph(fields);
      await w.refuse(code);
    }
  }
});

test("M13: reread after 409 or 405, sanitized rejection, graph unchanged", async () => {
  for (const status of [409, 405]) {
    const w = await setup();
    w.queue();
    const before = w.row();
    w.fake.put = async () => put(status);
    w.fake.read = async i => graph({ headRefOid: i === 2 && status === 409 ? SHA : HEAD });
    const e = await w.refuse(status === 409 ? "pr-head-moved" : "pr-merge-rejected", { sentPut: true });
    if (status === 405) assert.match(e.message, /Denied token=\*\*\*/);
    else assert.doesNotMatch(e.hint!, /release/);
    watched(w, before);
  }
});

test("M15–M18: aggregate CI, optional failures, five names at most, exact grace boundary", async () => {
  const w = await setup();
  for (const mergeStateStatus of ["CLEAN", "UNSTABLE"]) {
    for (const [checks, code] of Object.entries({ FAILURE: "pr-checks-failed", ERROR: "pr-checks-failed",
      EXPECTED: "pr-checks-pending", PENDING: "pr-checks-pending", future: "pr-blocked" })) {
      w.fake.read = async () => graph({ checks, mergeStateStatus });
      await w.refuse(code);
    }
  }
  for (const count of [1, 0, 7]) {
    const names = Array.from({ length: count }, (_, i) => i
      ? { state: "ERROR", context: "job" + i } : { conclusion: "FAILURE", name: "optional token=private" });
    w.fake.read = async () => graph({ checks: "FAILURE" }, names);
    const e = await w.refuse("pr-checks-failed");
    if (count) assert.match(e.message, /optional token=\*\*\*/);
    if (count > 5) assert.match(e.message, /job4/);
    assert.doesNotMatch(e.message, /job5/);
  }
  w.fake.read = async () => graph({ checks: null });
  w.deps.now = () => NOW - 1;
  await w.refuse("pr-checks-pending");
  w.deps.now = () => NOW;
  await w.run();
  assert.equal(w.puts(), 1);
});

test("M19–M20: shared push origin only, missing worktree, provider change and mirror boundary", async () => {
  const w = await setup();
  for (const remote of ["other/o/r", "github.com/other/r", "github.com/o/other", "localhost/r"]) {
    w.fake.git = async () => ok("https://private@" + remote);
    await w.refuse("pr-foreign", { noRead: true });
  }
  w.fake.git = async () => fail;
  await w.refuse("pr-foreign", { noRead: true });
  w.fake.git = async () => ok("https://GitHub.com/O/R.git");
  w.db.prepare("UPDATE releases SET common_dir=''").run();
  await w.refuse("pr-foreign", { noRead: true });
  w.db.prepare("UPDATE releases SET common_dir='/shared/.git'").run();
  await w.run();
  w.fake.git = async args => ok(args[0] === "--git-dir=/shared/.git" ? "git@github.com:o/r.git" : "git@github.com:o/work.git");
  await w.run();
  w.store.updateRelease(w.id, { prUrl: URL.replace("/r/", "/work/") });
  await w.refuse("pr-foreign", { noRead: true });

  const mirror = await setup("kept", { ...enabled, prProvider: command });
  mirror.fake.git = async () => ok("git@github.com:o/other.git");
  mirror.configure(enabled);
  await mirror.refuse("pr-merge-unconfirmed", { noRead: true });
  await mirror.snapshot();
  mirror.accept();
  await mirror.refuse("pr-foreign", { noRead: true });
  mirror.fake.git = async () => ok("git@github.com:o/r.git");
  await mirror.run();
  assert.equal(mirror.puts(), 1);
});

test("M22–M23: UNKNOWN retries the entire decision, at most five reads", async () => {
  for (const end of ["ok", "unknown", "moved"]) {
    const w = await setup();
    w.fake.read = async n => graph(end === "ok" && n >= 3 ? {} :
      { mergeStateStatus: "UNKNOWN", headRefOid: n === 2 && end === "moved" ? SHA : HEAD });
    if (end === "ok") {
      await w.run();
      assert.equal(w.calls.findIndex(c => c.includes("PUT")), 4);
    } else {
      await w.refuse(end === "unknown" ? "pr-state-unknown" : "pr-head-moved");
      assert.equal(w.reads(), end === "unknown" ? 5 : 2);
    }
    assert.deepEqual(w.delays, Array(end === "unknown" ? 4 : end === "ok" ? 2 : 1).fill(3000));
  }
});

test("M24–M25: already merged locally or remotely, exact mismatch warnings", async () => {
  const w = await setup();
  w.queue("code", "running");
  for (const state of ["merging", "merged"]) {
    w.db.prepare("UPDATE releases SET pr_state=?, pr_merge_sha=?").run(state, SHA);
    const res = await w.run();
    assert.deepEqual([res.alreadyMerged, res.mergeSha, res.headMatches, res.targetMatches], [true, SHA, null, null]);
    assert.doesNotMatch(formatPrMerge(res, T_RU), /Внимание/);
    assert.equal(w.calls.length, 0);
  }
  w.deps.workGraphMode = "off";
  for (const state of ["open", "error"]) {
    for (const change of [{}, { headRefOid: SHA }, { baseRefName: "other" }]) {
      w.db.prepare("UPDATE releases SET pr_state=?, pr_checked_at=?, pr_error_count=2").run(state, NOW);
      const before = w.row();
      w.fake.read = async () => graph({ state: "MERGED", ...change });
      const res = await w.run();
      assert.deepEqual([res.alreadyMerged, res.headMatches, res.targetMatches],
        [true, !change.headRefOid, !change.baseRefName]);
      assert.equal(formatPrMerge(res, T_RU).includes("Внимание"), !!(change.headRefOid || change.baseRefName));
      watched(w, before);
    }
  }
  assert.equal(w.puts(), 0);
});

test("M26–M27: read failures and uncertain transport, one reread even after an exception", async () => {
  const w = await setup();
  for (const response of [fail, { ...graph(), timedOut: true }, ok("private"), ok(JSON.stringify({
    ...JSON.parse(graph().stdout), errors: [{ message: "private" }],
  }))]) {
    w.fake.read = async () => response;
    await w.refuse("pr-read-failed");
  }
  for (const after of ["MERGED", "OPEN", "failed", "confirmed"]) {
    const x = await setup();
    const before = x.row();
    x.fake.put = async () => { if (after === "confirmed") return put(); throw Error("private"); };
    x.fake.read = async i => i === 1 ? graph() : after === "failed" || after === "confirmed" ? fail : graph({ state: after });
    if (after === "MERGED") assert.equal((await x.run()).mergeSha, SHA);
    else if (after === "confirmed") {
      const res = await x.run();
      assert.deepEqual([res.mergeSha, res.headMatches, res.targetMatches], [null, null, null]);
    } else await x.refuse("pr-merge-unclear", { sentPut: true });
    watched(x, before);
    assert.equal(x.reads(), 2);
  }
});

function barrier() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, hold: async () => { enter(); await wait; } };
}

test("M28: concurrent commands and owner race, one transition even after retry", async () => {
  const w = await setup();
  const gate = barrier();
  w.fake.read = async () => { await gate.hold(); return graph(); };
  const first = w.run();
  await gate.entered;
  await w.refuse("pr-merge-not-ready", { input: { taskKey: "demo-1" }, noRead: true });
  gate.release();
  await first;
  assert.equal(w.puts(), 1);
  for (const transport of [false, true]) {
    const x = await setup();
    x.fake.put = async () => transport ? fail : put(405);
    await x.refuse(transport ? "pr-merge-unclear" : "pr-merge-rejected", { sentPut: true });
    x.fake.read = async () => graph({ state: "MERGED" });
    assert.equal((await x.run()).alreadyMerged, true);
    assert.equal(x.puts(), 1);
    await x.tick();
    await x.tick();
    assert.equal(x.store.listEvents("pr.merged").length, 1);
  }
});

test("M29: live opt-out, cancellation, graph, latest release and CAS before dispatch", async () => {
  for (const change of ["disable", "abort", "strict", "closed_final", "shadow", "new", "cas"]) {
    const w = await setup();
    const controller = new AbortController();
    w.queue();
    let expected = w.row();
    w.fake.read = async () => {
      if (change === "disable") w.configure({});
      if (change === "abort") controller.abort();
      if (change === "strict" || change === "shadow") {
        w.db.prepare("UPDATE task_queue SET status='running'").run();
        w.deps.workGraphMode = change;
      }
      if (change === "closed_final") w.store.transitionPrState(w.id, ["open"], "closed_final");
      if (change === "new") w.insert();
      if (change === "cas") w.store.transitionPrState = () => false;
      expected = w.row();
      return graph();
    };
    if (change === "shadow") {
      await w.run();
      assert.equal(w.puts(), 1);
    } else {
      await w.refuse(change === "disable" ? "pr-merge-disabled" : "pr-merge-not-ready",
        { input: { signal: controller.signal }, changed: true });
      assert.deepEqual(w.row(), expected);
    }
  }
});

test("M29: disposed database and an unconfirmed settings change both prevent PUT", async () => {
  const w = await setup();
  w.fake.read = async () => {
    w.configure({ ...enabled, target: { ...target, branch: "next" } });
    return graph();
  };
  await w.refuse("pr-merge-unconfirmed");
  w.configure(enabled);
  w.fake.read = async () => { w.db.close(); return graph(); };
  await assert.rejects(runPrMerge(input, w.deps), { code: "plugin-disposed" });
  assert.equal(w.puts(), 0);
  assert.equal(w.deps.instanceState!.prMergeLocks.size, 0);
});

test("M30: recovery from the database image at PUT, without another command", async () => {
  for (const state of ["closed", "error"]) {
    const w = await setup();
    w.db.prepare("UPDATE releases SET pr_state=?, pr_closed_at=?").run(state, NOW);
    const before = w.row();
    let image!: Buffer;
    w.fake.put = async () => {
      image = w.db.serialize();
      return put();
    };
    await w.run();
    const recovered = new Database(image);
    databases.push(recovered);
    const store = new DelegationStore(recovered);
    assert.deepEqual(store.getRelease(w.id), { ...before, pr_state: "open", pr_checked_at: null,
      pr_closed_at: null, pr_error_count: 0 });
    await pumpReleases({ ...w.deps, store, instanceState: createInstanceState() });
    assert.equal(store.getRelease(w.id)?.pr_state, "merged");
    assert.equal(w.updates()[0].at(-1), "done");
  }
});

test("M26/M30: reload during a failed read preserves the refusal before PUT", async () => {
  const w = await setup();
  w.fake.read = async () => { w.db.close(); return fail; };
  await assert.rejects(runPrMerge(input, w.deps), { code: "pr-read-failed" });
  assert.equal(w.puts(), 0);
  assert.deepEqual(w.warnings, [`pr-merge ${KEY} pr-read-failed #- -`]);
});

test("M30: reload after dispatching PUT preserves an uncertain outcome", async () => {
  const w = await setup();
  w.fake.put = async () => { w.db.close(); throw Error("disconnected"); };
  w.fake.read = async i => i === 1 ? graph() : fail;
  await assert.rejects(runPrMerge(input, w.deps), { code: "pr-merge-unclear" });
  assert.equal(w.puts(), 1);
  assert.equal(w.reads(), 2);
  assert.deepEqual(w.warnings, [`pr-merge ${KEY} pr-merge-unclear #- -`]);
});

test("M31: byte-exact opened/updated notice with and without permission", async () => {
  for (const existed of [false, true]) {
    for (const permission of ["kept", "pending", "none"] as const) {
      const w = await setup(permission, permission === "none" ? {} : enabled);
      const id = existed ? w.insert() : w.id;
      w.db.prepare("UPDATE releases SET notified_at=NULL WHERE id=?").run(id);
      await w.tick();
      const first = `[orchestrator] PR ${existed ? "обновлён" : "открыт"} ${KEY}: ${URL}; слежу до влития`;
      const hint = permission === "kept" ? "\n" + T_RU("rel.prMergeHint", { taskKey: KEY }) : "";
      const tail = T_RU("rel.postCheck", { msg: T_RU("rel.rescanNoBase") });
      assert.deepEqual(w.sent, [first + hint + "\n" + tail]);
      assert.equal(w.calls.filter(c => c[0] === "gh").length, 0);
    }
  }
});

test("M32: CLI rejects extra args and flags, disabled precedes unsupported", async () => {
  const w = await setup();
  const h = await createPluginHarness({ onTasksShow: () => fail, cmd: w.deps.cmd });
  for (const extra of ["123", "--admin", "--auto", "--sha", "--json"]) {
    const res = await h.host.harness.runCli(["pr-merge", KEY, extra, "--json"], { threadId: h.coordId });
    assert.equal(res.exitCode, 1);
    assert.equal(JSON.parse(res.stdout).error.code, "invalid-arguments");
  }
  for (const layer of [{ target: { action: "push", branch: "main" } }, { prProvider: command },
    { prProvider: { type: "none" } }, { excluded: true }]) {
    const cfg = w.configure({ ...enabled, ...layer });
    if (!("excluded" in layer)) assert.ok(cfg.warnings.some(c => c.message === T_RU("rc.prMergeIgnored")));
    await w.refuse("pr-merge-unsupported", { noRead: true });
    w.configure(layer);
    await w.refuse("pr-merge-disabled", { noRead: true });
  }
  w.configure(enabled);
  w.store.updateRelease(w.id, { prUrl: "https://private@github.com/o/r/pull/1" });
  await w.refuse("pr-merge-unsupported", { noRead: true });
});

test("M33: stale OPEN, CLOSED or last error during and after merge are discarded", async () => {
  for (const during of [true, false]) {
    for (const result of [view("OPEN"), view("CLOSED"), fail]) {
      const w = await setup();
      w.due();
      const poll = barrier(), read = barrier();
      w.fake.view = async () => { await poll.hold(); return result; };
      const tick = w.tick();
      await poll.entered;
      w.fake.read = async () => { await read.hold(); return graph(); };
      const merge = w.run();
      await read.entered;
      if (!during) { read.release(); await merge; }
      const before = w.row();
      poll.release();
      await tick;
      assert.deepEqual(w.row(), before);
      assert.deepEqual(w.sent, []);
      read.release();
      await merge;
      w.fake.view = async () => view("MERGED");
      await w.tick();
      assert.equal(w.row().pr_state, "merged");
    }
  }
});

test("M34: lock skips only its own poll, including a lock taken after tick start", async () => {
  for (const late of [false, true]) {
    const w = await setup();
    w.due();
    const before = w.row();
    const other = URL + "2";
    const second = w.insert(OTHER, other);
    w.due(second);
    const blocker = barrier();
    w.fake.git = async () => { await blocker.hold(); return ok("git@github.com:o/r.git"); };
    w.fake.view = async () => view("OPEN");
    let merge!: ReturnType<World["run"]>;
    if (late) {
      const load = w.deps.loadReleaseConfig;
      let started = false;
      const tracked = w.store.trackedPrReleases.bind(w.store);
      w.store.trackedPrReleases = () => {
        const rows = tracked();
        w.deps.loadReleaseConfig = () => {
          if (!started) { started = true; merge = w.run(); }
          return load();
        };
        return rows;
      };
    } else {
      merge = w.run();
      await blocker.entered;
    }
    await w.tick();
    assert.deepEqual(w.calls.filter(c => c[2] === "view").map(c => c[3]), [other]);
    assert.deepEqual(w.row(), before);
    assert.equal(w.row(second).pr_checked_at, NOW);
    blocker.release();
    await merge;
  }
});

test("M34: a merge on B never invalidates an in-flight poll on A", async () => {
  for (const during of [true, false]) {
    for (const state of ["OPEN", "MERGED", "error"]) {
      const w = await setup();
      const a = w.insert(OTHER, URL + "2");
      w.due(a);
      w.db.prepare("UPDATE releases SET pr_error_count=0 WHERE id=?").run(a);
      const poll = barrier(), read = barrier();
      w.fake.view = async () => { await poll.hold(); return state === "error" ? fail : view(state); };
      const tick = w.tick();
      await poll.entered;
      w.fake.git = async () => { await read.hold(); return ok("git@github.com:o/r.git"); };
      const merge = w.run();
      await read.entered;
      if (!during) { read.release(); await merge; }
      poll.release();
      await tick;
      assert.equal(w.row(a).pr_checked_at, NOW);
      assert.equal(w.row(a).pr_error_count, state === "error" ? 1 : 0);
      assert.equal(w.row(a).pr_state, state === "MERGED" ? "merged" : "open");
      read.release();
      await merge;
    }
  }
});

function prepareRelease(w: World, taskKey: string) {
  const d = w.store.insert({ taskKey, projectId: "queue", coordinatorThreadId: "coord", level: "medium",
    route: "r", preset: "p", provider: "codex" });
  w.store.setRoundResult(d.id, { branch: "feat", sha: HEAD, commits: 1, dirty: false });
  w.store.setStatus(d.id, "done");
  w.store.setMerged(d.id, { into: "feat", sha: HEAD });
}

test("M35: release and merge exclude each other per task, exceptions release the lock", async () => {
  const w = await setup();
  prepareRelease(w, KEY);
  prepareRelease(w, OTHER);
  const read = barrier();
  w.fake.git = async () => { await read.hold(); return ok("git@github.com:o/r.git"); };
  const merge = w.run();
  await read.entered;
  await assert.rejects(runRelease(input, w.deps), {
    code: "release-refused", message: T_RU("rel.prMergeInProgress", { taskKey: KEY }),
  });
  await w.refuse("pr-merge-not-ready", { noRead: true });
  const held = barrier();
  w.deps.threads.get = async () => { await held.hold(); throw Error("inside release"); };
  const other = runRelease({ ...input, taskKey: OTHER }, w.deps);
  await held.entered;
  held.release();
  await assert.rejects(other, /inside release/);
  assert.equal(w.store.latestReleaseByTask(OTHER), undefined);
  read.release();
  await merge;
  const gate = barrier();
  w.deps.threads.get = async () => { await gate.hold(); throw Error("inside release"); };
  const release = runRelease(input, w.deps);
  await gate.entered;
  await w.refuse("pr-merge-not-ready", { noRead: true });
  assert.equal(w.store.latestReleaseByTask(KEY)?.id, w.id);
  gate.release();
  await assert.rejects(release, /inside release/);
  w.fake.read = async () => graph({ mergeable: "UNKNOWN" });
  w.deps.sleep = async () => { throw Error("interrupted"); };
  await assert.rejects(w.run(), /interrupted/);
  assert.equal(w.deps.instanceState!.prMergeLocks.size, 0);
});

test("M35a: the copy lock refuses the second release, the first still excludes pr-merge", async t => {
  const w = await setup();
  prepareRelease(w, KEY);
  const repo = mkdtempSync(join(tmpdir(), "pr-merge-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const gitDir = join(repo, ".git");
  mkdirSync(gitDir);
  const gate = barrier();
  const bbRun = w.deps.bbCli.run;
  w.deps.bbCli.run = async (args, opts) => args[0] === "project"
    ? ok(JSON.stringify([{ id: "queue", sources: [{ type: "local_path", path: repo, isDefault: true }] }]))
    : bbRun(args, opts);
  w.deps.threads.get = async ({ threadId }) => ({ id: threadId, environmentPath: repo });
  w.fake.git = async args => {
    if (args.includes("worktree")) return ok(`worktree ${repo}\0\0`);
    if (args.includes("--absolute-git-dir") || args.includes("--git-common-dir")) return ok(gitDir);
    if (args.includes("status")) { await gate.hold(); return ok(" M dirty"); }
    return ok(HEAD);
  };
  const first = runRelease(input, w.deps);
  await Promise.race([gate.entered, first]);
  try {
    await assert.rejects(runRelease(input, w.deps), { code: "merge-in-progress" });
    await w.refuse("pr-merge-not-ready", { noRead: true });
  } finally {
    gate.release();
    await assert.rejects(first, { code: "dirty-coordinator" });
  }
  assert.equal(w.deps.instanceState!.prMergeLocks.size, 0);
});

test("M35b: the second release still excludes pr-merge when the first finishes", async () => {
  const w = await setup();
  prepareRelease(w, KEY);
  const a = barrier(), b = barrier();
  w.deps.threads.get = async () => { await a.hold(); throw Error("first"); };
  const first = runRelease(input, w.deps);
  await Promise.race([a.entered, first]);
  w.deps.threads.get = async () => { await b.hold(); throw Error("second"); };
  const second = runRelease(input, w.deps);
  await Promise.race([b.entered, second]);
  a.release();
  await assert.rejects(first, /first/);
  await w.refuse("pr-merge-not-ready", { noRead: true });
  b.release();
  await assert.rejects(second, /second/);
  assert.equal(w.deps.instanceState!.prMergeLocks.size, 0);
});

test("M36a,c,d,e: strict graph uses queue project, permission uses settings project", async () => {
  for (const [node, status] of [["release", "running"], ["release", "stalled"], ["code", "running"], ["release", "queued"]]) {
    const w = await setup();
    w.queue(node, status);
    w.deps.workGraphMode = id => id === "queue" ? "strict" : "off";
    const e = await w.refuse("pr-merge-not-ready", { noRead: true });
    if (status === "stalled") {
      assert.match(e.hint!, /resume DEMO-1/);
      assert.doesNotMatch(e.hint!, /release/);
    } else if (status === "queued") {
      assert.match(e.hint!, /дождитесь выкладки задачи/i);
      assert.doesNotMatch(e.hint!, /минут/);
      w.deps.t = createT("en");
      const en = await w.refuse("pr-merge-not-ready", { noRead: true });
      assert.match(en.hint!, /wait for .*task.*release/i);
      assert.doesNotMatch(en.hint!, /minute/);
    } else {
      assert.equal(e.hint, T_RU("prm.minute"));
    }
    for (const mode of ["off", "shadow"] as const) {
      w.deps.workGraphMode = id => id === "queue" ? mode : "strict";
      await w.run();
    }
    assert.equal(w.puts(), 2);
  }
});

test("M36b: polling sees the reopened PR before resume, after resume or only after the queue pass", async () => {
  for (const poll of ["before-resume", "after-resume", "still-closed"]) {
    const w = await setup();
    w.queue();
    w.due();
    w.fake.view = async () => view("CLOSED");
    await w.tick();
    assert.equal(w.row().pr_state, "closed");
    await w.pass();
    assert.equal(w.task().status, "stalled");
    const pollOpen = async () => {
      w.due();
      w.fake.view = async () => view("OPEN");
      await w.tick();
      assert.equal(w.row().pr_state, "open");
    };
    if (poll === "before-resume") await pollOpen();
    await runResume(KEY, undefined, { store: w.store, workGraphMode: "strict", now: w.deps.now,
      ctx: { threadId: "coord" } as Parameters<typeof runResume>[2]["ctx"] });
    assert.equal(w.task().status, "running");
    await w.refuse("pr-merge-not-ready", { noRead: true });
    if (poll === "after-resume") await pollOpen();
    const closed = poll === "still-closed";
    assert.equal(w.row().pr_state, closed ? "closed" : "open");
    await w.pass();
    assert.equal(w.task().status, closed ? "stalled" : "pr_open");
    if (closed) await w.refuse("pr-merge-not-ready", { noRead: true });
    else {
      await w.run();
      assert.equal(w.puts(), 1);
    }
  }
});

test("I1: missing GitHub fields fail closed, only an explicit null rollup means no checks", async () => {
  const w = await setup();
  const address = { host: "github.com", owner: "o", repo: "r", number: "1" };
  const row = { published_sha: HEAD, publish_branch: "feat", target_branch: "main", updated_at: NOW - 120000 };
  async function verdict(response: BbCliResult) {
    w.fake.read = async () => response;
    const pr = await readPrForMerge(w.deps, address, 60000);
    assert.ok(pr);
    return judgePrMerge(pr, row, NOW);
  }
  assert.equal(await verdict(graph()), "merge");
  assert.equal(await verdict(graph({ checks: null })), "merge");
  const commit = "commits.nodes.0.commit";
  const rollup = commit + ".statusCheckRollup";
  for (const path of ["state", "isCrossRepository", "headRefName", "baseRefName", "headRefOid",
    "isDraft", "mergeable", "mergeStateStatus", "reviewDecision", "commits", "commits.nodes",
    commit, commit + ".oid", rollup, rollup + ".state"]) {
    const body = JSON.parse(graph().stdout);
    const parts = path.split(".");
    const field = parts.pop()!;
    const parent = parts.reduce((obj, key) => obj[key], body.data.repository.pullRequest);
    assert.ok(Object.hasOwn(parent, field), path);
    delete parent[field];
    const result = await verdict(ok(JSON.stringify(body)));
    assert.notEqual(result, "merge", path);
    if (path === rollup) assert.equal(result, "pr-blocked");
  }
});

test("I1: exhaustive allowlist over the full product, including unfamiliar values", () => {
  const row = { published_sha: HEAD, publish_branch: "feat", target_branch: "main", updated_at: NOW };
  const axes = {
    state: ["OPEN", "MERGED", "CLOSED", "?"],
    isCrossRepository: [false, true, undefined],
    headRefName: ["feat", "other", undefined], baseRefName: ["main", "other", undefined],
    headRefOid: [HEAD, SHA, undefined], lastOid: [HEAD, SHA, undefined], isDraft: [false, true, undefined],
    mergeable: ["MERGEABLE", "CONFLICTING", "UNKNOWN", "?"],
    mergeStateStatus: ["CLEAN", "DIRTY", "UNKNOWN", "BLOCKED", "BEHIND", "HAS_HOOKS", "UNSTABLE", "DRAFT", "?"],
    checks: ["SUCCESS", null, "FAILURE", "ERROR", "PENDING", "EXPECTED", "?", undefined],
    reviewDecision: [null, "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", "?", undefined],
  };
  const entries = Object.entries(axes);
  const pr: Parameters<typeof judgePrMerge>[0] = { ...clean };
  let allowed = 0;
  function walk(i: number) {
    if (i < entries.length) {
      const [key, values] = entries[i];
      for (const value of values) {
        Reflect.set(pr, key, value);
        walk(i + 1);
      }
      return;
    }
    for (const age of [119999, 120000]) {
      const expected = pr.state === "OPEN" && pr.isCrossRepository === false &&
        pr.headRefName === "feat" && pr.baseRefName === "main" && pr.headRefOid === HEAD &&
        pr.lastOid === HEAD && pr.isDraft === false && pr.mergeable === "MERGEABLE" &&
        pr.mergeStateStatus === "CLEAN" && (pr.reviewDecision === null || pr.reviewDecision === "APPROVED") &&
        (pr.checks === "SUCCESS" || (pr.checks === null && age >= 120000));
      const actual = judgePrMerge(pr, row, NOW + age) === "merge";
      if (actual !== expected) assert.fail(JSON.stringify({ pr, age, actual, expected }));
      if (actual) allowed++;
    }
  }
  walk(0);
  assert.equal(allowed, 6);
});
