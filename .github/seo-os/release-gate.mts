import { readFileSync } from "node:fs";

// The release gate on a site's production path (spec S3 v0.5 7.8; PL decision 3.1, 2026-12-23).
// This file is copied into the site's repository (`.github/seo-os/release-gate.mts`) and runs
// there in the production job, directly before the upload. So it imports nothing of ours, and
// Node 24 runs it as it is.
// It answers one question from GitHub's live state: may exactly this commit be published now?
// - the run was started by our release status, not by hand, a push or another branch
// - the commit is the head of the production branch right now
// - its newest `SEO OS Release` status is green and was set by our approval app
// - it was never published successfully before (a re-run of an old build)
// Anything unreadable, unexpected or incomplete is a refusal. Answers of GitHub are data: only
// codes are printed.

export const RELEASE_CONTEXT = "SEO OS Release";

export type GateRequest = {
  repository: string;
  /** GITHUB_SHA, GITHUB_REF and GITHUB_EVENT_NAME of the run. */
  sha: string;
  ref: string;
  eventName: string;
  /** The event as GitHub delivered it. */
  event: unknown;
  /** Fixed in the workflow file, which the site's record covers. */
  branch: string;
  environment: string;
  creatorId: number;
  token: string;
};

export type GateRefusal =
  | "CONFIGURATION"
  | "NOT_A_RELEASE_EVENT"
  | "OTHER_BRANCH"
  | "NOT_THE_HEAD"
  | "NO_RELEASE_STATUS"
  | "RELEASE_STATUS_NOT_GREEN"
  | "RELEASE_STATUS_OTHER_SOURCE"
  | "ALREADY_PUBLISHED"
  | "UNREADABLE";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Json = Record<string, unknown>;

const SHA = /^[0-9a-f]{40}$/;
const PAGE = 100;

class Unreadable extends Error {}
const must = (ok: boolean): void => {
  if (!ok) throw new Unreadable();
};
const object = (value: unknown): Json => {
  must(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Json;
};
const id = (value: unknown): number => {
  must(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value as number;
};
const time = (value: unknown): number => {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  must(!Number.isNaN(parsed));
  return parsed;
};

/** The refusals; an empty list is the only permission to publish. */
export async function checkRelease(request: GateRequest, fetchFn: Fetch): Promise<GateRefusal[]> {
  const { repository, sha, branch, environment } = request;
  const configured =
    /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository) &&
    /^[A-Za-z0-9._-]{1,100}$/.test(branch) &&
    environment !== "" &&
    request.token !== "" &&
    Number.isSafeInteger(request.creatorId) &&
    request.creatorId > 0 &&
    SHA.test(sha);
  if (!configured) return ["CONFIGURATION"];

  const event = (request.event ?? {}) as Json;
  if (
    request.eventName !== "status" ||
    event.context !== RELEASE_CONTEXT ||
    event.state !== "success"
  ) {
    return ["NOT_A_RELEASE_EVENT"];
  }
  if (request.ref !== `refs/heads/${branch}`) return ["OTHER_BRANCH"];
  // the status may name any commit; the run itself is always on the head of the branch
  if (event.sha !== sha) return ["NOT_THE_HEAD"];

  const get = async (path: string, query: Record<string, string> = {}): Promise<unknown> => {
    const url = new URL(`https://api.github.com/repos/${repository}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = await fetchFn(url.href, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${request.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "seo-os-release-gate",
      },
    });
    must(response.status === 200);
    return response.json();
  };
  /** One full page may hide an entry on the next one, so it counts as unreadable. */
  const list = async (path: string, query: Record<string, string> = {}): Promise<Json[]> => {
    const values = await get(path, { ...query, per_page: String(PAGE) });
    must(Array.isArray(values) && values.length < PAGE);
    return (values as unknown[]).map(object);
  };

  try {
    const ref = object(await get(`/git/ref/heads/${branch}`));
    must(ref.ref === `refs/heads/${branch}`);
    const head = object(ref.object).sha;
    must(typeof head === "string" && SHA.test(head));
    if (head !== sha) return ["NOT_THE_HEAD"];

    const newest = (await list(`/commits/${sha}/statuses`))
      .filter((status) => status.context === RELEASE_CONTEXT)
      .map((status) => ({ status, id: id(status.id), at: time(status.created_at) }))
      .sort((a, b) => b.at - a.at || b.id - a.id)[0]?.status;
    if (!newest) return ["NO_RELEASE_STATUS"];
    const creator = object(newest.creator);
    if (creator.id !== request.creatorId || creator.type !== "Bot") {
      return ["RELEASE_STATUS_OTHER_SOURCE"];
    }
    if (newest.state !== "success") return ["RELEASE_STATUS_NOT_GREEN"];

    for (const deployment of await list("/deployments", { sha, environment })) {
      must(deployment.sha === sha && deployment.environment === environment);
      const statuses = await list(`/deployments/${id(deployment.id)}/statuses`);
      // this run's own deployment is still in progress; one without any status proves nothing
      must(statuses.length > 0);
      if (statuses.some((status) => status.state === "success")) return ["ALREADY_PUBLISHED"];
    }
    return [];
  } catch {
    return ["UNREADABLE"];
  }
}

/** The command (`run.mts` calls it without any condition): exit code 1 on every refusal. */
export async function main(): Promise<void> {
  const env = (name: string) => process.env[name] ?? "";
  let event: unknown = null;
  try {
    event = JSON.parse(readFileSync(env("GITHUB_EVENT_PATH"), "utf8"));
  } catch {
    // refused below: without the event nothing is a release
  }
  const refusals = await checkRelease(
    {
      repository: env("GITHUB_REPOSITORY"),
      sha: env("GITHUB_SHA"),
      ref: env("GITHUB_REF"),
      eventName: env("GITHUB_EVENT_NAME"),
      event,
      branch: env("SEO_OS_BRANCH"),
      environment: env("SEO_OS_ENVIRONMENT"),
      creatorId: Number(env("SEO_OS_CREATOR_ID")),
      token: env("GITHUB_TOKEN"),
    },
    fetch,
  );
  if (refusals.length === 0) {
    process.stdout.write("SEO OS release gate: open for this commit\n");
    return;
  }
  process.stdout.write(`SEO OS release gate: refused (${refusals.join(", ")})\n`);
  process.exitCode = 1;
}
