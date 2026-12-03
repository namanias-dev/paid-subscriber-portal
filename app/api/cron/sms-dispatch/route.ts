import { NextResponse } from "next/server";
import { getPayments, getWebinars, getAllCourseEnrollments } from "@/lib/dataProvider";
import { resolveAudience, type AudienceSpec } from "@/lib/sms/audiences";
import { getRule, getSettings, touchRuleLastRun } from "@/lib/sms/store";
import { sendSms, istMinutesOfDay, pollDeliveryStatuses } from "@/lib/sms/service";
import { varsForPaymentAutoSms } from "@/lib/sms/paymentNudge";
import { normalizeIndianMobile } from "@/lib/phone";
import type { SmsAutoRule } from "@/lib/sms/types";
import { deriveCollections, isSupersededEnrollment } from "@/lib/installments";
import { fireAutomationEvent } from "@/lib/journey-automation/events";
import { drainPromoQueue, hasDuePromoQueueWork } from "@/lib/sms/promoQueue";

export const dynamic = "force-dynamic";
/** 300s so a manual blast chunk (~200 personalized sends) finishes inside one cron tick. */
export const maxDuration = 300;

/**
 * Hourly (IST top-of-hour) SMS scheduler. ALL jobs no-op unless their auto-rule
 * is enabled. Idempotent: every send carries a per-(mobile,webinar,date) or
 * per-payment dedupe_key, and sendSms inserts-then-sends under a UNIQUE index so
 * re-runs / overlapping invocations cannot double-send.
 *
 * Vercel cron runs hourly ("5 * * * *") so delayed payment nudges (pending /
 * abandoned) land inside the IST send window the same day. Extra pings are safe.
 */
