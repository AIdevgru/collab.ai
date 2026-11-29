// Use case: tests/use-cases/collab-verify-from-ci-run.md
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { sh } from "../helpers/bare-remote.mjs";
import { setup } from "../helpers/cli-env.mjs";

const CI_YML = "name: CI\non:\n  pull_request:\n    branches: [main]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
const TASKS = [
  { title: "Add slugify", accept: ["slugify('A B') is 'a-b'"], scope: ["src/slug.mjs"], size: "S" },
  { title: "Add truncate", accept: ["truncate works"], scope: ["src/trunc.mjs"], size: "S" },
];

let s;
let ids;
const X = () => ids.codex;
const ok = (r) => assert.equal(r.code, 0, r.out);
const refused = (r, re) => {
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, re);
};
const tasksOf = (env, who) => JSON.parse(env.as("claude", who.claude, ["status", "--json"]).stdout).tasks;
const tasks = () => tasksOf(s, ids);
const owner = (argv, env = {}) => s.run("owner", [...argv, "--pr", "1"], env);
const verifyRun = (run, extra = [], env) => owner(["verify", "T1", "--ci-run", String(run), ...extra], env);
const agentVerify = (who, task, run, extra = [], env) => s.as(who === X() ? "codex" : "claude", who, ["verify", task, "--ci-run", String(run), ...extra], env);
const write = (dir, rel, text) => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};
const short = (sha) => sha.slice(0, 7);
let nextRun = 7001;
/**
 * A finished run of `workflow` at `sha` in `env`'s fake GitHub; returns its id. `jobs` lists its jobs
 * ([{ name, conclusion }]; default one that passed).
 */
function addRun(sha, { status = "completed", conclusion = "success", workflow = "ci.yml", event = "workflow_dispatch", headRepo, jobs } = {}, env = s) {
  const id = nextRun++;
  env.fake.update((st) => {
    (st.repos["o/r"].runs ??= []).push({ id, workflow, headSha: sha, headBranch: "ci/combined", event, status, conclusion, createdAt: new Date().toISOString(), ...(headRepo ? { headRepo } : {}), ...(jobs ? { jobs } : {}) });
  });
  return id;
}
/** A branch on top of T1's head, as a CI-only PR that tests T1 with other work. Returns its commit. */
function onTopOfT1(branch, files) {
  sh(["fetch", "-q", "origin", "collab/pr-1/t1"], s.owner);
  sh(["checkout", "-q", "-B", branch, "FETCH_HEAD"], s.owner);
  for (const [rel, text] of Object.entries(files)) write(s.owner, rel, text);
  sh(["add", "-A"], s.owner);
  sh(["commit", "-q", "-m", `${branch}: test T1 with other work`], s.owner);
  sh(["push", "-q", "origin", branch], s.owner);
  const sha = sh(["rev-parse", "HEAD"], s.owner);
  sh(["checkout", "-q", "main"], s.owner);
  return sha;
}
/** A merge of main and T1's head that adds nothing, as a CI-only PR's merge commit: T1's files exactly. */
function exactMergeOfT1(branch) {
  sh(["fetch", "-q", "origin", "main"], s.owner);
  sh(["fetch", "-q", "origin", "collab/pr-1/t1"], s.owner);
  const head = sh(["rev-parse", "FETCH_HEAD"], s.owner);
  const sha = sh(["commit-tree", `${head}^{tree}`, "-p", "origin/main", "-p", head, "-m", `${branch}: merge T1`], s.owner);
  sh(["push", "-q", "origin", `${sha}:refs/heads/${branch}`], s.owner);
  return sha;
}

