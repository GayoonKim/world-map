#!/usr/bin/env node

const finishing = process.argv[2] === "finish-pr";
try {
  if (finishing) {
    const { finishPr } = await import("../dist/finish-pr.js");
    await finishPr(process.argv.slice(3));
  } else {
    process.argv.push("--register-current-repository");
    await import("../dist/server.js");
  }
} catch (error) {
  console.error(finishing ? error.message : `World Map을 시작하지 못했습니다. ${error.message}`);
  process.exitCode = 1;
}
