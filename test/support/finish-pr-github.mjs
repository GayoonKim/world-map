import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const [command, action, value, ...args] = process.argv.slice(2);
const number = command === "api" ? process.argv.find(arg => arg.startsWith("number="))?.slice(7) : value;
const path = process.env.TEST_PULLS;
const states = JSON.parse(readFileSync(path, "utf8"));
const pull = states[number];
const git = (...args) => execFileSync("git", ["--git-dir", process.env.TEST_REMOTE, ...args], { encoding: "utf8" }).trim();
appendFileSync(process.env.TEST_CALLS, JSON.stringify([command, action, number ?? process.argv.at(-1)]) + "\n");
if (!pull) process.exit(2);
const url = "https://github.com/worldmap-fixture/photos/pull/" + number;
if (command === "pr" && action === "view") {
  if (pull.merged && pull.postMergeViewFailures > 0) {
    pull.postMergeViewFailures--;
    writeFileSync(path, JSON.stringify(states));
    process.exit(1);
  }
  console.log(JSON.stringify({ number: Number(number), url, state: pull.merged ? "MERGED" : "OPEN",
    mergedAt: pull.merged ? "2026-01-01T00:00:00Z" : null, headRefOid: pull.head, baseRefName: "main",
    mergeCommit: pull.merged ? { oid: pull.head } : null, reviewDecision: "APPROVED" }));
} else if (command === "api") {
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    number: Number(number), url, state: pull.merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: pull.head,
    baseRefName: "main", baseRefOid: git("rev-list", "--max-parents=0", "main"),
    baseRef: { name: "main", target: { oid: git("rev-parse", "main") } },
    mergeCommit: pull.merged ? { oid: pull.head } : null,
  } } } }));
} else if (command === "pr" && action === "checks") {
  if (pull.checksFail) process.exit(1);
  if (pull.noRequiredChecks) {
    console.error("no required checks reported on the 'feature' branch");
    process.exit(1);
  }
  if (pull.next) {
    pull.head = pull.next;
    writeFileSync(path, JSON.stringify(states));
  }
} else if (command === "pr" && action === "merge") {
  if (pull.merged || args[args.indexOf("--match-head-commit") + 1] !== pull.head) process.exit(1);
  git("update-ref", "refs/heads/main", pull.head);
  pull.merged = true;
  writeFileSync(path, JSON.stringify(states));
  if (pull.interrupt) process.kill(process.ppid, "SIGTERM");
} else process.exit(2);