before(() => {
  s = setup({ config: { ciWorkflows: ["ci.yml"] }, files: { ".github/workflows/ci.yml": CI_YML } });
  ids = s.start(TASKS);
  ok(s.run("codex", ["join", "1", "--tool", "codex", "--agent", X()]));
  ok(s.as("codex", X(), ["claim", "T1"]));
  write(path.join(s.clone("codex"), ".collab", "wt", "pr1-t1"), "src/slug.mjs", "export const slugify = (s) => s.toLowerCase().replace(/\\s+/g, '-');\n");
  ok(s.as("codex", X(), ["push", "T1"]));
  // The owner grants the agents ci.yml from their own terminal (an agent's session is refused).
  const r = owner(["tests", "local", "--workflows", "ci.yml"]);
  ok(r);
  assert.match(r.out, /PR #1: the tests now run on the agents' machines \(local\): .*, and a task's owner or reviewer may count a passing run of ci\.yml as its verify/);
});
after(() => s.cleanup());

test("inside an agent session, without an agent id, the command is the owner's and is refused", () => {
  const run = addRun(tasks().T1.headSha);
  for (const env of [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "t" }]) {
    refused(verifyRun(run, [], env), /pass --agent <your id> to record a CI run as the task's owner or reviewer; without an agent id, this is the owner's command for their own terminal/);
  }
  assert.equal(tasks().T1.verify.length, 0);
});

