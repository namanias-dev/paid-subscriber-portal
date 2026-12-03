/**
 * Manual SMS blast processor — test-then-bulk marketing sends via cron.
 *
 * Uses the same {@link sendBatch} path as Mission Control (caps, opt-outs,
 * DLT/GSM guards, insert-then-send). Unlike sms_promo_queue drain, this does
 * NOT lifetime-skip recipients who already received the template — matching
 * the Nov 27 marketing blast remessage behaviour.
 *
 * Only claims inside the promo quiet-hours window so a promotional template
 * is never deferred into sms_promo_queue (which would lifetime-skip remessages).
 */
import { getSupabaseAdmin } from "../supabase";
import { getSettings, getTemplate } from "./store";
import { isPromoTemplate, isWithinPromoWindow } from "./promoQuietHours";
import { sendBatch } from "./service";

export type BlastJobStatus = "pending" | "testing" | "running" | "paused" | "done" | "cancelled";
export type BlastPhase = "test" | "bulk";

export interface BlastJobRow {
  id: string;
  name: string;
  template_id: string;
  campaign_id: string;
  status: BlastJobStatus;
  register_url: string | null;
  chunk_size: number;
  meta: Record<string, unknown>;
}

export interface BlastDrainResult {
  ran: boolean;
  reason?: string;
  jobId?: string;
  campaignId?: string;
  phase?: BlastPhase;
  claimed: number;
  sent: number;
  failed: number;
  skipped: Record<string, number>;
  mode?: string;
  jobStatus?: BlastJobStatus;
  /** How many claim/send loops ran inside this invocation. */
  rounds?: number;
}

function mergeSkipped(into: Record<string, number>, from: Record<string, number>): void {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] || 0) + v;
}

function asJob(row: Record<string, unknown>): BlastJobRow {
  return {
    id: String(row.id),
    name: String(row.name),
    template_id: String(row.template_id),
    campaign_id: String(row.campaign_id),
    status: row.status as BlastJobStatus,
    register_url: (row.register_url as string) ?? null,
    chunk_size: Math.max(1, Number(row.chunk_size) || 120),
    meta: (row.meta as Record<string, unknown>) || {},
  };
}

async function activeJob(): Promise<BlastJobRow | null> {
  const db = getSupabaseAdmin();
  if (!db) return null;
  const { data } = await db
    .from("sms_blast_jobs")
    .select("*")
    .in("status", ["pending", "testing", "running"])
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return data ? asJob(data as Record<string, unknown>) : null;
}

function phaseFor(status: BlastJobStatus): BlastPhase | null {
  if (status === "pending" || status === "testing") return "test";
  if (status === "running") return "bulk";
  return null;
}

