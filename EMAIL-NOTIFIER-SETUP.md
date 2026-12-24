# Central GitHub Push Email Notifications

## 1. System overview

This system sends the development team's mailing list one HTML email for each branch push to `medBrain-os/Back-End` or `medBrain-os/Front-End`. It uses Resend for delivery. The notification identifies the GitHub user who pushed separately from the author recorded in each commit.

No email addresses are collected from GitHub user profiles. The recipient is an organization-managed mailing list. The email includes the repository, branch, push-processing timestamp in UTC, commit messages/authors/links, added/modified/deleted/renamed files, and a compare or commit link.

> GitHub's push payload does not provide an exact push-event timestamp. The displayed “Push timestamp (UTC)” is the Actions workflow start time, which is an operational approximation. Commit author timestamps are not substituted for push time.

## 2. Architecture and event flow

```mermaid
flowchart LR
    FE[Front-End push workflow] -->|workflow_call + caller settings| CW[DeveOps reusable workflow]
    BE[Back-End push workflow] -->|workflow_call + caller settings| CW
    CW -->|read-only checkout of caller repository| DATA[Commit and file-change extraction]
    DATA -->|Resend API, idempotency key| RESEND[Resend]
    RESEND --> MAIL[Organization development mailing list]
```

GitHub Actions does not forward push events from one repository to another. Instead, each application repository runs a small `push` workflow that explicitly calls the reusable workflow in `DeveOps`. The called workflow runs in the caller's context, checks out that caller repository, and invokes the centralized action. No workflow-dispatch token, personal access token, GitHub App, or DevOps push-event subscription is needed.

The caller workflow grants only `contents: read`. It passes the Resend key and the two configuration variables as workflow inputs/secrets. The reusable workflow requires read access to the caller repository to inspect its commit graph. The central DevOps repository must remain accessible to the caller workflows; it is public at the time this setup was written.

## 3. Repository responsibilities

| Repository | Responsibility |
| --- | --- |
| `medBrain-os/DeveOps` | Owns this guide, reusable workflow, Resend integration, HTML/text templates, and automated tests. |
| `medBrain-os/Back-End` | Contains only `.github/workflows/push-email-notification.yml` to invoke the central workflow on branch pushes. |
| `medBrain-os/Front-End` | Contains only `.github/workflows/push-email-notification.yml` to invoke the central workflow on branch pushes. Existing PR CI remains unchanged. |

The caller integrations use `@main`. Merge the DevOps implementation before enabling/merging either caller workflow. For stricter supply-chain pinning, replace `@main` with the reviewed full commit SHA of the central workflow after it has merged, and update that reference deliberately when releasing changes.

## 4. How the notification workflow works

1. A branch push starts the caller workflow; tag pushes and pull-request events do not trigger it.
2. The reusable workflow in `DeveOps` checks out the caller repository with full history and no persisted Git credentials.
3. The central action identifies the pusher from the event sender (with the Actions actor as a fallback). It reads commit author name/email from Git metadata, keeping those identities separate.
4. For an existing branch, it enumerates commits between the event's `before` and `after` SHAs, then reads each commit and its file diff. For branch creation or when a force-push makes the old SHA unavailable, it falls back to commit and file data in the event payload.
5. The action sends one Resend request with HTML and plain-text bodies. A stable idempotency key based on the repository, branch, and pushed commit SHAs helps Resend suppress duplicate submissions.

Commit messages may be empty; the email labels those as `(no commit message)`. When no commit data is available, it sends a safe “No commit information” message rather than failing. Deleted branches are skipped. Resend/API errors and timeouts fail the Actions job with a useful message; secrets are not included in logs. If configuration is missing, the job logs the exact missing names and succeeds without sending.

The GitHub event payload can contain at most 2,048 commits. Existing-branch pushes are enumerated from the checked-out commit graph, avoiding that event-payload limit. On an initial branch push, GitHub's event commit list is the available source; exceptionally large first pushes may therefore be subject to GitHub's payload limit.

## 5. Configure Resend

