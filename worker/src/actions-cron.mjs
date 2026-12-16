// The existing Worker is the only timer for these two workflows. Keep the list closed:
// neither a request body nor a repository file can turn this into a general dispatcher.
export const ACTIONS_CRON = "*/5 * * * *";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TASKS = [
  { workflow: "review-check.yml", period: HOUR, offsets: [13, 43], grace: 25, inputs: { mode: "run" } },
  { workflow: "apple.yml", period: DAY, offsets: [5 * 60 + 41], grace: 120, inputs: {} },
];

export function dueActions(at) {
  if (!Number.isFinite(at)) return [];
  const due = [];
  for (const task of TASKS) {
    const base = Math.floor(at / task.period) * task.period;
    let slot = base - task.period + task.offsets.at(-1) * MINUTE;
    for (const offset of task.offsets) {
      const t = base + offset * MINUTE;
      if (t <= at) slot = t;
    }
    if (at - slot <= task.grace * MINUTE) due.push({ ...task, slot });
  }
  return due;
}

async function runSlot(env, task, request) {
  if (!env.REVIEW_DISPATCH_TOKEN || !env.CODE_REPO) return "not-configured";
  const key = "actions-cron-slot:" + task.workflow;
  const last = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  if (last && Number(last.value) >= task.slot) return "already-claimed";
  const url = `https://api.github.com/repos/${env.CODE_REPO}/actions/workflows/${task.workflow}`;
  const headers = {
    Accept: "application/vnd.github+json", Authorization: `Bearer ${env.REVIEW_DISPATCH_TOKEN}`,
    "User-Agent": "laziest-music-nerd-worker",
  };
  async function call(suffix, stage, options) {
    try {
      // Never forward a token to a redirect, including on the workflow lookup.
      const response = await request(url + suffix, {
        headers, redirect: "manual", signal: AbortSignal.timeout(8000), ...options,
      });
      return response.ok ? { response } : { failure: `${stage}-http-${response.status}` };
    } catch {
      return { failure: stage + "-network-error" };
    }
  }
  const meta = await call("", "workflow");
  if (meta.failure) return meta.failure;
  const state = (await meta.response.json().catch(() => null))?.state;
  if (state !== "active") return "workflow-inactive";

  const history = await call("/runs?branch=main&per_page=10", "history");
  if (history.failure) return history.failure;
  const runs = (await history.response.json().catch(() => null))?.workflow_runs;
  if (!Array.isArray(runs)) return "history-invalid-response";
  if (runs.some((r) => r.status !== "completed")) return "run-already-pending";
  // Don't start a second run if someone manually ran the workflow for this slot already.
  // This also covers a native run created on the boundary during migration.
  const covered = runs.some((r) => r.conclusion === "success" && Date.parse(r.created_at) >= task.slot);
  const claim = await env.DB.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE " +
    "SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<CAST(excluded.value AS INTEGER)")
    .bind(key, String(task.slot)).run();
  if (claim.meta.changes !== 1) return "already-claimed";
  if (covered) return "recent-success";
  // The claim survives an ambiguous response: GitHub might have accepted the POST.
  // Skip replay of this slot; a later slot (or an explicit manual run) can still proceed.
  const out = await call("/dispatches", "dispatch", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: task.inputs }),
  });
  return out.failure || "dispatched";
}

export async function runActionsCron(env, at, request = fetch) {
  // Use the trigger's timestamp for slot identity. Ignore very old cron deliveries;
  // the latest tick picks up any still-useful slot without replaying a backlog.
  if (!Number.isFinite(at) || Date.now() - at > 10 * MINUTE) return;
  for (const task of dueActions(at)) {
    try {
      const result = await runSlot(env, task, request);
      if (result === "already-claimed" || result === "run-already-pending") continue;
      await env.DB.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind("actions-cron-result:" + task.workflow, JSON.stringify({ slot: new Date(task.slot).toISOString(), result })).run();
      console.log("Actions cron", task.workflow, result);
    } catch {
      console.error("Actions cron", task.workflow, "state-error");
    }
  }
}