function istDateKey(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function istDateKeyOf(iso: string): string { return istDateKey(new Date(iso)); }

/**
 * Resolve a webinar automation's recipient spec from its (optional) audience_type
 * override, falling back to the job's default when unset/unknown. The paid /
 * not-paid options reuse the SAME PAID-wins primitive as Mission Control
 * (resolveFilteredAudience → getWebinarPaymentStatusesForSlug), so an automation
 * can target only-paid or only-not-paid registrants without any parallel logic.
 */
function webinarSpecForRule(rule: SmsAutoRule, w: { id: string; slug: string }, fallback: AudienceSpec): AudienceSpec {
  switch (rule.audience_type) {
    case "webinar_registered": return { type: "webinar_registered", webinarId: w.id, webinarSlug: w.slug };
    case "webinar_not_registered": return { type: "webinar_not_registered", webinarId: w.id, webinarSlug: w.slug };
    case "webinar_attendees": return { type: "webinar_attendees", webinarId: w.id, webinarSlug: w.slug };
    case "webinar_no_show": return { type: "webinar_no_show", webinarId: w.id, webinarSlug: w.slug };
    case "payment_paid": return { type: "filtered", filters: { webinarSlug: w.slug, paymentStatus: "paid" } };
    case "payment_not_paid": return { type: "filtered", filters: { webinarSlug: w.slug, paymentStatus: "notpaid" } };
    default: return fallback;
  }
}

async function sendToAudience(rule: SmsAutoRule, spec: AudienceSpec, webinarId: string | null, dateKey: string): Promise<number> {
  if (!rule.enabled || !rule.template_id) return 0;
  const recipients = await resolveAudience(spec);
  let sent = 0;
  for (const r of recipients) {
    const idPart = webinarId ? `${webinarId}:${dateKey}` : dateKey;
    const res = await sendSms({
      mobile: r.mobile,
      templateId: rule.template_id,
      variables: r.vars,
      relatedEntity: r.entity,
      sentBy: { type: "SYSTEM" },
      triggerEvent: rule.trigger,
      audienceType: rule.audience_type,
      enforceWindow: true,
      dedupeKey: `${rule.trigger}:${rule.template_id}:${r.normalized}:${idPart}`,
    });
    if (res.ok) sent++;
  }
  if (sent > 0) touchRuleLastRun(rule.trigger);
  return sent;
}

async function run(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const url = new URL(req.url);
    const provided = url.searchParams.get("secret") || req.headers.get("authorization")?.replace("Bearer ", "");
    if (provided !== secret) return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }

  const now = new Date();
  const istMins = istMinutesOfDay(now);
  const istHour = Math.floor(istMins / 60);
  const today = istDateKey(now);
  const result: Record<string, number> = {};
  const notesState: Record<string, string> = {};

  try {
    // Cheap promo peek first — skip claim/enrolment when idle. Payment + webinar
    // + DLR paths still run (they do not ride sms_promo_queue).
    const promoDue = await hasDuePromoQueueWork();
    result.promo_due = promoDue ? 1 : 0;

    const webinars = await getWebinars();
    const settings = await getSettings();

    // ---- delayed payment nudges (T1 pending, T6 abandoned) ----
    const payments = await getPayments();
    const pendingRule = await getRule("payment_pending");
    if (pendingRule?.enabled && pendingRule.template_id) {
      const delayMs = (pendingRule.delay_minutes || 60) * 60000;
      let n = 0;
      for (const p of payments) {
        // Skip superseded attempts: another attempt for this student+item was
        // already paid/approved, so this one needs no payment-pending nudge.
        if (p.is_superseded) continue;
        const isPending = p.status === "PENDING" || p.status === "VERIFYING" || p.status === "pending";
        const age = Date.now() - new Date(p.created_at).getTime();
        if (!isPending || age < delayMs || age > 36 * 3600 * 1000) continue;
        const d = normalizeIndianMobile(p.phone).digits10;
        if (!d) continue;
        const res = await sendSms({
          mobile: d, templateId: pendingRule.template_id,
          variables: await varsForPaymentAutoSms(p),
          relatedEntity: { payment_id: p.id, student_name: p.student_name },
          sentBy: { type: "SYSTEM" }, triggerEvent: "payment_pending", audienceType: "payment_pending",
          enforceWindow: true, dedupeKey: `payment_pending:${pendingRule.template_id}:${d}:${p.id}`,
        });
        if (res.ok) n++;
      }
      if (n > 0) touchRuleLastRun("payment_pending");
      result.payment_pending = n;
    }
    const abandRule = await getRule("payment_abandoned");
    if (abandRule?.enabled && abandRule.template_id) {
      // No extra delay by default (abandon sweep already marked ABANDONED).
      // Optional delay_minutes on the rule still honored if set explicitly.
      // Cap at 36h so stale abandoned attempts don't get infinite retries.
      const delayMs = (abandRule.delay_minutes ?? 0) * 60000;
      let n = 0;
      // One abandoned nudge per phone per cron pass — repeat checkouts (same
      // student, many ABANDONED rows) must not spam 4 identical texts.
      const nudgedPhone = new Set<string>();
      for (const p of payments) {
        if (p.status !== "ABANDONED" || p.is_superseded) continue;
        const age = Date.now() - new Date(p.created_at).getTime();
        if (age < delayMs || age > 36 * 3600 * 1000) continue;
        const d = normalizeIndianMobile(p.phone).digits10;
        if (!d || nudgedPhone.has(d)) continue;
        const res = await sendSms({
          mobile: d, templateId: abandRule.template_id,
          variables: await varsForPaymentAutoSms(p),
          relatedEntity: { payment_id: p.id, student_name: p.student_name },
          sentBy: { type: "SYSTEM" }, triggerEvent: "payment_abandoned", audienceType: "abandoned",
          enforceWindow: true, dedupeKey: `payment_abandoned:${abandRule.template_id}:${d}:${p.id}`,
        });
        if (res.ok) { n++; nudgedPhone.add(d); }
        else if (res.skipped === "duplicate" || res.skipped === "recent_duplicate") nudgedPhone.add(d);
      }
      if (n > 0) touchRuleLastRun("payment_abandoned");
      result.payment_abandoned = n;
    }

    // ---- webinar schedule jobs ----
    for (const w of webinars) {
      if (!w.datetime) continue;
      const startMs = new Date(w.datetime).getTime();
      const endMs = w.end_datetime ? new Date(w.end_datetime).getTime() : startMs + 3 * 3600 * 1000;
      const minsToStart = Math.round((startMs - Date.now()) / 60000);
      const startDay = istDateKeyOf(w.datetime);

      // day-before (default 18:00 IST)
      const dayBefore = await getRule("webinar_day_before");
      if (dayBefore?.enabled) {
        const tomorrow = istDateKey(new Date(Date.now() + 24 * 3600 * 1000));
        const targetHour = Number((dayBefore.schedule_time || "18:00").split(":")[0]);
        if (startDay === tomorrow && istHour === targetHour) {
          const spec = webinarSpecForRule(dayBefore, w, { type: "webinar_registered", webinarId: w.id, webinarSlug: w.slug });
          result.webinar_day_before = (result.webinar_day_before || 0) + await sendToAudience(dayBefore, spec, w.id, today);
        }
      }

      // same-day 10:00 IST dual job (registered T9 vs not-registered T12)
      if (startDay === today && istHour === 10) {
        const reg = await getRule("webinar_sameday_registered");
        if (reg?.enabled) result.sameday_registered = (result.sameday_registered || 0) + await sendToAudience(reg, webinarSpecForRule(reg, w, { type: "webinar_registered", webinarId: w.id, webinarSlug: w.slug }), w.id, today);
        const inv = await getRule("webinar_sameday_invite");
        if (inv?.enabled) result.sameday_invite = (result.sameday_invite || 0) + await sendToAudience(inv, webinarSpecForRule(inv, w, { type: "webinar_not_registered", webinarId: w.id, webinarSlug: w.slug }), w.id, today);
      }

      // ~1 hour before
      const soon = await getRule("webinar_starting_soon");
      if (soon?.enabled && minsToStart <= 60 && minsToStart > 0) {
        const spec = webinarSpecForRule(soon, w, { type: "webinar_registered", webinarId: w.id, webinarSlug: w.slug });
        result.starting_soon = (result.starting_soon || 0) + await sendToAudience(soon, spec, w.id, today);
      }

      // post-webinar T19: end + offset elapsed (within window via enforceWindow).
      // Attendees-only by default; fall back to all-registered ONLY when the
      // setting is on AND there are no tracked attendees (else send to nobody).
      const t19 = await getRule("post_webinar_thankyou");
      if (t19?.enabled) {
        const offsetMs = (t19.offset_minutes ?? settings.t19OffsetMinutes ?? 240) * 60000;
        if (Date.now() >= endMs + offsetMs && Date.now() < endMs + offsetMs + 24 * 3600 * 1000) {
          let spec = webinarSpecForRule(t19, w, { type: "webinar_attendees", webinarId: w.id, webinarSlug: w.slug });
          // fallback-to-all-registered only applies to the default attendees spec.
          if (settings.t19FallbackAllRegistered && spec.type === "webinar_attendees") {
            const attendees = await resolveAudience(spec);
            if (attendees.length === 0) spec = { type: "webinar_registered", webinarId: w.id, webinarSlug: w.slug };
          }
          result.post_webinar = (result.post_webinar || 0) + await sendToAudience(t19, spec, w.id, istDateKeyOf(new Date(endMs).toISOString()));
        }
      }
    }

    // ---- Journey Automation event-capture: installment_overdue ----
    // Skip the heavy all-enrolments scan on idle promo ticks. Still run once
    // per IST hour (first */10 slot) so overdue capture does not starve.
    const runEnrollmentScan = promoDue || istMins % 60 < 10;
    if (runEnrollmentScan) {
      try {
        const enrollments = await getAllCourseEnrollments();
        let captured = 0;
        const nowMs = Date.now();
        for (const e of enrollments) {
          if (e.status === "cancelled") continue;
          // A row superseded by a batch transfer keeps its old unpaid lines, so
          // dunning it would chase a plan that has already been replaced.
          if (isSupersededEnrollment(e)) continue;
          const col = deriveCollections(e);
          if (col.missedInstallments <= 0) continue;
          for (const line of e.schedule || []) {
            if (line.kind !== "installment" || line.paid) continue;
            if (line.status === "waived" || line.status === "cancelled") continue;
            if (!line.due || new Date(line.due).getTime() >= nowMs) continue;
            fireAutomationEvent({
              eventType: "installment_overdue",
              occurredAt: line.due,
              enrollmentId: e.id,
              phone: e.phone,
              payload: { installment_no: line.no, amount: line.amount, due: line.due, course_id: e.course_id, days_overdue: col.daysOverdue },
              dedupeKey: `installment_overdue:${e.id}:${line.no}`,
              source: "cron",
            });
            captured++;
          }
        }
        result.installment_overdue_captured = captured;
      } catch { /* non-fatal: event capture never breaks the cron */ }
    } else {
      result.installment_overdue_skipped = 1;
    }

    // ---- DLT flag reconciliation (heal stuck drafts on approved seeds) ----
    try {
      const { reconcileDltTemplateFlags } = await import("@/lib/sms/dltReconcile");
      // Once per IST day in the 11:00 window.
      if (istMins >= 11 * 60 && istMins < 11 * 60 + 10) {
        const rec = await reconcileDltTemplateFlags();
        result.dlt_reconcile_checked = rec.checked;
        result.dlt_reconcile_healed = rec.healed.length;
      }
    } catch { /* non-fatal */ }

    // ---- Grandfather notice queue (armed pilot / queued cohorts) ----
    // Arm switch is grandfather_notice_queue.armed — not MC rule.enabled.
    try {
      const {
        drainArmedGrandfatherNotices,
        maybeAutoArmQueued53,
      } = await import("@/lib/sms/grandfatherNoticeSend");
      const schedMins = 11 * 60; // 11:00 IST
      if (istMins >= schedMins && istMins < schedMins + 10) {
        // After pilot day: try auto-arm 53 if delivery ≥8/10 (no-op if already armed / held).
        const auto = await maybeAutoArmQueued53("2026-08-06");
        result.grandfather_53_armed = auto.armed;
        result.grandfather_53_held = auto.held ? 1 : 0;
        result.grandfather_pilot_ok = auto.pilot.ok ? 1 : 0;
        result.grandfather_pilot_accepted = auto.pilot.deliveredOrAccepted;

        const gf = await drainArmedGrandfatherNotices();
        result.grandfather_scanned = gf.scanned;
        result.grandfather_sent = gf.sent;
        result.grandfather_failed = gf.failed;
        result.grandfather_skipped = gf.skipped;
      }
    } catch { /* non-fatal */ }

    // ---- Mission Control: installment_access_reminder (§5 taper scanner) ----
    // TAPER_DAY_OFFSETS cadence — not daily-until-paid. MC rule enabled=false at ship.
    try {
      const accessRule = await getRule("installment_access_reminder");
      if (accessRule?.enabled) {
        const sched = accessRule.schedule_time || "11:00";
        const [hh, mm] = sched.split(":").map((x) => Number(x));
        const targetMins = (Number.isFinite(hh) ? hh : 11) * 60 + (Number.isFinite(mm) ? mm : 0);
        // */10 cron: fire in the 10-minute window containing schedule_time.
        if (istMins >= targetMins && istMins < targetMins + 10) {
          const { runAccessAutomation, printAutoReport } = await import("@/lib/sms/accessAutomation");
          const report = await runAccessAutomation();
          printAutoReport(report);
          result.installment_access_reminder_sent = report.sent;
          result.installment_access_reminder_would = report.wouldSend.length;
          if (report.sent > 0 || report.wouldSend.length > 0) {
            touchRuleLastRun("installment_access_reminder");
          }
        }
      }
    } catch { /* non-fatal */ }

    // ---- Notes Store automations (approved DLT templates; each gated by flag,
    // rule, cutover and template hold — see lib/store/sms/automation) ----
    try {
      const { runNotesSmsAutomations } = await import("@/lib/store/sms/automation");
      const { runNotesNewLeadPromo } = await import("@/lib/sms/notesLeadPromo");
      const notes = [...(await runNotesSmsAutomations(now)), await runNotesNewLeadPromo(now)];
      for (const job of notes) {
        result[`${job.trigger}_submitted`] = job.submitted;
        result[`${job.trigger}_failed`] = job.failed;
        if (job.reason) notesState[job.trigger] = job.reason;
      }
    } catch { /* non-fatal */ }

    // ---- delivery-report PULL: promote open SENT logs via JustGoSMS http-dlr.php ----
    try {
      const dlr = await pollDeliveryStatuses({ sinceDays: 3, limit: 500 });
      result.dlr_scanned = dlr.scanned;
      result.dlr_delivered = dlr.delivered;
      result.dlr_failed = dlr.failed;
    } catch { /* non-fatal */ }

    // ---- promo quiet-hours drain (claim → send once, paced) ----
    // Skip RPC claim when peek shows nothing due (preserves claim semantics when due).
    if (promoDue) {
      try {
        const drained = await drainPromoQueue({ limit: 20, gapMs: 350 });
        result.promo_claimed = drained.claimed;
        result.promo_sent = drained.sent;
        result.promo_skipped = drained.skipped;
        result.promo_failed = drained.failed;
      } catch { /* non-fatal: never break the rest of the cron */ }
    } else {
      result.promo_claimed = 0;
      result.promo_sent = 0;
      result.promo_skipped = 0;
      result.promo_failed = 0;
    }

    // ---- manual marketing blast (test-then-bulk) ----
    // Uses sendBatch so remessage is allowed; paused after test for delivery review.
    // Loop chunks for most of the 300s function budget — personalized first_name
    // cannot be one JustGoSMS PUSH-BULK call, but one cron tick can still fire
    // thousands of concurrent per-recipient sends.
    try {
      const { drainBlastJobBudget } = await import("@/lib/sms/blastJob");
      const blast = await drainBlastJobBudget({ budgetMs: 270_000, maxRounds: 40 });
      result.blast_ran = blast.ran ? 1 : 0;
      result.blast_claimed = blast.claimed;
      result.blast_sent = blast.sent;
      result.blast_failed = blast.failed;
      result.blast_rounds = blast.rounds || 0;
      if (blast.reason) notesState.blast = blast.reason;
      if (blast.campaignId) notesState.blast_campaign = blast.campaignId;
      if (blast.jobStatus) notesState.blast_status = blast.jobStatus;
    } catch { /* non-fatal */ }

    return NextResponse.json({ ok: true, istHour, result, notes: notesState, ts: Date.now() });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: Request) { return run(req); }
export async function POST(req: Request) { return run(req); }
