/** Release §2 r11.45. Only the watcher completes a release or moves a task. */
import { maskCommandOutput } from "./commands.js";
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import {
  instOf, normalizeGitRemoteUrl, requireReleaseConfig, type ReleaseDeps, type ReleaseInput,
} from "./release.js";
import { resolveProject, type ReleaseConfig } from "./release-config.js";
import { normalizeTaskKey, type ReleaseRow } from "./store.js";
import { prMergePermission } from "./trust.js";

export const PR_CHECKS_GRACE_MS = 120_000;
export const PR_UNKNOWN_READS = 5;
export const PR_UNKNOWN_DELAY_MS = 3_000;

type Input = Pick<ReleaseInput, "taskKey" | "caller" | "signal">;
type Published = ReleaseRow & { pr_url: string; published_sha: string; publish_branch: string };
const fullSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);

function parsePrUrl(url: string) {
  const match = /^https:\/\/([a-z0-9][a-z0-9.-]*)\/([a-z0-9_-]+)\/([a-z0-9_.-]+)\/pull\/([1-9]\d*)$/i.exec(url);
  if (!match || match[3] === "." || match[3] === ".." || Number(match[4]) > 2147483647) return null;
  const [, host, owner, repo, number] = match;
  return { host, owner, repo, number };
}
type Address = NonNullable<ReturnType<typeof parsePrUrl>>;

const QUERY = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      state isCrossRepository headRefName headRefOid baseRefName isDraft
      mergeable mergeStateStatus reviewDecision mergeCommit { oid }
      commits(last:1) { nodes { commit {
        oid statusCheckRollup {
          state contexts(first:100) { nodes {
            ... on CheckRun { name conclusion }
            ... on StatusContext { context state }
          } }
        }
      } } }
    }
  }
}`;

interface PrView {
  state: unknown;
  isCrossRepository: unknown;
  headRefName: unknown;
  baseRefName: unknown;
  headRefOid: unknown;
  lastOid: unknown;
  isDraft: unknown;
  mergeable: unknown;
  mergeStateStatus: unknown;
  reviewDecision: unknown;
  checks: unknown;
  failures: string[];
  mergeSha: string | null;
}

function failedNames(nodes: unknown): string[] {
  const names: string[] = [];
  if (Array.isArray(nodes)) {
    for (const n of nodes) {
      const name = n?.name ?? n?.context;
      if (typeof name === "string" && ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED",
        "STARTUP_FAILURE", "STALE"].includes(n.conclusion ?? n.state)) {
        names.push(maskCommandOutput(name));
        if (names.length === 5) break;
      }
    }
  }
  return names;
}

export async function readPrForMerge(
  deps: ReleaseDeps, { host, owner, repo, number }: Address, timeoutMs: number,
): Promise<PrView | null> {
  try {
    const r = await deps.cmd.run("gh", [
      "api", "graphql", "--hostname", host, "-f", `query=${QUERY}`,
      "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`,
    ], { timeoutMs });
    if (r.exitCode !== 0 || r.timedOut || r.signal || r.spawnError) return null;
    const body = JSON.parse(r.stdout);
    const pr = body?.data?.repository?.pullRequest;
    if (!pr || typeof pr !== "object" || Array.isArray(pr) || "errors" in body) return null;
    const nodes = pr.commits?.nodes;
    const last = Array.isArray(nodes) && nodes.length === 1 ? nodes[0]?.commit : undefined;
    const rollup = last?.statusCheckRollup;
    return {
      state: pr.state, isCrossRepository: pr.isCrossRepository,
      headRefName: pr.headRefName, baseRefName: pr.baseRefName, headRefOid: pr.headRefOid,
      lastOid: last?.oid, isDraft: pr.isDraft, mergeable: pr.mergeable,
      mergeStateStatus: pr.mergeStateStatus, reviewDecision: pr.reviewDecision,
      // Only an explicit null rollup means no checks. Missing fields never qualify.
      checks: rollup === null ? null : rollup?.state ?? undefined,
      failures: failedNames(rollup?.contexts?.nodes),
      mergeSha: fullSha(pr.mergeCommit?.oid) ? pr.mergeCommit.oid : null,
    };
  } catch {
    return null;
  }
}

