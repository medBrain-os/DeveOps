"use strict";

const fs = require("node:fs");
const { notify } = require("./notifier");

async function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is not set");
  const payload = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  await notify({
    env: process.env,
    payload,
    context: {
      repository: process.env.GITHUB_REPOSITORY,
      ref: process.env.GITHUB_REF,
      actor: process.env.GITHUB_ACTOR,
      pushTimestamp: process.env.PUSH_TIMESTAMP_UTC,
    },
  });
}

main().catch((error) => {
  const message = String(error?.message || error)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  console.error(`::error::Email notification failed: ${message}`);
  process.exitCode = 1;
});
