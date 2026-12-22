#!/usr/bin/env node

const command = process.argv[2];
try {
  if (command === "mcp") {
    const { runMcp } = await import("../dist/mcp-cli.js");
    await runMcp(process.argv.slice(3));
  } else if (command === "finish-pr") {
    const { finishPr } = await import("../dist/finish-pr.js");
    await finishPr(process.argv.slice(3));
  } else if (command === "verify-pr") {
    const { verifyPr } = await import("../dist/local-pr-verification.js");
    await verifyPr(process.argv.slice(3));
  } else {
    process.argv.push("--register-current-repository");
    await import("../dist/server.js");
  }
} catch (error) {
  console.error(command === "finish-pr" || command === "verify-pr" ? error.message : `World Map을 시작하지 못했습니다. ${error.message}`);
  process.exitCode = 1;
}