/** No fields survive from a previous read. Order is significant (§2.4). */
export function judgePrMerge(
  pr: PrView, row: Pick<Published, "published_sha" | "publish_branch" | "target_branch" | "updated_at">,
  now: number,
) {
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "pr-closed";
  if (pr.state !== "OPEN") return "pr-blocked";
  if (pr.isCrossRepository !== false || pr.headRefName !== row.publish_branch ||
      pr.baseRefName !== row.target_branch) return "pr-foreign";
  if (pr.headRefOid !== row.published_sha || pr.lastOid !== row.published_sha) return "pr-head-moved";
  if (pr.isDraft !== false) return "pr-blocked";
  if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN") return "pr-state-unknown";
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") return "pr-conflict";
  if (pr.mergeable !== "MERGEABLE") return "pr-blocked";
  switch (pr.checks) {
    case "FAILURE": case "ERROR": return "pr-checks-failed";
    case "PENDING": case "EXPECTED": return "pr-checks-pending";
    case null:
      if (!(now - row.updated_at >= PR_CHECKS_GRACE_MS)) return "pr-checks-pending";
      break;
    case "SUCCESS": break;
    default: return "pr-blocked";
  }
  if (pr.reviewDecision !== null && pr.reviewDecision !== "APPROVED") return "pr-blocked";
  return pr.mergeStateStatus === "CLEAN" ? "merge" : "pr-blocked";
}

function refusal(t: T, code: string, hint = "owner", detail = "") {
  return new OrchestratorError(code, t(`prm.${code}`, { detail }).trimEnd(), t(`prm.${hint}`));
}

function checkRelease(input: Input, deps: ReleaseDeps, config: ReleaseConfig, previous?: Published) {
  const t = deps.t ?? T_RU;
  const { store } = deps;
  const row = store.latestReleaseByTask(input.taskKey);
  const id = row?.settings_project_id;
  if (!row || !id?.trim()) throw refusal(t, "pr-merge-not-ready", "owner", t("prm.missing"));
  const project = resolveProject(config, id);
  const denied = prMergePermission(store, id, project);
  if (denied) throw refusal(t, denied, denied === "pr-merge-unconfirmed" ? "accept" : "owner");
  if (row.status !== "published" || row.target_action !== "pr" || !row.pr_url ||
      !fullSha(row.published_sha) || !row.publish_branch ||
      !["open", "closed", "error", "merging", "merged"].includes(row.pr_state ?? "")) {
    throw refusal(t, "pr-merge-not-ready", "owner", t("prm.unpublished"));
  }
  if (store.latestReleaseByPrUrl(row.pr_url)?.id !== row.id ||
      !store.coordinatorLineage(input.caller.threadId).includes(row.coordinator_thread_id) ||
      project.target.branch !== row.target_branch) throw refusal(t, "pr-foreign");
  if (previous && (row.id !== previous.id || row.settings_project_id !== previous.settings_project_id ||
      row.common_dir !== previous.common_dir || row.pr_url !== previous.pr_url ||
      row.published_sha !== previous.published_sha || row.publish_branch !== previous.publish_branch ||
      row.target_branch !== previous.target_branch || row.updated_at !== previous.updated_at)) {
    throw refusal(t, "pr-merge-not-ready", "retry", t("prm.changed"));
  }
  const published = row as Published;
  if (row.pr_state === "merging" || row.pr_state === "merged") {
    // Never echo a legacy provider URL containing credentials.
    if (!parsePrUrl(row.pr_url)) throw refusal(t, "pr-merge-unsupported");
    return { row: published, done: true } as const;
  }
  const task = store.getTask(input.taskKey);
  const strict = !!task && (typeof deps.workGraphMode === "function"
    ? deps.workGraphMode(task.project_id) : deps.workGraphMode) === "strict";
  if (strict && (task.node !== "release" || task.status !== "pr_open")) {
    const hint = task.status === "stalled" ? t("prm.resume", { taskKey: row.task_key })
      : task.status === "running" ? t("prm.minute") : t("prm.waitForRelease");
    throw new OrchestratorError("pr-merge-not-ready", t("prm.graph", { node: task.node, status: task.status }),
      hint);
  }
  const address = parsePrUrl(row.pr_url);
  if (!address) throw refusal(t, "pr-merge-unsupported");
  return { row: published, done: false, strict, address, timeoutMs: project.timing.prCommandTimeoutSec * 1000 } as const;
}