1. Use the organization's approved Resend account and select the project intended for GitHub notifications.
2. In Resend, open **Domains** and add the organization's real sending domain. Do not use the example addresses below as actual settings.
3. Publish the DNS records Resend displays for that domain (such as SPF and DKIM; configure DMARC according to the organization's email policy). Do not guess record values.
4. Wait for Resend to verify the domain. Use a sender address at that verified domain, as permitted by the domain/account configuration.
5. In Resend, create an API key for this integration with only the sending permissions needed. Store the key directly in GitHub Actions Secrets; never put it in a workflow file, repository variable, commit, or chat.

## 6. GitHub Secrets and Variables

Configure these values in **both** `Back-End` and `Front-End`, or configure organization-level values and explicitly grant both repositories access:

| Kind | Exact name | Value |
| --- | --- | --- |
| Actions secret | `RESEND_API_KEY` | The Resend API key created for this integration. |
| Actions variable | `NOTIFICATION_FROM_EMAIL` | Sender address on the verified domain, e.g. `notifications@<verified-domain-placeholder>`. |
| Actions variable | `ORG_NOTIFICATION_EMAIL` | Organization-managed mailing list, e.g. `<development-team-mailing-list-placeholder>`. |

The angle-bracketed examples are placeholders, not usable addresses. Do not invent the sender domain or mailing-list address. No configuration is required in `DeveOps`; configuration is read from the repository that triggered the reusable workflow.

To configure repository-level values, open each application repository's **Settings → Secrets and variables → Actions**. Add `RESEND_API_KEY` under **Secrets** and the other two names under **Variables**. For organization-level configuration, use **Organization Settings → Secrets and variables → Actions**, select both application repositories as secret/variable access recipients, and confirm the values are available to workflows in both repositories.

## 7. Required workflow and repository permissions

- GitHub Actions must be enabled for all three repositories.
- The caller workflows require only `contents: read`; the called job also declares `contents: read`. No issue, pull-request, deployment, or write permissions are needed.
- The built-in caller `GITHUB_TOKEN` is used only by `actions/checkout` to read the pushing repository. Its credentials are not persisted after checkout.
- The reusable workflow and central composite action are public and referenced from `medBrain-os/DeveOps`. Organization/repository Actions policies must allow the workflow to use `actions/checkout` and call the central reusable workflow/action.
- If `DeveOps` becomes private, an administrator must configure its **Settings → Actions → General → Access** policy to allow use by the `Back-End` and `Front-End` repositories in the organization. Confirm this setting again if repository visibility or organization Actions policy changes.
- The current session could not read organization/repository Actions policy settings (GitHub API returned 403). An organization/repository administrator must verify the applicable policy; this document does not claim that it is already enabled.
- No organization settings, secrets, or variables are changed by this implementation.

## 8. Enable the system in Front-End and Back-End

After the central implementation is merged to `DeveOps`'s `main` branch and configuration is set:

1. Review and merge the caller workflow PRs.
2. Confirm each caller workflow points to the intended central branch/release reference and that organization policy permits its use.
3. Push a small change to a controlled branch only after the team has approved an end-to-end notification to the configured mailing list. Every branch push triggers a real email once configuration exists.

The caller workflow files intentionally listen to all branch pushes using `branches: ["**"]`. Pull requests and tag pushes do not trigger notifications.

## 9. Safe testing

Automated tests use Node's built-in test runner and mocked Git/Resend responses; they do not send email:

```sh
cd .github/actions/push-email-notifier
node --test test/notifier.test.js
```

Do not manually run the action or push a test commit to a configured repository without explicit approval from the mailing-list owner. For an end-to-end check, obtain approval first, coordinate with the team, and use an approved controlled branch. No test email is sent by the tests or by this implementation automatically.

## 10. Verify delivery

- In GitHub, open **Actions → Push email notification** in the repository that received the push. Confirm the run completed and its log reports a Resend email ID.
- In Resend, inspect the project's email logs using that ID. Check the delivery state, recipient, sender, and any provider rejection details.
- If Resend reports delivery but the team did not receive the message, check the mailing-list membership, moderation/quarantine rules, spam filtering, and the recipient domain's mail logs.
- The GitHub job succeeding means Resend accepted the request; it does not guarantee final inbox delivery.

## 11. Troubleshooting

| Symptom | Checks |
| --- | --- |
| Job skipped with missing configuration | Confirm the exact secret/variable names and that organization-level values are granted to both callers. The skip is intentional and does not send mail. |
| Workflow cannot access reusable workflow/action | Confirm `DeveOps` is available to the caller and review organization Actions allow-list and reusable-workflow access settings. Merge the central PR before caller PRs. |
| `actions/checkout` or permission failure | Confirm Actions are enabled and `GITHUB_TOKEN` has at least `contents: read`; check repository/organization policy. |
| Resend returns 401/403 | Rotate/recreate the API key in Resend with sending permission and update `RESEND_API_KEY` in GitHub. Never paste it into logs or issues. |
| Resend rejects sender/domain | Verify the domain in Resend and ensure `NOTIFICATION_FROM_EMAIL` uses an allowed address on that domain. |
| Resend times out or returns 5xx | Check Resend status and the Actions logs. Retry by pushing a new commit only after checking Resend logs to avoid unnecessary duplicates. |
| Email lists no commits/files | Check the event ref/SHAs and that checkout can fetch full history. Force-pushes may rely on the event payload when the old commit is unavailable. |
| Duplicate email | Compare repository, branch, and commit SHAs. Resend's idempotency key protects repeated submissions of the same push; separate pushes with different commit sets are distinct. |
| No email for a pull request or tag | This is intentional; only branch `push` events are subscribed. |

## 12. Update recipients

Change `ORG_NOTIFICATION_EMAIL` in both repositories, or update the organization variable and verify access for both repositories. Use an approved organization mailing list. Do not add individual GitHub users' private email addresses. A recipient change does not require changes to the notification code.

## 13. Maintain and extend

- Keep email generation, Resend handling, and tests in `DeveOps`; keep caller files limited to event and configuration wiring.
- Run the focused Node tests before proposing notifier changes. Tests cover multi-commit extraction, commit/file metadata fallback, rename parsing, empty metadata, missing configuration, HTML escaping, payload construction, API rejection, and timeout handling.
- Never log the Resend key or include it in payloads, workflow inputs exposed as plain text, or documentation.
- Preserve the least-privilege read-only workflow permissions. Reassess permissions before adding any GitHub API feature.
- Review GitHub's reusable workflow and action references when updating central implementation versions. Prefer immutable commit-SHA references for production once the central commit has merged.
- Update this guide and tests when changing configuration names, delivery behavior, event scope, or provider integration.
