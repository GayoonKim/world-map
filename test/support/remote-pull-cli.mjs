import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const [logging, command, ...args] = process.argv.slice(2);
const root = process.env.WORLDMAP_PULL_FIXTURE_ROOT;
const pulls = JSON.parse(readFileSync(join(root, "pulls.json"), "utf8"));
async function readPull(number, repository) {
  const value = pulls[number];
  if (!value || value.url !== "https://github.com/" + repository + "/pull/" + number) return null;
  if (logging !== "none") {
    const event = logging === "number" ? number : JSON.stringify({ number, state: value.state });
    appendFileSync(join(root, "pull-reads.jsonl"), event + "\n");
  }
  const gate = join(root, "pull-response-gate");
  if (number === 2 && existsSync(gate)) {
    writeFileSync(join(root, "pull-requested"), "");
    const deadline = Date.now() + 6_500;
    while (existsSync(gate) && Date.now() < deadline) await wait(20);
  }
  return value;
}

if (command === "pr" && args[0] === "view") {
  const repository = args[args.indexOf("--repo") + 1].replace(/^github\.com\//, "");
  const result = await readPull(Number(args[1]), repository);
  if (!result) process.exit(2);
  console.log(JSON.stringify(result));
} else if (command === "api" && args.includes("graphql") && !args.includes("--include")) {
  const field = name => args.find(arg => arg.startsWith(name + "="))?.slice(name.length + 1);
  const owner = field("owner");
  const repository = field("name");
  const number = field("number");
  const value = pulls[number];
  if (!value || value.url !== "https://github.com/" + owner + "/" + repository + "/pull/" + number || value.failLatest) process.exit(2);
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    ...value, isDraft: value.draft === true, baseRefOid: value.baseSha,
    baseRef: { name: value.baseRefName, target: { oid: value.baseSha } },
  } } } }));
} else if (command === "api" && args.includes("graphql") && args.includes("--include")) {
  const query = args.find(value => value.startsWith("query="));
  const groups = [...query.matchAll(/(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)\{((?:p\d+:pullRequest\(number:\d+\)\{\.\.\.PullFields\}\s*)+)\}/g)];
  if (!groups.length) process.exit(2);
  const data = {};
  const errors = [];
  await Promise.all(groups.flatMap(([, name, owner, repo, fields]) => {
    const group = data[name] = {};
    return [...fields.matchAll(/(p\d+):pullRequest\(number:(\d+)\)/g)].map(async ([, alias, number]) => {
      group[alias] = await readPull(Number(number), owner + "/" + repo);
      if (!group[alias]) errors.push({ path: [name, alias], message: "PR 조회 실패" });
    });
  }));
  const resetAt = (Math.floor(Date.now() / 3_600_000) + 1) * 3600;
  process.stdout.write("HTTP/2 200 OK\r\nContent-Type: application/json\r\n" +
    "X-RateLimit-Remaining: 4999\r\nX-RateLimit-Reset: " + resetAt + "\r\n\r\n");
  console.log(JSON.stringify(errors.length ? { data, errors } : { data }));
  if (errors.length) process.exitCode = 1;
} else {
  process.exitCode = 2;
}