async function verifyOrigin(deps: ReleaseDeps, row: Published, address: Address) {
  const { host, owner, repo } = address;
  if (row.common_dir?.trim()) {
    try {
      const r = await deps.cmd.run("git", [`--git-dir=${row.common_dir}`, "remote", "get-url", "--push", "origin"]);
      if (r.exitCode === 0 && !r.timedOut && !r.signal && !r.spawnError &&
          normalizeGitRemoteUrl(r.stdout)?.toLowerCase() === `${host}/${owner}/${repo}`.toLowerCase()) return;
    } catch { /* The remote or the exception may contain credentials. */ }
  }
  throw refusal(deps.t ?? T_RU, "pr-foreign");
}

function success(row: Published, alreadyMerged: boolean, pr?: PrView | null, sha?: string | null) {
  return {
    ok: true, taskKey: row.task_key, releaseId: row.id, prUrl: row.pr_url, alreadyMerged,
    mergeSha: sha ?? pr?.mergeSha ?? null,
    headMatches: fullSha(pr?.headRefOid) ? pr.headRefOid === row.published_sha : null,
    targetMatches: typeof pr?.baseRefName === "string" && pr.baseRefName ? pr.baseRefName === row.target_branch : null,
  };
}

export function formatPrMerge(result: ReturnType<typeof success>, t: T) {
  const lines = [t(result.alreadyMerged ? "cli.prMergeAlready" : "cli.prMergeDone", { url: result.prUrl })];
  if (result.headMatches === false) lines.push(t("cli.prMergeHeadWarning"));
  if (result.targetMatches === false) lines.push(t("cli.prMergeTargetWarning"));
  return lines.join("\n");
}

async function putMerge(deps: ReleaseDeps, row: Published, address: Address, timeoutMs: number) {
  const { host, owner, repo, number } = address;
  try {
    const r = await deps.cmd.run("gh", [
      "api", "--include", "--hostname", host, "--method", "PUT",
      `repos/${owner}/${repo}/pulls/${number}/merge`,
      "-f", "merge_method=merge", "-f", `sha=${row.published_sha}`,
    ], { timeoutMs });
    if (r.timedOut || r.signal || r.spawnError) return null;
    const [headers, ...data] = r.stdout.split(/\r?\n\r?\n/);
    const status = /^HTTP\/[\d.]+\s+(\d{3})\b/i.exec(headers)?.[1];
    if (!status) return null;
    let body;
    try {
      body = JSON.parse(data.join("\n\n"));
    } catch { /* A 4xx without a JSON message still counts as a rejection. */ }
    return {
      rejected: status.startsWith("4"),
      merged: body?.merged === true,
      sha: fullSha(body?.sha) ? body.sha : null,
      message: typeof body?.message === "string" ? maskCommandOutput(body.message) : `HTTP ${status}`,
    };
  } catch {
    return null;
  }
}

function blockedReason(t: T, pr: PrView) {
  if (pr.isDraft === true) return t("prm.draft");
  if (pr.reviewDecision === "REVIEW_REQUIRED" || pr.reviewDecision === "CHANGES_REQUESTED") {
    return pr.reviewDecision;
  }
  switch (pr.mergeStateStatus) {
    case "UNSTABLE": case "HAS_HOOKS": case "BLOCKED": case "BEHIND": return pr.mergeStateStatus;
    default: return t("prm.unknown");
  }
}

