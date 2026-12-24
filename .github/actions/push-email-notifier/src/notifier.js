"use strict";

const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const RESEND_API_URL = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 15_000;
const EMPTY_SHA = /^0+$/;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseNameStatus(output) {
  const files = [];
  const nulDelimited = output.includes("\0");
  const fields = nulDelimited
    ? output.split("\0").filter((field) => field.length > 0)
    : output.split(/\r?\n/).filter(Boolean);

  for (let index = 0; index < fields.length;) {
    const [statusField, inlinePath] = fields[index++].split("\t", 2);
    const status = statusField;
    const firstPath = inlinePath || fields[index++];
    if (!status || !firstPath) continue;

    if (status.startsWith("R") || status.startsWith("C")) {
      const secondPath = fields[index++];
      if (!secondPath) continue;
      files.push(
        status.startsWith("R")
          ? { type: "renamed", oldPath: firstPath, path: secondPath }
          : { type: "added", path: secondPath },
      );
    } else if (status === "A") {
      files.push({ type: "added", path: firstPath });
    } else if (status === "D") {
      files.push({ type: "deleted", path: firstPath });
    } else {
      files.push({ type: "modified", path: firstPath });
    }
  }
  return files;
}

function runGit(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\n$/, "");
}

function eventFiles(commit) {
  return [
    ...(commit.added || []).map((path) => ({ type: "added", path })),
    ...(commit.modified || []).map((path) => ({ type: "modified", path })),
    ...(commit.removed || []).map((path) => ({ type: "deleted", path })),
  ];
}

function eventCommit(commit) {
  const author = commit.author || {};
  return {
    sha: commit.id || commit.sha || "",
    message: commit.message || "",
    authorName: author.name || "",
    authorEmail: author.email || "",
    files: eventFiles(commit),
  };
}

function getCommitShas(payload, git) {
  const before = payload.before || "";
  const after = payload.after || "";
  if (!after || EMPTY_SHA.test(after)) return [];

  if (before && !EMPTY_SHA.test(before)) {
    try {
      const range = git(["rev-list", "--reverse", `${before}..${after}`]);
      if (range) return range.split(/\r?\n/).filter(Boolean);
    } catch {
      // A force-push can make the old SHA unavailable in the checkout; use the event commits.
    }
  }
  return (payload.commits || []).map((commit) => commit.id || commit.sha).filter(Boolean);
}

function readCommit(sha, eventCommitData, git) {
  try {
    const output = git(["show", "-s", "--format=%H%x00%an%x00%ae%x00%B", sha]);
    const [commitSha, authorName, authorEmail, ...messageParts] = output.split("\0");
    const parents = git(["rev-list", "--parents", "-n", "1", sha]).split(/\s+/).slice(1);
    const diff = parents.length
      ? git(["diff", "--name-status", "-z", "-M", parents[0], sha, "--"])
      : git(["diff-tree", "--root", "--no-commit-id", "--name-status", "-z", "-r", "-M", sha]);

    return {
      sha: commitSha || sha,
      message: messageParts.join("\0").trim(),
      authorName: authorName || "",
      authorEmail: authorEmail || "",
      files: parseNameStatus(diff),
    };
  } catch (error) {
    if (!eventCommitData) throw error;
    return eventCommit(eventCommitData);
  }
}

function collectPushDetails(payload, context, git = runGit) {
  const repository = payload.repository?.full_name || context.repository || "unknown/unknown";
  const ref = context.ref || payload.ref || "";
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  const eventCommits = payload.commits || [];
  const bySha = new Map(eventCommits.map((commit) => [commit.id || commit.sha, commit]));
  const commitShas = getCommitShas(payload, git);
  const commits = commitShas.map((sha) => readCommit(sha, bySha.get(sha), git));
  const before = payload.before || "";
  const after = payload.after || "";
  const compareUrl =
    payload.compare ||
    (before && !EMPTY_SHA.test(before) && after && !EMPTY_SHA.test(after)
      ? `https://github.com/${repository}/compare/${before}...${after}`
      : after && !EMPTY_SHA.test(after)
        ? `https://github.com/${repository}/commit/${after}`
        : `https://github.com/${repository}`);
  const timestamp = context.pushTimestamp || new Date().toISOString();

  return {
    repository,
    branch,
    pusher: payload.sender?.login || context.actor || "Unknown GitHub user",
    pushTimestamp: new Date(timestamp).toISOString(),
    commits,
    compareUrl,
  };
}