async function markJob(id: string, patch: Record<string, unknown>): Promise<void> {
  const db = getSupabaseAdmin();
  if (!db) return;
  await db
    .from("sms_blast_jobs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id);
}

/** DLT-safe first name: ASCII letters only, max 20 chars. */
function safeFirstName(raw: string): string {
  const cleaned = String(raw || "")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "") // strip non-ASCII (emoji / Indic scripts break GSM/DLT)
    .replace(/[^A-Za-z\s'-]/g, " ")
    .trim()
    .split(/\s+/)[0] || "";
  const out = cleaned.slice(0, 20);
  return out || "Aspirant";
}

async function finishRecipients(
  ids: string[],
  patch: { status: "sent" | "failed" | "skipped"; skip_reason?: string | null; last_error?: string | null; log_id?: string | null },
): Promise<void> {
  if (!ids.length) return;
  const db = getSupabaseAdmin();
  if (!db) return;
  await db
    .from("sms_blast_recipients")
    .update({
      ...patch,
      finished_at: new Date().toISOString(),
    })
    .in("id", ids);
}

/** Put claimed rows back to pending after a preflight abort so clean numbers retry. */
async function resetRecipientsPending(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const db = getSupabaseAdmin();
  if (!db) return;
  await db
    .from("sms_blast_recipients")
    .update({
      status: "pending",
      claimed_at: null,
      finished_at: null,
      skip_reason: null,
      last_error: null,
    })
    .in("id", ids);
}

async function pendingRemaining(jobId: string, phase: BlastPhase): Promise<number> {
  const db = getSupabaseAdmin();
  if (!db) return 0;
  const { count } = await db
    .from("sms_blast_recipients")
    .select("id", { count: "exact", head: true })
    .eq("job_id", jobId)
    .eq("phase", phase)
    .eq("status", "pending");
  return count || 0;
}

/**
 * Claim one chunk from the active blast job and send via sendBatch.
 * Safe to call every cron tick — no-ops when idle.
 */
export async function drainBlastJob(): Promise<BlastDrainResult> {
  const empty: BlastDrainResult = { ran: false, claimed: 0, sent: 0, failed: 0, skipped: {} };
  const db = getSupabaseAdmin();
  if (!db) return { ...empty, reason: "no_db" };

  const job = await activeJob();
  if (!job) return { ...empty, reason: "idle" };

  // Promo templates must only claim inside the IST promo window. Claiming outside
  // would hand sendBatch a promotional body that gets deferred into sms_promo_queue,
  // which lifetime-skips remessages — the opposite of this blast's purpose.
  const settings = await getSettings();
  const template = await getTemplate(job.template_id);
  if (template && isPromoTemplate(template) && !isWithinPromoWindow(settings)) {
    return {
      ...empty,
      ran: false,
      reason: "outside_promo_window",
      jobId: job.id,
      campaignId: job.campaign_id,
      jobStatus: job.status,
    };
  }

  // Arm pending → testing on first touch so operators can seed then walk away.
  if (job.status === "pending") {
    await markJob(job.id, { status: "testing", started_at: new Date().toISOString() });
    job.status = "testing";
  }

  const phase = phaseFor(job.status);
  if (!phase) return { ...empty, reason: "inactive_status", jobId: job.id, jobStatus: job.status };

  const limit = Math.max(1, Math.min(job.chunk_size || 120, 250));
  const { data: claimed, error } = await db.rpc("sms_blast_claim", {
    p_job_id: job.id,
    p_phase: phase,
    p_limit: limit,
  });
  if (error) {
    console.error("[sms_blast] claim failed", error.message);
    return { ...empty, ran: true, reason: "claim_failed", jobId: job.id, campaignId: job.campaign_id, phase };
  }

  const rows = (claimed as Record<string, unknown>[] | null) || [];
  if (!rows.length) {
    // Test phase exhausted → pause for delivery review (do NOT auto-promote).
    if (phase === "test") {
      await markJob(job.id, {
        status: "paused",
        meta: {
          ...job.meta,
          test_exhausted_at: new Date().toISOString(),
          await_delivery_review: true,
        },
      });
      return {
        ran: true,
        reason: "test_exhausted_paused",
        jobId: job.id,
        campaignId: job.campaign_id,
        phase,
        claimed: 0,
        sent: 0,
        failed: 0,
        skipped: {},
        jobStatus: "paused",
      };
    }
    // Bulk exhausted → done.
    await markJob(job.id, { status: "done", finished_at: new Date().toISOString() });
    return {
      ran: true,
      reason: "bulk_done",
      jobId: job.id,
      campaignId: job.campaign_id,
      phase,
      claimed: 0,
      sent: 0,
      failed: 0,
      skipped: {},
      jobStatus: "done",
    };
  }

  const registerUrl = (job.register_url || "").trim();
  const audienceType =
    (typeof job.meta.audience_type === "string" && job.meta.audience_type) ||
    (phase === "test" ? "person" : "leads");
  const triggerEvent =
    (typeof job.meta.trigger_event === "string" && job.meta.trigger_event) ||
    "manual_sms_blast";

  const recipients = rows.map((r) => {
    const stored =
      r.variables && typeof r.variables === "object" && !Array.isArray(r.variables)
        ? (r.variables as Record<string, string | number | null | undefined>)
        : {};
    const first = safeFirstName(String(stored.first_name || r.first_name || ""));
    const variables: Record<string, string | number | null | undefined> = {
      ...stored,
      first_name: first,
      name: first,
    };
    // Promo templates with a free-text register slot; payment templates keep
    // their own login_url default from the variable store / config.
    if (registerUrl) {
      if (variables["#var#"] == null || variables["#var#"] === "") variables["#var#"] = registerUrl;
      if (variables.login_url == null || variables.login_url === "") variables.login_url = registerUrl;
    }
    return {
      mobile: String(r.mobile),
      normalized: String(r.normalized_mobile || r.mobile),
      variables,
      relatedEntity: {
        ...(r.lead_id ? { lead_id: String(r.lead_id) } : {}),
        ...(stored.payment_id ? { payment_id: String(stored.payment_id) } : {}),
        student_name: first,
      },
      _rowId: String(r.id),
    };
  });

  const batch = await sendBatch({
    recipients: recipients.map(({ mobile, variables, relatedEntity }) => ({
      mobile,
      variables,
      relatedEntity,
    })),
    templateId: job.template_id,
    sentBy: { type: "ADMIN", userId: "sms-blast-cron" },
    audienceType,
    allowRecentOverride: true,
    bypassPromoQuietHours: false,
    campaignId: job.campaign_id,
    triggerEvent,
  });

  // sendBatch does not return per-recipient log ids — reconcile the claimed chunk
  // from aggregate + violation list. Individual sms_logs still carry campaign_id.
  const byNorm = new Map(recipients.map((r) => [r.normalized.replace(/\D/g, "").slice(-10), r._rowId]));
  if (batch.aborted) {
    // Hard preflight abort: quarantine only violators; re-queue the clean remainder
    // so one bad first_name cannot burn a whole chunk.
    const violatorIds = new Set<string>();
    for (const v of batch.violations || []) {
      const id = byNorm.get(String(v.mobile || "").replace(/\D/g, "").slice(-10));
      if (id) {
        violatorIds.add(id);
        await finishRecipients([id], {
          status: "skipped",
          skip_reason: `${v.reason}:${v.detail}`.slice(0, 240),
        });
      }
    }
    const retryIds = recipients.map((r) => r._rowId).filter((id) => !violatorIds.has(id));
    if (retryIds.length) await resetRecipientsPending(retryIds);
  } else if (batch.sent > 0 && batch.failed === 0 && Object.keys(batch.skipped).length === 0) {
    await finishRecipients(recipients.map((r) => r._rowId), { status: "sent" });
  } else {
    const skipKeys = Object.keys(batch.skipped);
    if (batch.sent > 0) {
      await finishRecipients(recipients.map((r) => r._rowId), { status: "sent" });
    } else if (skipKeys.length) {
      await finishRecipients(recipients.map((r) => r._rowId), {
        status: "skipped",
        skip_reason: skipKeys.map((k) => `${k}:${batch.skipped[k]}`).join(","),
      });
    } else {
      await finishRecipients(recipients.map((r) => r._rowId), {
        status: "failed",
        last_error: "batch_failed",
      });
    }
  }

  const remaining = await pendingRemaining(job.id, phase);
  const drainMeta = {
    ...job.meta,
    last_drain_at: new Date().toISOString(),
    last_drain: {
      phase,
      claimed: rows.length,
      sent: batch.sent,
      failed: batch.failed,
      skipped: batch.skipped,
      mode: batch.mode,
      remaining,
    },
  };

  // If test chunk just finished, pause for delivery review.
  if (phase === "test" && remaining === 0) {
    await markJob(job.id, {
      status: "paused",
      meta: {
        ...drainMeta,
        test_exhausted_at: new Date().toISOString(),
        await_delivery_review: true,
      },
    });
  } else if (phase === "bulk" && remaining === 0) {
    await markJob(job.id, {
      status: "done",
      finished_at: new Date().toISOString(),
      meta: drainMeta,
    });
  } else {
    await markJob(job.id, { meta: drainMeta });
  }

  return {
    ran: true,
    jobId: job.id,
    campaignId: job.campaign_id,
    phase,
    claimed: rows.length,
    sent: batch.sent,
    failed: batch.failed,
    skipped: batch.skipped,
    mode: batch.mode,
    jobStatus: (await activeJob())?.status || job.status,
    rounds: 1,
  };
}

/**
 * Keep claiming/sending chunks until the time budget is spent or the job is
 * idle/paused/done. One cron invocation can therefore push thousands of
 * personalized SMS (still per-recipient at the gateway — first_name differs).
 */
export async function drainBlastJobBudget(opts?: {
  /** Soft stop before Vercel kills the function. Default 270s with maxDuration 300. */
  budgetMs?: number;
  /** Safety cap on claim rounds per invocation. */
  maxRounds?: number;
}): Promise<BlastDrainResult> {
  const budgetMs = opts?.budgetMs ?? 270_000;
  const maxRounds = opts?.maxRounds ?? 40;
  const started = Date.now();
  const out: BlastDrainResult = {
    ran: false,
    claimed: 0,
    sent: 0,
    failed: 0,
    skipped: {},
    rounds: 0,
  };

  for (let i = 0; i < maxRounds; i++) {
    if (Date.now() - started >= budgetMs) {
      out.reason = out.ran ? "budget_exhausted" : "budget_exhausted_idle";
      break;
    }
    const round = await drainBlastJob();
    if (!round.ran) {
      out.reason = round.reason || "idle";
      out.jobId = round.jobId || out.jobId;
      out.campaignId = round.campaignId || out.campaignId;
      out.jobStatus = round.jobStatus || out.jobStatus;
      break;
    }
    out.ran = true;
    out.rounds = (out.rounds || 0) + 1;
    out.jobId = round.jobId;
    out.campaignId = round.campaignId;
    out.phase = round.phase;
    out.mode = round.mode;
    out.jobStatus = round.jobStatus;
    out.claimed += round.claimed;
    out.sent += round.sent;
    out.failed += round.failed;
    mergeSkipped(out.skipped, round.skipped);

    // Test phase pauses after the first successful drain — stop looping.
    if (round.phase === "test" || round.jobStatus === "paused" || round.jobStatus === "done") {
      out.reason = round.jobStatus === "paused" ? "test_exhausted_paused" : round.jobStatus === "done" ? "bulk_done" : undefined;
      break;
    }
    // Nothing claimed (e.g. only invalid mobiles left) — avoid spin.
    if (round.claimed === 0) {
      out.reason = round.reason || "nothing_claimed";
      break;
    }
  }
  return out;
}
