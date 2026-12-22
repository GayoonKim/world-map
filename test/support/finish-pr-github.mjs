import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const [command, action, value, ...args] = process.argv.slice(2);
const number = command === "api" ? process.argv.find(arg => arg.startsWith("number="))?.slice(7) : value;
const path = process.env.TEST_PULLS;
const repository = process.env.TEST_REPOSITORY ?? "worldmap-fixture/photos";
const states = JSON.parse(readFileSync(path, "utf8"));
const pull = states[number];
const git = (...args) => execFileSync("git", ["--git-dir", process.env.TEST_REMOTE, ...args], { encoding: "utf8" }).trim();
appendFileSync(process.env.TEST_CALLS, JSON.stringify([command, action, number ?? process.argv.at(-1)]) + "\n");
function output(value) {
  if (process.argv.includes("--include") || process.argv.includes("-i")) {
    process.stdout.write("HTTP/2 200 OK\r\ncontent-type: application/json\r\nx-ratelimit-remaining: 4990\r\n" +
      "x-ratelimit-reset: " + Math.floor(Date.now() / 1000 + 3600) + "\r\n\r\n");
  }
  console.log(JSON.stringify(value));
}
if (command === "api" && process.argv.some(arg => arg.endsWith("/branches/main"))) {
  output({ name: "main", protected: false, commit: { sha: git("rev-parse", "main") } });
  process.exit(0);
}
const batch = process.argv.find(arg => arg.startsWith("query=") && arg.includes("fragment PullFields"));
if (command === "api" && batch) {
  const data = {};
  for (const [, group, items] of batch.matchAll(/(r\d+):repository\([^)]*\)\{([^}]*(?:\}p[^}]*)*)\}/g)) {
    const values = {};
    for (const [, alias, id] of items.matchAll(/(p\d+):pullRequest\(number:(\d+)\)/g)) {
      const state = states[id];
      values[alias] = state ? { number: Number(id), url: "https://github.com/" + repository + "/pull/" + id,
        state: state.merged ? "MERGED" : "OPEN", mergedAt: state.merged ? "2026-01-01T00:00:00Z" : null,
        headRefOid: state.head, baseRefName: "main", mergeCommit: state.merged ? { oid: state.head } : null,
        reviewDecision: state.reviewDecision ?? "APPROVED" } : null;
    }
    data[group] = values;
  }
  appendFileSync(process.env.TEST_CALLS, JSON.stringify(["api", "merged-batch", Object.keys(data).length]) + "\n");
  output({ data });
  process.exit(0);
}
if (!pull) process.exit(2);
const url = "https://github.com/" + repository + "/pull/" + number;
if (command === "pr" && action === "view") {
  if (pull.merged && pull.postMergeViewFailures > 0) {
    pull.postMergeViewFailures--;
    writeFileSync(path, JSON.stringify(states));
    process.exit(1);
  }
  console.log(JSON.stringify({ number: Number(number), url, state: pull.merged ? "MERGED" : "OPEN",
    mergedAt: pull.merged ? "2026-01-01T00:00:00Z" : null, headRefOid: pull.head, baseRefName: "main",
    mergeCommit: pull.merged ? { oid: pull.head } : null, reviewDecision: pull.reviewDecision ?? "APPROVED" }));
} else if (command === "api") {
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    number: Number(number), url, state: pull.merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: pull.head,
    baseRefName: "main", baseRefOid: git("rev-list", "--max-parents=0", "main"),
    baseRef: { name: "main", target: { oid: git("rev-parse", "main") } },
    mergeCommit: pull.merged ? { oid: pull.head } : null, reviewDecision: pull.reviewDecision ?? "APPROVED",
    commits: { nodes: [{ commit: { oid: pull.head, statusCheckRollup: pull.ci === null ? null : { state: pull.ci ?? (pull.checksFail ? "FAILURE" : "SUCCESS") } } }] },
  } } } }));
} else if (command === "pr" && action === "checks") {
  if (pull.checksFail) process.exit(1);
  if (pull.next) {
    pull.head = pull.next;
    writeFileSync(path, JSON.stringify(states));
  }
  if (pull.noRequiredChecks) {
    console.error("no required checks reported on the 'feature' branch");
    process.exit(1);
  }
} else if (command === "pr" && action === "merge") {
  if (pull.merged || args[args.indexOf("--match-head-commit") + 1] !== pull.head) process.exit(1);
  git("update-ref", "refs/heads/main", pull.head);
  pull.merged = true;
  writeFileSync(path, JSON.stringify(states));
  if (pull.interrupt) process.kill(process.ppid, "SIGTERM");
} else process.exit(2);