function uniqueFiles(commits, type) {
  const seen = new Set();
  const files = [];
  for (const commit of commits) {
    for (const file of commit.files) {
      if (file.type !== type) continue;
      const key = `${file.oldPath || ""}\0${file.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      files.push(file);
    }
  }
  return files;
}

function renderFileList(files) {
  if (files.length === 0) return "<p style=\"margin:8px 0;color:#57606a\">None</p>";
  return `<ul style="margin:8px 0;padding-left:22px">${files
    .map((file) => {
      const name = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path;
      return `<li style="margin:4px 0;word-break:break-word"><code>${escapeHtml(name)}</code></li>`;
    })
    .join("")}</ul>`;
}

function renderHtml(details) {
  const commits =
    details.commits.length === 0
      ? '<p style="margin:0;color:#57606a">No commit information was available for this push.</p>'
      : details.commits
          .map((commit) => {
            const authorName = escapeHtml(commit.authorName);
            const authorEmail = escapeHtml(commit.authorEmail);
            const authorText = authorName && authorEmail
              ? `${authorName} &lt;${authorEmail}&gt;`
              : authorName || authorEmail
              ? authorName || authorEmail
              : "Author information unavailable";
            const message = escapeHtml(commit.message || "(no commit message)");
            const sha = escapeHtml(commit.sha);
            const commitUrl = `https://github.com/${details.repository}/commit/${encodeURIComponent(commit.sha)}`;
            return `<tr>
              <td style="padding:12px;border-top:1px solid #d8dee4;vertical-align:top">
                <a href="${escapeHtml(commitUrl)}" style="color:#0969da;text-decoration:none;font-weight:600">${sha.slice(0, 12)}</a>
              </td>
              <td style="padding:12px;border-top:1px solid #d8dee4;vertical-align:top">
                <div style="white-space:pre-wrap;word-break:break-word">${message}</div>
                <div style="margin-top:6px;color:#57606a;font-size:13px">Commit author: ${authorText}</div>
              </td>
            </tr>`;
          })
          .join("");

  const section = (title, files) =>
    `<h3 style="margin:20px 0 0;font-size:15px;color:#24292f">${title} (${files.length})</h3>${renderFileList(files)}`;

  return `<!doctype html>
<html><body style="margin:0;background:#f6f8fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#24292f">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f8fa;padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#fff;border:1px solid #d8dee4;border-radius:8px">
        <tr><td style="padding:24px">
          <h1 style="margin:0;font-size:22px;line-height:1.3">GitHub push notification</h1>
          <p style="margin:8px 0 20px;color:#57606a">A push was detected in <strong>${escapeHtml(details.repository)}</strong>.</p>
          <table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse">
            <tr><td style="padding:7px 0;color:#57606a;width:170px">Pushed by</td><td style="padding:7px 0"><strong>${escapeHtml(details.pusher)}</strong> (GitHub user)</td></tr>
            <tr><td style="padding:7px 0;color:#57606a">Branch</td><td style="padding:7px 0"><code>${escapeHtml(details.branch || "(unknown)")}</code></td></tr>
            <tr><td style="padding:7px 0;color:#57606a">Push timestamp (UTC)</td><td style="padding:7px 0">${escapeHtml(details.pushTimestamp)}</td></tr>
          </table>
          <p style="margin:10px 0 18px;color:#57606a;font-size:12px">Timestamp is the GitHub Actions workflow start time; the push payload does not expose an exact push time.</p>
          <h2 style="margin:22px 0 8px;font-size:17px">Commits (${details.commits.length})</h2>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse">
            ${commits}
          </table>
          <h2 style="margin:24px 0 0;font-size:17px">Files changed</h2>
          ${section("Added", uniqueFiles(details.commits, "added"))}
          ${section("Modified", uniqueFiles(details.commits, "modified"))}
          ${section("Deleted", uniqueFiles(details.commits, "deleted"))}
          ${section("Renamed", uniqueFiles(details.commits, "renamed"))}
          <p style="margin:24px 0 0">
            <a href="${escapeHtml(details.compareUrl)}" style="display:inline-block;padding:10px 14px;background:#0969da;border-radius:6px;color:#fff;text-decoration:none;font-weight:600">Compare changes / inspect commits</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function renderText(details) {
  const lines = [
    `GitHub push notification: ${details.repository}`,
    `Pushed by: ${details.pusher} (GitHub user)`,
    `Branch: ${details.branch || "(unknown)"}`,
    `Push timestamp (UTC): ${details.pushTimestamp}`,
    "Timestamp is the GitHub Actions workflow start time; the push payload does not expose an exact push time.",
    "",
    `Commits (${details.commits.length}):`,
  ];
  for (const commit of details.commits) {
    const author = commit.authorName && commit.authorEmail
      ? `${commit.authorName} <${commit.authorEmail}>`
      : commit.authorName || commit.authorEmail;
    lines.push(
      `- ${commit.sha} ${commit.message || "(no commit message)"}`,
      `  Commit author: ${author || "Author information unavailable"}`,
    );
  }
  for (const [title, type] of [
    ["Added", "added"],
    ["Modified", "modified"],
    ["Deleted", "deleted"],
    ["Renamed", "renamed"],
  ]) {
    lines.push("", `${title} files:`);
    const files = uniqueFiles(details.commits, type);
    lines.push(...(files.length ? files.map((file) => `- ${file.oldPath ? `${file.oldPath} -> ` : ""}${file.path}`) : ["- None"]));
  }
  lines.push("", `Compare: ${details.compareUrl}`);
  return lines.join("\n");
}

function buildEmailPayload(details, config) {
  const subject = `GitHub push: ${details.repository} (${details.branch || "unknown branch"})`;
  const idempotencyDigest = createHash("sha256")
    .update(`${details.repository}\0${details.branch}\0${details.commits.map((commit) => commit.sha).join(",")}`)
    .digest("hex");
  return {
    from: config.from,
    to: [config.to],
    subject,
    html: renderHtml(details),
    text: renderText(details),
    idempotencyKey: `push-${idempotencyDigest}`,
  };
}

async function sendEmail(email, apiKey, fetchImpl = fetch, timeoutMs = RESEND_TIMEOUT_MS) {
  let response;
  try {
    response = await fetchImpl(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": email.idempotencyKey,
      },
      body: JSON.stringify({
        from: email.from,
        to: email.to,
        subject: email.subject,
        html: email.html,
        text: email.text,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(`Resend request timed out after ${timeoutMs} ms`);
    }
    throw new Error(`Could not reach Resend: ${error?.message || "unknown network error"}`);
  }

  if (!response.ok) {
    let body = "";
    try {
      body = await response.text();
    } catch {
      body = "";
    }
    const safeBody = body.replaceAll(apiKey, "[REDACTED]").replace(/[\r\n]+/g, " ").slice(0, 500);
    throw new Error(`Resend rejected the email (HTTP ${response.status})${safeBody ? `: ${safeBody}` : ""}`);
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("Resend accepted the request but returned an unreadable response");
  }
  return result;
}

function missingConfiguration(env) {
  return [
    ["RESEND_API_KEY", env.RESEND_API_KEY],
    ["NOTIFICATION_FROM_EMAIL", env.NOTIFICATION_FROM_EMAIL],
    ["ORG_NOTIFICATION_EMAIL", env.ORG_NOTIFICATION_EMAIL],
  ]
    .filter(([, value]) => !value?.trim())
    .map(([name]) => name);
}

async function notify({ env, payload, context, fetchImpl = fetch, git = runGit, log = console }) {
  const missing = missingConfiguration(env);
  if (missing.length) {
    log.log(`::notice::Email notification skipped; missing configuration: ${missing.join(", ")}`);
    return { skipped: true };
  }

  const repository = payload.repository?.full_name || context.repository || "";
  const allowed = ["medbrain-os/back-end", "medbrain-os/front-end"];
  if (!allowed.includes(repository.toLowerCase())) {
    log.log(`::notice::Email notification skipped; repository is not configured: ${repository || "(unknown)"}`);
    return { skipped: true };
  }
  const ref = context.ref || payload.ref || "";
  if (!ref.startsWith("refs/heads/")) {
    log.log("::notice::Email notification skipped; this is not a branch push");
    return { skipped: true };
  }
  if (payload.deleted || EMPTY_SHA.test(payload.after || "")) {
    log.log("::notice::Email notification skipped; the branch was deleted");
    return { skipped: true };
  }

  const details = collectPushDetails(payload, context, git);
  const email = buildEmailPayload(details, {
    from: env.NOTIFICATION_FROM_EMAIL,
    to: env.ORG_NOTIFICATION_EMAIL,
  });
  const result = await sendEmail(email, env.RESEND_API_KEY, fetchImpl);
  log.log(`Push notification sent through Resend${result.id ? ` (email id: ${result.id})` : ""}`);
  return { skipped: false, emailId: result.id || "" };
}

module.exports = {
  buildEmailPayload,
  collectPushDetails,
  escapeHtml,
  missingConfiguration,
  notify,
  parseNameStatus,
  renderHtml,
  renderText,
  sendEmail,
};
