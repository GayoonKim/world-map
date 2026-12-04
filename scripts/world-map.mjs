#!/usr/bin/env node

process.argv.push("--register-current-repository");
try {
  await import("../dist/server.js");
} catch (error) {
  console.error(`World Map을 시작하지 못했습니다. ${error.message}`);
  process.exitCode = 1;
}
