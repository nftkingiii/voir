import { config } from "./config.js";

export interface SecurityIssue {
  key: string;
  rule: string;
  file: string;
  line?: number;
  message: string;
  severity: string;
  status: string;
}

async function get(path: string, params: Record<string, string>): Promise<any> {
  const url = `${config.sonarApi}/${path}?${new URLSearchParams(params)}`;
  const headers: Record<string, string> = {};
  if (config.sonarToken) headers.Authorization = `Bearer ${config.sonarToken}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`SonarQube ${path} answered ${res.status}`);
  return res.json();
}

/** Open security issues on the main branch, highest impact first. */
export async function openSecurityIssues(): Promise<SecurityIssue[]> {
  const data = await get("issues/search", {
    componentKeys: config.projectKey,
    impactSoftwareQualities: "SECURITY",
    issueStatuses: "OPEN,CONFIRMED",
    ps: "100"
  });
  const rank: Record<string, number> = { BLOCKER: 0, HIGH: 1, MEDIUM: 2, LOW: 3, INFO: 4 };
  return (data.issues as any[])
    .map((i) => ({
      key: i.key,
      rule: i.rule,
      file: String(i.component).split(":").slice(1).join(":"),
      line: i.line,
      message: i.message,
      severity: i.impacts?.find((x: any) => x.softwareQuality === "SECURITY")?.severity ?? i.severity,
      status: i.issueStatus ?? i.status
    }))
    .sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
}

export interface PullRequestAnalysis {
  analysed: boolean;
  gate?: string;
  /** Security issues the pull request itself introduces (PR analysis only reports new code). */
  newSecurityIssues?: number;
}

/** SonarQube's verdict on a pull request: its quality gate, and any security issue the change adds. */
export async function pullRequestAnalysis(pr: number): Promise<PullRequestAnalysis> {
  const list = await get("project_pull_requests/list", { project: config.projectKey });
  const entry = (list.pullRequests as any[]).find((p) => String(p.key) === String(pr));
  if (!entry?.analysisDate) return { analysed: false };
  const issues = await get("issues/search", {
    componentKeys: config.projectKey,
    pullRequest: String(pr),
    impactSoftwareQualities: "SECURITY",
    issueStatuses: "OPEN,CONFIRMED",
    ps: "100"
  });
  return { analysed: true, gate: entry.status?.qualityGateStatus, newSecurityIssues: issues.total };
}

/** True once the issue is no longer open on main (after a merged fix has been analysed). */
export async function issueClosedOnMain(issueKey: string): Promise<boolean> {
  const data = await get("issues/search", { issues: issueKey, ps: "1" });
  const issue = (data.issues as any[])[0];
  return !issue || !["OPEN", "CONFIRMED"].includes(issue.issueStatus ?? issue.status);
}
