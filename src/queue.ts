import { FilePermissionStore, PermissionController, type PermissionRequestRecord } from "@future-agi/omega-core";
import { config, paths } from "./config.js";
import type { Ledger } from "./ledger.js";
import type { Published } from "./publish.js";
import type { SecurityIssue } from "./sonar.js";
import type { Verification } from "./verify.js";

/**
 * The morning queue is Omega's own permission store. Each verdict becomes a pending request for the
 * tool `voir_land_verdict`; a human approves or rejects it with
 *   omega permissions list    --permission-store .voir/morning-queue.json
 *   omega permissions approve <id> --permission-store .voir/morning-queue.json
 * and `npm run morning` only acts on what was approved.
 */
export const TOOL = "voir_land_verdict";

export function store(): FilePermissionStore {
  return new FilePermissionStore(paths.queue);
}

export function controller(): PermissionController {
  // Unanswered requests stay queued for a week, Omega's default, then expire: silence never approves.
  return new PermissionController(store(), { requestTtlMs: 7 * 24 * 3600 * 1000 });
}

export async function enqueue(
  runId: string,
  issue: SecurityIssue,
  check: Verification,
  published: Published | undefined,
  ledger: Ledger,
  log: (kind: "skipped" | "recovered" | "acted", key: string) => void
): Promise<PermissionRequestRecord> {
  const s = store();
  const find = async () =>
    (await s.listRequests({ toolName: TOOL })).find((r) => r.arguments.issueKey === issue.key && r.status === "pending");
  return ledger.once(
    `queue:${issue.key}`,
    async () => {
      const now = new Date().toISOString();
      const where = published ? `PR #${published.pr}` : "the evidence folder (not pushed: dry run)";
      const action =
        check.finalVerdict === "fix"
          ? `merge the fix in ${where}`
          : check.finalVerdict === "undecided"
            ? "take this one yourself: Voir could not decide"
            : `accept the "${check.finalVerdict}" review in ${where} and mark the issue in SonarQube`;
      const args = {
        issueKey: issue.key,
        rule: issue.rule,
        location: `${issue.file}${issue.line ? `:${issue.line}` : ""}`,
        verdict: check.finalVerdict,
        confirmedByRerun: check.confirmed,
        pr: published?.pr ?? null,
        prUrl: published?.url ?? null,
        commit: published?.commit ?? null
      };
      return s.createRequest({
        id: `voir-${issue.key}`,
        status: "pending",
        toolName: TOOL,
        callId: `${runId}:${issue.key}`,
        runId,
        traceId: runId,
        agentId: "voir",
        sessionId: runId,
        reason: `${check.finalVerdict.toUpperCase()}: ${action}. ${check.reason}`,
        risk: check.finalVerdict === "fix" ? "high" : "medium",
        arguments: args,
        argumentKeys: Object.keys(args),
        permissions: [
          {
            id: "voir.land-verdict",
            label: "Land a security review verdict",
            surface: "network",
            grants: ["write"],
            scope: "account",
            reason: `Merge or record Voir's verdict on ${config.targetRepo}`,
            risk: "high",
            duration: "per-call"
          }
        ],
        requestedAt: now,
        updatedAt: now,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        metadata: { project: config.projectKey, severity: issue.severity, message: issue.message }
      });
    },
    find,
    log
  );
}
