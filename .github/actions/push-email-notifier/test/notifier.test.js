"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildEmailPayload,
  collectPushDetails,
  missingConfiguration,
  notify,
  parseNameStatus,
  renderHtml,
  sendEmail,
} = require("../src/notifier");

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const shaC = "c".repeat(40);

function pushPayload(overrides = {}) {
  return {
    before: shaA,
    after: shaC,
    ref: "refs/heads/feature/email",
    repository: { full_name: "medBrain-os/Front-End" },
    sender: { login: "pusher-user" },
    compare: "https://github.com/medBrain-os/Front-End/compare/a...c",
    commits: [
      { id: shaB, message: "Add notifier", author: { name: "Commit Author", email: "author@example.test" } },
      { id: shaC, message: "", author: {} },
    ],
    ...overrides,
  };
}

function gitStub() {
  return (args) => {
    if (args[0] === "rev-list" && args[1] === "--reverse") return `${shaB}\n${shaC}`;
    if (args[0] === "show") {
      const sha = args.at(-1);
      return `${sha}\0${sha === shaB ? "Commit Author" : ""}\0${sha === shaB ? "author@example.test" : ""}\0${sha === shaB ? "Add notifier\n" : ""}`;
    }
    if (args[0] === "rev-list") return `${args.at(-1)} parent-sha`;
    if (args[0] === "diff") return "A\0new.js\0M\0changed.js\0D\0old.js\0R100\0before.js\0after.js\0";
    throw new Error(`Unexpected git command: ${args.join(" ")}`);
  };
}

test("extracts all commits and file changes for a multi-commit push", () => {
  const details = collectPushDetails(pushPayload(), {
    repository: "medBrain-os/Front-End",
    ref: "refs/heads/feature/email",
    pushTimestamp: "2026-12-24T12:30:00.000Z",
  }, gitStub());

  assert.equal(details.commits.length, 2);
  assert.equal(details.commits[0].message, "Add notifier");
  assert.equal(details.commits[1].message, "");
  assert.deepEqual(
    details.commits[0].files.map(({ type }) => type),
    ["added", "modified", "deleted", "renamed"],
  );
  assert.equal(details.commits[0].files[3].oldPath, "before.js");
  assert.equal(details.pusher, "pusher-user");
  assert.equal(details.pushTimestamp, "2026-12-24T12:30:00.000Z");
});

test("uses event commit data when Git cannot access a force-push commit", () => {
  const payload = pushPayload({
    commits: [{
      id: shaC,
      message: "forced update",
      author: { name: "Author", email: "author@example.test" },
      added: ["fresh.js"],
      modified: [],
      removed: [],
    }],
  });
  const git = (args) => {
    if (args[0] === "rev-list" && args[1] === "--reverse") throw new Error("old object unavailable");
    throw new Error("commit unavailable");
  };

  const details = collectPushDetails(payload, { ref: payload.ref }, git);
  assert.equal(details.commits[0].message, "forced update");
  assert.deepEqual(details.commits[0].files, [{ type: "added", path: "fresh.js" }]);
});

test("parses added, modified, deleted, and renamed paths from git output", () => {
  assert.deepEqual(parseNameStatus("A\0new\nfile\0M\0changed\0D\0removed\0R095\0old\0new\0"), [
    { type: "added", path: "new\nfile" },
    { type: "modified", path: "changed" },
    { type: "deleted", path: "removed" },
    { type: "renamed", oldPath: "old", path: "new" },
  ]);
});

test("reports every missing email configuration item without sending", async () => {
  const env = { RESEND_API_KEY: "", NOTIFICATION_FROM_EMAIL: " ", ORG_NOTIFICATION_EMAIL: "" };
  assert.deepEqual(missingConfiguration(env), [
    "RESEND_API_KEY",
    "NOTIFICATION_FROM_EMAIL",
    "ORG_NOTIFICATION_EMAIL",
  ]);
  let sent = false;
  const logs = [];
  const result = await notify({
    env,
    payload: {},
    context: {},
    fetchImpl: async () => { sent = true; },
    log: { log: (message) => logs.push(message) },
  });
  assert.deepEqual(result, { skipped: true });
  assert.equal(sent, false);
  assert.match(logs[0], /RESEND_API_KEY, NOTIFICATION_FROM_EMAIL, ORG_NOTIFICATION_EMAIL/);
});

test("builds the Resend payload with pusher and author kept distinct", () => {
  const details = collectPushDetails(pushPayload(), {
    repository: "medBrain-os/Front-End",
    ref: "refs/heads/feature/email",
    pushTimestamp: "2026-12-24T12:30:00.000Z",
  }, gitStub());
  const email = buildEmailPayload(details, {
    from: "sender@verified.example",
    to: "team@example.test",
  });

  assert.equal(email.from, "sender@verified.example");
  assert.deepEqual(email.to, ["team@example.test"]);
  assert.match(email.text, /Pushed by: pusher-user \(GitHub user\)/);
  assert.match(email.text, /Commit author: Commit Author <author@example\.test>/);
  assert.match(email.idempotencyKey, /^push-[a-f0-9]{64}$/);
});

test("renders escaped HTML, file categories, commit links, and empty commit information", () => {
  const details = {
    repository: "medBrain-os/Front-End",
    branch: "feature/<script>",
    pusher: "push<&",
    pushTimestamp: "2026-12-24T12:30:00.000Z",
    commits: [{
      sha: shaB,
      message: "<script>alert(1)</script>",
      authorName: "Author",
      authorEmail: "author@example.test",
      files: [
        { type: "added", path: "new.js" },
        { type: "renamed", oldPath: "old.js", path: "new-name.js" },
      ],
    }],
    compareUrl: "https://github.com/medBrain-os/Front-End/compare/a...b",
  };
  const html = renderHtml(details);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /Pushed by/);
  assert.match(html, /Commit author/);
  assert.match(html, /old\.js -&gt; new-name\.js/);
  assert.match(html, /\/commit\/bbbb/);
  assert.match(renderHtml({ ...details, commits: [] }), /No commit information was available/);
});

test("reports Resend rejections and request timeouts without exposing the API key", async () => {
  const email = {
    from: "sender@example.test",
    to: ["team@example.test"],
    subject: "push",
    html: "<p>push</p>",
    text: "push",
    idempotencyKey: "push-test",
  };
  await assert.rejects(
    sendEmail(email, "secret-key", async () => ({
      ok: false,
      status: 401,
      text: async () => "invalid secret-key",
    })),
    (error) => error.message.includes("HTTP 401") && !error.message.includes("secret-key"),
  );
  await assert.rejects(
    sendEmail(email, "secret-key", async () => {
      const error = new Error("timeout");
      error.name = "TimeoutError";
      throw error;
    }),
    /timed out after 15000 ms/,
  );
});

test("does not fail when commit information is empty", () => {
  const details = collectPushDetails({
    before: shaA,
    after: shaC,
    commits: [],
    repository: { full_name: "medBrain-os/Back-End" },
    ref: "refs/heads/main",
  }, { ref: "refs/heads/main" }, () => "");

  assert.deepEqual(details.commits, []);
  assert.match(buildEmailPayload(details, { from: "sender@example.test", to: "team@example.test" }).text, /Commits \(0\)/);
});