test("an agent that is neither the task's owner nor its reviewer can't record its verify, and no agent may allow workflow changes", () => {
  const run = addRun(tasks().T1.headSha);
  refused(agentVerify(ids.claude, "T1", run), new RegExp(`only T1's owner \\(${X()}\\) or its reviewer \\(none\\) can record its verify`));
  refused(agentVerify(X(), "T1", run, ["--allow-workflow-changes"]), /--allow-workflow-changes is the owner's/);
  assert.equal(tasks().T1.verify.length, 0);
});

test("a run that hasn't finished, didn't pass, isn't a CI workflow or ran a fork's code is refused", () => {
  const head = tasks().T1.headSha;
  refused(verifyRun(addRun(head, { status: "in_progress", conclusion: null })), /hasn't finished \(in_progress\)/);
  refused(verifyRun(addRun(head, { conclusion: "failure" })), /didn't pass: it ended failure/);
  refused(verifyRun(addRun(head, { workflow: "lint.yml" })), /isn't one of this repo's CI workflows \(ci\.yml, the ciWorkflows the owner named\)/);
  refused(agentVerify(X(), "T1", addRun(head, { workflow: "lint.yml" })), /isn't one of this repo's CI workflows/);
  refused(verifyRun(addRun(head, { headRepo: "someone/r" })), /tested someone\/r's code, not o\/r's/);
  refused(agentVerify(X(), "T1", addRun(head, { headRepo: "someone/r" })), /tested someone\/r's code/);
  refused(verifyRun("https://github.com/x/y/actions/runs/7001"), /belongs to x\/y, not o\/r/);
  refused(verifyRun("last-green"), /takes a run id or its URL/);
  assert.equal(tasks().T1.verify.length, 0);
});

test("a run of a commit that doesn't contain the task's pushed head is refused", () => {
  const main = sh(["rev-parse", "origin/main"], s.owner);
  refused(verifyRun(addRun(main)), /doesn't contain T1's pushed head/);
  refused(agentVerify(X(), "T1", addRun(main)), /doesn't contain T1's pushed head/);
  assert.equal(tasks().T1.verify.length, 0);
});

test("for an agent, a run that tested the task with other work is refused: it must hold exactly the head's files", () => {
  const head = tasks().T1.headSha;
  const combined = onTopOfT1("ci/with-other-work", { "src/other.mjs": "export const other = 1;\n" });
  refused(agentVerify(X(), "T1", addRun(combined)), new RegExp(`tested ${short(combined)}, whose files differ from T1's pushed head ${short(head)}: it tested other work too\\. .*ask the owner to count this run from their own terminal`));
  assert.equal(tasks().T1.verify.length, 0);
});

test("for an agent, a run of an event that may not test the reported commit (pull_request too) or a run whose jobs all skipped is refused", () => {
  const head = tasks().T1.headSha;
  refused(agentVerify(X(), "T1", addRun(head, { event: "schedule" })), /ran for a schedule event, which may not test the commit GitHub reports\. An agent can count a push or workflow_dispatch run; ask the owner to count this one\./);
  refused(agentVerify(X(), "T1", addRun(head, { event: "pull_request_target" })), /ran for a pull_request_target event/);
  // A pull_request run tested a merge commit whose PR and base can change after it ran.
  refused(agentVerify(X(), "T1", addRun(head, { event: "pull_request" })), /ran for a pull_request event, which may not test the commit GitHub reports/);
  const skipped = [{ name: "lint", conclusion: "skipped" }, { name: "test", conclusion: "skipped" }];
  refused(agentVerify(X(), "T1", addRun(head, { jobs: skipped })), /passed without running a job \(2 jobs, 2 skipped\), so it tested nothing/);
  assert.equal(tasks().T1.verify.length, 0);
});

test("a run whose .github differs from main's is refused until the owner allows it", () => {
  const changed = onTopOfT1("ci/changed-workflow", { ".github/workflows/ci.yml": CI_YML.replace("npm test", "echo skipped") });
  const run = addRun(changed);
  refused(verifyRun(run), /\.github differs from main's.*--allow-workflow-changes/s);
  assert.equal(tasks().T1.verify.length, 0);
});

test("the task's owner records a run of its head, or of a merge that adds nothing, itself, and the summary names skipped jobs", () => {
  const head = tasks().T1.headSha;
  const atHead = addRun(head, { jobs: [{ name: "test", conclusion: "success" }, { name: "deploy-preview", conclusion: "skipped" }] });
  const r = agentVerify(X(), "T1", atHead);
  ok(r);
  assert.match(r.out, new RegExp(`Recorded a passing verify for T1 at ${short(head)}: CI run ${atHead} \\(ci\\.yml\\) passed at ${short(head)} \\(workflow_dispatch; 1 job passed, 1 skipped: deploy-preview\\)\\. You can now submit T1\\.`));
  // Every page of jobs is read: here the one that passed is the 101st.
  const many = [...Array.from({ length: 100 }, (_, i) => ({ name: `shard ${i + 1}`, conclusion: "skipped" })), { name: "test", conclusion: "success" }];
  const paged = agentVerify(X(), "T1", addRun(head, { jobs: many }));
  ok(paged);
  assert.match(paged.out, /\(workflow_dispatch; 1 job passed, 100 skipped: shard 1, shard 2, shard 3 and 97 more\)/);
  // A session bound to the task's owner (collab invite sets COLLAB_AGENT) acts as that agent without --agent.
  const merge = exactMergeOfT1("ci/exact-t1");
  const pushRun = addRun(merge, { event: "push" });
  const bound = s.run("codex", ["verify", "T1", "--ci-run", String(pushRun), "--pr", "1"], { COLLAB_AGENT: X() });
  ok(bound);
  assert.match(bound.out, new RegExp(`CI run ${pushRun} \\(ci\\.yml\\) passed at ${short(merge)}, which has exactly ${short(head)}'s files \\(push; 1 job passed\\)\\. You can now submit T1\\.`));
  // A call the relay runs for a sandboxed agent carries its --agent too.
  const relayed = addRun(merge);
  const m = agentVerify(X(), "T1", relayed, [], { COLLAB_RELAYED: "1" });
  ok(m);
  assert.match(m.out, /\(workflow_dispatch; 1 job passed\)/);
  const entry = tasks().T1.verify.at(-1);
  assert.deepEqual({ sha: entry.sha, by: entry.by, ok: entry.ok, via: entry.via, run: entry.run, runSha: entry.runSha, workflow: entry.workflow },
    { sha: head, by: X(), ok: true, via: "run", run: `https://github.com/o/r/actions/runs/${relayed}`, runSha: merge, workflow: "ci.yml" });
  // Without an agent id, a relayed call is an agent's and is refused.
  refused(verifyRun(relayed, [], { COLLAB_RELAYED: "1" }), /pass --agent <your id>/);
  assert.equal(tasks().T1.verify.length, 4);
});

test("the owner may count a passing run that contains the head with other work, and the task's owner can submit", () => {
  const head = tasks().T1.headSha;
  const combined = onTopOfT1("ci/combined", { "src/other.mjs": "export const other = 1;\n" });
  const run = addRun(combined, { event: "pull_request" });
  const r = verifyRun(`https://github.com/o/r/actions/runs/${run}`);
  ok(r);
  assert.match(r.out, new RegExp(`Recorded a passing verify for T1 at ${short(head)}: CI run ${run} \\(ci\\.yml\\) passed at ${short(combined)}, which contains ${short(head)}\\.`));
  const entry = tasks().T1.verify.at(-1);
  assert.deepEqual({ sha: entry.sha, by: entry.by, ok: entry.ok, via: entry.via, run: entry.run, runSha: entry.runSha },
    { sha: head, by: "owner", ok: true, via: "run", run: `https://github.com/o/r/actions/runs/${run}`, runSha: combined });
  ok(s.as("codex", X(), ["submit", "T1"]));
  assert.equal(tasks().T1.status, "in_review");
});

test("the task's reviewer may record a run too", () => {
  ok(s.as("claude", ids.claude, ["review-claim", "T1"]));
  assert.equal(tasks().T1.reviewer, ids.claude);
  const head = tasks().T1.headSha;
  const run = addRun(head);
  const r = agentVerify(ids.claude, "T1", run);
  ok(r);
  assert.match(r.out, /T1 is in review; this verify counts toward merging it\./);
  assert.equal(tasks().T1.verify.at(-1).by, ids.claude);
});

test("--allow-workflow-changes lets a run with a changed .github count, once the owner has read it", () => {
  ok(s.as("codex", X(), ["claim", "T2"]));
  write(path.join(s.clone("codex"), ".collab", "wt", "pr1-t2"), "src/trunc.mjs", "export const truncate = (s, n) => s.slice(0, n);\n");
  ok(s.as("codex", X(), ["push", "T2"]));
  const head = tasks().T2.headSha;
  sh(["fetch", "-q", "origin", "collab/pr-1/t2"], s.owner);
  sh(["checkout", "-q", "-B", "ci/t2-workflow", "FETCH_HEAD"], s.owner);
  write(s.owner, ".github/workflows/ci.yml", CI_YML.replace("ubuntu-latest", "ubuntu-24.04"));
  sh(["commit", "-q", "-am", "Pin the runner image"], s.owner);
  sh(["push", "-q", "origin", "ci/t2-workflow"], s.owner);
  const run = addRun(sh(["rev-parse", "HEAD"], s.owner));
  sh(["checkout", "-q", "main"], s.owner);
  refused(owner(["verify", "T2", "--ci-run", String(run)]), /\.github differs/);
  ok(owner(["verify", "T2", "--ci-run", String(run), "--allow-workflow-changes"]));
  assert.equal(tasks().T2.verify.at(-1).sha, head);
});

test("for an agent, a run of exactly the head counts until main's .github moves", () => {
  const head = tasks().T2.headSha;
  ok(agentVerify(X(), "T2", addRun(head)));
  const before = tasks().T2.verify.length;
  sh(["checkout", "-q", "main"], s.owner);
  write(s.owner, ".github/workflows/ci.yml", CI_YML.replace("npm test", "npm test -- --strict"));
  sh(["commit", "-q", "-am", "Stricter CI on main"], s.owner);
  sh(["push", "-q", "origin", "main"], s.owner);
  refused(agentVerify(X(), "T2", addRun(head)), /\.github differs from main's.*Only the owner can count such a run, once they have read those changes\./s);
  assert.equal(tasks().T2.verify.length, before);
});

test("collab tests local --workflows grants the agents workflows for the open collabs, from the owner's terminal only; --workflows none takes them back", () => {
  // .collab.json lists ci.yml, but that alone doesn't let the agents record runs.
  const t = setup({ config: { ciWorkflows: ["ci.yml"] }, files: { ".github/workflows/ci.yml": CI_YML, ".github/workflows/lint.yml": CI_YML.replace("npm test", "npm run lint") } });
  try {
    const who = t.start(TASKS);
    ok(t.as("codex", who.codex, ["claim", "T1"]));
    write(path.join(t.clone("codex"), ".collab", "wt", "pr1-t1"), "src/slug.mjs", "export const slugify = (s) => s;\n");
    ok(t.as("codex", who.codex, ["push", "T1"]));
    const head = tasksOf(t, who).T1.headSha;
    const run = addRun(head, {}, t);
    const record = () => t.as("codex", who.codex, ["verify", "T1", "--ci-run", String(run)]);
    const notYet = /the owner hasn't named the CI workflows whose passing runs count as a verify\. Ask them to run, in their own terminal: collab tests local --workflows <file>\.yml --pr 1/;
    refused(record(), notYet);
    refused(t.run("owner", ["tests", "--workflows", "ci.yml"]), /--workflows goes with collab tests remote, or with collab tests local/);
    refused(t.run("owner", ["tests", "remote", "--workflows", "none"]), /--workflows none goes with collab tests local/);
    refused(t.run("owner", ["tests", "local", "--workflows", "e2e.yml"]), /e2e\.yml isn't in \.github\/workflows on main/);
    // Even a workflow .collab.json lists: an agent could run this itself.
    for (const env of [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "t" }]) {
      refused(t.run("owner", ["tests", "local", "--workflows", "ci.yml", "--pr", "1"], env), /letting the agents count CI runs as a task's verify is the owner's call: run, in your own terminal, collab tests local --workflows ci\.yml --pr 1/);
    }
    refused(t.run("owner", ["tests", "local", "--workflows", "ci.yml"], { COLLAB_AGENT: who.codex }), /is the owner's switch; this session is the agent/);
    assert.deepEqual(JSON.parse(t.as("claude", who.claude, ["status", "--json"]).stdout).config.agentRuns, undefined);
    const r = t.run("owner", ["tests", "local", "--workflows", "ci.yml"]);
    ok(r);
    assert.match(r.out, /PR #1: the tests now run on the agents' machines \(local\): collab verify runs `node --test` in each task's worktree, and a task's owner or reviewer may count a passing run of ci\.yml as its verify/);
    assert.match(r.out, /which CI runs the agents may count is set for each collab/);
    const cfg = JSON.parse(t.as("claude", who.claude, ["status", "--json"]).stdout).config;
    assert.deepEqual([cfg.verify, cfg.ciWorkflows, cfg.agentRuns], ["local", ["ci.yml"], ["ci.yml"]]);
    assert.match(t.as("codex", who.codex, ["inbox"]).out, /set the tests to run on the agents' machines, and a task's owner or reviewer may now record a passing run of ci\.yml, at exactly the task's files, as its verify/);
    // Running it again changes nothing.
    assert.match(t.run("owner", ["tests", "local", "--workflows", "ci.yml"]).out, /PR #1: the tests already run on the agents' machines/);
    const v = record();
    ok(v);
    assert.match(v.out, new RegExp(`CI run ${run} \\(ci\\.yml\\) passed at ${short(head)} \\(workflow_dispatch; 1 job passed\\)\\. You can now submit T1\\.`));
    // Taking it back works from the owner's Claude Code session too (/collab tests local --workflows none).
    ok(t.run("owner", ["tests", "local", "--workflows", "none"], { CLAUDECODE: "1" }));
    assert.deepEqual(JSON.parse(t.as("claude", who.claude, ["status", "--json"]).stdout).config.agentRuns, []);
    assert.match(t.as("codex", who.codex, ["inbox"]).out, /stopped the agents counting CI runs as a task's verify/);
    refused(record(), notYet);
    ok(t.as("codex", who.codex, ["submit", "T1"]));
  } finally {
    t.cleanup();
  }
});