async function attempt(input: Input, deps: ReleaseDeps, config: ReleaseConfig) {
  const t = deps.t ?? T_RU;
  const initial = checkRelease(input, deps, config);
  const { row } = initial;
  if (initial.done) return success(row, true, null, row.pr_merge_sha);
  const { address, timeoutMs, strict } = initial;
  await verifyOrigin(deps, row, address);
  const checkSignal = () => {
    if (input.signal?.aborted) throw refusal(t, "pr-merge-not-ready", "retry", t("prm.cancelled"));
  };
  const again = strict ? "owner" : "release";
  for (let read = 1; ; read++) {
    checkSignal();
    const pr = await readPrForMerge(deps, address, timeoutMs);
    if (!pr) throw refusal(t, "pr-read-failed", "retry");
    const verdict = judgePrMerge(pr, row, deps.now?.() ?? Date.now());
    if (verdict === "pr-state-unknown" && read < PR_UNKNOWN_READS) {
      if (deps.sleep) await deps.sleep(PR_UNKNOWN_DELAY_MS);
      else await new Promise(resolve => setTimeout(resolve, PR_UNKNOWN_DELAY_MS));
      continue;
    }
    switch (verdict) {
      case "pr-closed": throw refusal(t, verdict, strict ? "owner" : "reopen");
      case "pr-head-moved": case "pr-conflict": throw refusal(t, verdict, again);
      case "pr-checks-failed": throw refusal(t, verdict, again, pr.failures.join(", "));
      case "pr-checks-pending":
        throw new OrchestratorError(verdict, t("prm.pr-checks-pending"), t("prm.watch", { url: row.pr_url }));
      case "pr-blocked": {
        const reason = blockedReason(t, pr);
        throw refusal(t, verdict, reason === "BEHIND" ? again : "owner", reason);
      }
      case "pr-state-unknown": throw refusal(t, verdict, "minute");
      case "merge": case "merged": break;
      default: throw refusal(t, verdict);
    }

    // No await or external call from the last read through dispatch of PUT.
    checkSignal();
    const fresh = checkRelease(input, deps, requireReleaseConfig(input, deps), row);
    if (fresh.done) return success(row, true, null, fresh.row.pr_merge_sha);
    if (!deps.store.transitionPrState(row.id, ["open", "closed", "error"], "open", {
      prCheckedAt: null, prClosedAt: null, prErrorCount: 0,
    })) throw refusal(t, "pr-merge-not-ready", "retry", t("prm.changed"));
    if (verdict === "merged") return success(row, true, pr);

    const put = await putMerge(deps, row, address, fresh.timeoutMs);
    const after = await readPrForMerge(deps, address, fresh.timeoutMs);
    if (put?.merged || after?.state === "MERGED") {
      return success(row, false, after, after ? put?.sha : null);
    }
    if (fullSha(after?.headRefOid)) {
      if (after.headRefOid !== row.published_sha) {
        throw refusal(t, "pr-head-moved", fresh.strict ? "owner" : "release");
      }
      if (put?.rejected) throw refusal(t, "pr-merge-rejected", "owner", put.message);
    }
    throw refusal(t, "pr-merge-unclear", "retry");
  }
}

export async function runPrMerge(input: Input, deps: ReleaseDeps) {
  const key = normalizeTaskKey(input.taskKey);
  const { prMergeLocks, prMergeSeq } = instOf(deps);
  try {
    const config = requireReleaseConfig(input, deps);
    if (prMergeLocks.has(key)) {
      const t = deps.t ?? T_RU;
      throw refusal(t, "pr-merge-not-ready", "retry", t("rel.prMergeInProgress", { taskKey: key }));
    }
    prMergeLocks.set(key, "pr-merge");
    prMergeSeq.set(key, (prMergeSeq.get(key) ?? 0) + 1);
    try {
      return await attempt(input, deps, config);
    } finally {
      prMergeLocks.delete(key);
    }
  } catch (e) {
    const code = e instanceof OrchestratorError ? e.code : "internal-error";
    let row: ReleaseRow | undefined;
    try {
      row = deps.store.latestReleaseByTask(key);
    } catch {
      // Reload may have closed the database. Keep the original refusal or PUT outcome.
    }
    const number = row?.pr_url && parsePrUrl(row.pr_url)?.number;
    const sha = fullSha(row?.published_sha) ? row.published_sha.slice(0, 7) : "-";
    deps.log?.warn?.(`pr-merge ${key} ${code} #${number || "-"} ${sha}`);
    throw e;
  }
}
