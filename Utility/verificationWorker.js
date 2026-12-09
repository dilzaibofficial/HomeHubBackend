// Background worker for property-photo verification.
//
// Why this exists: both the Node backend and the verification service run on
// Render's free tier and fall asleep when idle. After a long break the first
// verification can find either of them asleep (or booting for minutes), and the
// analysis itself is slow on the free CPU. Doing all of that inside the single
// HTTP request the mobile app makes means the app sees "failed" whenever it is
// slow. Instead:
//
//   * the request stores the video, records a job in MongoDB and waits only a
//     short while for a quick result (the normal case when everything is awake);
//   * otherwise it answers "received - you'll be notified" and THIS worker
//     carries on: it wakes the verification service, retries with a growing
//     delay if that fails, decides, and notifies the owner (in-app notification
//     + push) with "verified", "please retake" or "under review".
//
// The job lives in MongoDB, not in memory, so it survives this backend being
// restarted. While jobs are pending the backend also pings itself every few
// minutes (Render only counts inbound HTTP traffic as activity), so it is not
// put to sleep with work unfinished. If the work cannot be completed at all
// within JOB_DEADLINE_MS, the case is handed to the admin review queue instead
// of being left hanging.

const Property = require("../models/property");
const VerificationJob = require("../models/VerificationJob");
const VerificationSample = require("../models/VerificationSample");
const { notifyUser } = require("../controller/property");
const { uploadImageBufferOnCloudinary, deleteFromCloudinary } = require("./cloudinary");
const { waitUntilVerificationServiceReady } = require("./verificationServiceWarmup");
const { analyzeVideo, MatchingError } = require("./matchingServiceClient");

const AUTO_VERIFY_THRESHOLD = Number(process.env.VERIFICATION_AUTO_VERIFY_THRESHOLD) || 0.8;
const AUTO_REJECT_THRESHOLD = Number(process.env.VERIFICATION_AUTO_REJECT_THRESHOLD) || 0.35;

// What the user is promised, and how long the worker keeps trying before it
// hands the case to a human.
const JOB_DEADLINE_MS = (Number(process.env.VERIFICATION_DEADLINE_MINUTES) || 120) * 60 * 1000;

// Timings can be shortened through the environment (used by the automated tests);
// the defaults are what runs in production.
const envMs = (name, fallback) => Number(process.env[name]) || fallback;

const TICK_MS = envMs("VERIFICATION_TICK_MS", 15 * 1000);
const HEARTBEAT_MS = envMs("VERIFICATION_HEARTBEAT_MS", 30 * 1000);
const STALE_LOCK_MS = envMs("VERIFICATION_STALE_LOCK_MS", 3 * 60 * 1000);
const KEEPALIVE_MS = envMs("VERIFICATION_KEEPALIVE_MS", 10 * 60 * 1000);
// Per run: how long to wait for a sleeping verification service to boot, and how
// long to allow the analysis itself once it is up.
const READY_BUDGET_MS = envMs("VERIFICATION_READY_BUDGET_MS", 4 * 60 * 1000);
const ANALYSIS_BUDGET_MS = envMs("VERIFICATION_ANALYSIS_BUDGET_MS", 8 * 60 * 1000);
const RETRY_BASE_DELAY_MS = envMs("VERIFICATION_RETRY_BASE_MS", 15 * 1000);
const MAX_RETRY_DELAY_MS = envMs("VERIFICATION_MAX_RETRY_MS", 15 * 60 * 1000);

// title/body copy for each outcome - kept in one place so the in-app
// notification and the direct API response always say the same thing.
const outcomeCopy = (status, property) => ({
  verified: {
    title: "Property Verified!",
    body: `Your property "${property.title}" has been automatically verified.`,
  },
  rejected: {
    title: "Verification Didn't Match",
    body: `The video for "${property.title}" didn't match your photos closely enough. Please retake it, filming the same areas slowly and steadily.`,
  },
  pending_review: {
    title: "Verification Under Review",
    body: `Your video for "${property.title}" needs a manual check - our team will review it shortly. You can also message support from Help & Support if it's urgent.`,
  },
}[status]);

const unreadableCopy = (property) => ({
  title: "Please Retake Your Video",
  body: `We couldn't read the video you sent for "${property.title}". Please record a new one - hold the phone steady and film for about 20-40 seconds, covering the same areas as your photos - and submit it again.`,
});

const retryDelayMs = (tries) => Math.min(MAX_RETRY_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** Math.max(0, tries - 1));

// ---------------------------------------------------------------------------
// Waiters: lets the submit request wait a little while for a quick outcome
// ---------------------------------------------------------------------------

const waiters = new Map(); // attemptId (string) -> Set<(outcome|null) => void>

// Resolves with { status, score, message } if the job reaches a final outcome
// within `timeoutMs`, otherwise with null. Register BEFORE enqueueing the job.
const waitForFinalOutcome = (attemptId, timeoutMs) =>
  new Promise((resolve) => {
    const key = String(attemptId);
    const set = waiters.get(key) || new Set();
    waiters.set(key, set);
    const done = (outcome) => {
      clearTimeout(timer);
      set.delete(done);
      if (set.size === 0) waiters.delete(key);
      resolve(outcome);
    };
    const timer = setTimeout(() => done(null), Math.max(0, timeoutMs));
    set.add(done);
  });

const resolveWaiters = (attemptId, outcome) => {
  const set = waiters.get(String(attemptId));
  if (!set) return;
  for (const done of [...set]) done(outcome);
};

// ---------------------------------------------------------------------------
// Keeping this backend awake while there is unfinished work
// ---------------------------------------------------------------------------

let keepAliveTimer = null;

const startKeepAlive = () => {
  if (keepAliveTimer) return;
  // Render sets RENDER_EXTERNAL_URL itself for web services.
  const baseUrl = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_BASE_URL;
  if (!baseUrl) return;
  keepAliveTimer = setInterval(() => {
    // Goes out through the public URL on purpose: only traffic arriving via
    // Render's proxy counts as activity. The warmup route is cheap and also
    // keeps the verification service's awake-state fresh.
    fetch(`${baseUrl.replace(/\/$/, "")}/api/verification/warmup`, { signal: AbortSignal.timeout(30000) }).catch(() => {});
  }, KEEPALIVE_MS);
  if (keepAliveTimer.unref) keepAliveTimer.unref();
};

const stopKeepAlive = () => {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
};

// ---------------------------------------------------------------------------
// Job state helpers
// ---------------------------------------------------------------------------

const ACTIVE_STATES = ["pending", "running"];

const setStage = (job, stage) => VerificationJob.updateOne({ _id: job._id }, { $set: { stage } });

const finishJob = (job, patch) =>
  VerificationJob.updateOne(
    { _id: job._id },
    { $set: { ...patch, lockedAt: null, finishedAt: new Date() } }
  );

const scheduleRetry = async (job, message) => {
  const delay = retryDelayMs(job.tries);
  console.warn(
    `[verification ${job.attemptId}] will retry in ${Math.round(delay / 1000)}s (try ${job.tries}): ${message}`
  );
  await VerificationJob.updateOne(
    { _id: job._id },
    {
      $set: {
        state: "pending",
        stage: "queued",
        lastError: String(message).slice(0, 300),
        nextRunAt: new Date(Date.now() + delay),
        lockedAt: null,
      },
    }
  );
};

// The property still belongs to this attempt and nobody (an admin, a newer
// submission, an earlier run of this same job) has decided it in the meantime.
const isStillOurs = (property, job) =>
  Boolean(property) &&
  String(property.verificationAttemptId || "") === String(job.attemptId) &&
  property.verificationStatus === "pending_review" &&
  !property.verificationDecisionSource &&
  (property.verificationScore === null || property.verificationScore === undefined);

// Filter used for every write that decides this attempt: only succeeds if the
// property is still waiting for exactly this attempt's automatic result.
const ourPendingFilter = (job) => ({
  _id: job.propertyId,
  verificationAttemptId: job.attemptId,
  verificationStatus: "pending_review",
  verificationDecisionSource: null,
  verificationScore: null,
});

const abandon = async (job, tag, reason) => {
  console.warn(`${tag} abandoned: ${reason}`);
  // The video was stored just for this attempt - make sure it doesn't linger,
  // unless the property still points at it (e.g. an earlier run of this job
  // already queued it for an admin to review).
  if (job.videoPublicId) {
    const stillReferenced = await Property.exists({
      _id: job.propertyId,
      verificationVideoPublicId: job.videoPublicId,
    });
    if (!stillReferenced) await deleteFromCloudinary(job.videoPublicId, "video");
  }
  await finishJob(job, { state: "failed", outcome: "abandoned", lastError: String(reason).slice(0, 300) });
  return null;
};

// ---------------------------------------------------------------------------
// Reaching an outcome
// ---------------------------------------------------------------------------

const decide = (score) => {
  if (score >= AUTO_VERIFY_THRESHOLD) return { status: "verified", labelSource: "auto_verify" };
  if (score <= AUTO_REJECT_THRESHOLD) return { status: "rejected", labelSource: "auto_reject" };
  return { status: "pending_review", labelSource: null }; // labelled later by an admin
};

// Persist a labeled sample per reference photo for the internal dataset. One bad
// frame upload must never block the decision from reaching the user, so this is
// best-effort (allSettled) and skipped if samples for this attempt already exist.
const recordSamples = async (property, job, mlResult, status, labelSource) => {
  try {
    if (await VerificationSample.exists({ propertyId: property._id, attemptId: job.attemptId })) return;
    const perPhoto = Array.isArray(mlResult.perPhoto) ? mlResult.perPhoto : [];
    await Promise.allSettled(
      perPhoto.map(async (entry) => {
        if (!entry || !entry.matchedFrameBase64) return;
        const uploadedFrame = await uploadImageBufferOnCloudinary(
          entry.matchedFrameBase64,
          `verification_samples/${property._id}`
        );
        if (!uploadedFrame) return;
        await VerificationSample.create({
          propertyId: property._id,
          attemptId: job.attemptId,
          referencePhotoUrl: entry.referencePhotoUrl,
          matchedFrameUrl: uploadedFrame.secureUrl,
          matchedFramePublicId: uploadedFrame.publicId,
          score: entry.score,
          label: status === "verified" ? "match" : status === "rejected" ? "no_match" : null,
          labelSource,
        });
      })
    );
  } catch (error) {
    console.error("Error recording verification samples:", error);
  }
};

const notifyOwner = async (property, copy) => {
  try {
    await notifyUser(property.propertyowner, copy.title, copy.body, {
      type: "verification_result",
      propertyId: property._id,
      forOwner: true,
    });
  } catch (error) {
    console.error("Error notifying property owner:", error);
  }
};

// The matching service produced scores: decide, record, notify.
// Returns { status, score, message }, or null if the property is no longer ours.
// `onDecided` is called with that outcome the moment the decision is stored, so a
// submit request that is still waiting can answer right away instead of also
// waiting for the (slower) housekeeping that follows.
const finalizeFromScores = async (job, mlResult, onDecided = () => {}) => {
  const score = typeof mlResult.aggregateScore === "number" ? mlResult.aggregateScore : 0;
  const { status, labelSource } = decide(score);
  const set = {
    verificationStatus: status,
    verificationScore: score,
    verificationDecidedAt: status === "pending_review" ? null : new Date(),
    verificationDecisionSource: status === "pending_review" ? null : "auto",
  };
  if (status !== "pending_review") {
    // Auto-decided - no reason to keep the video any longer than it took to score it.
    set.verificationVideoUrl = null;
    set.verificationVideoPublicId = null;
  }
  // else (pending_review): keep the video fields populated for the admin review UI.

  // The decision itself is one atomic write that only succeeds while the
  // property is still waiting for this attempt - so an admin deciding first, or
  // a duplicate run, can never be overwritten.
  const previous = await Property.findOneAndUpdate(ourPendingFilter(job), { $set: set }, { new: false });
  if (!previous) return null;

  const copy = outcomeCopy(status, previous);
  const outcome = { status, score, message: copy.body };
  onDecided(outcome);

  await recordSamples(previous, job, mlResult, status, labelSource);
  if (status !== "pending_review" && previous.verificationVideoPublicId) {
    await deleteFromCloudinary(previous.verificationVideoPublicId, "video");
  }
  await notifyOwner(previous, copy);
  return outcome;
};

// The video could not be read at all: tell the owner to record a new one.
const finalizeUnreadable = async (job) => {
  const previous = await Property.findOneAndUpdate(
    ourPendingFilter(job),
    {
      $set: {
        verificationStatus: "rejected",
        verificationScore: 0,
        verificationDecidedAt: new Date(),
        verificationDecisionSource: "auto",
        verificationVideoUrl: null,
        verificationVideoPublicId: null,
      },
    },
    { new: false }
  );
  if (!previous) return null;
  if (previous.verificationVideoPublicId) {
    await deleteFromCloudinary(previous.verificationVideoPublicId, "video");
  }
  const copy = unreadableCopy(previous);
  await notifyOwner(previous, copy);
  return { status: "rejected", score: 0, message: copy.body };
};

// Automatic verification could not be completed (service unavailable for the
// whole allowed time, or the case can't be scored automatically): leave the
// property in "under review" with its video, which puts it in the admin queue
// now that the job is no longer active.
const handOverToAdmin = async (job, tag, reason) => {
  const property = await Property.findOne(ourPendingFilter(job));
  if (!property) return abandon(job, tag, "property changed before it could be handed to an admin");
  console.warn(`${tag} handed to the admin review queue: ${reason}`);
  await finishJob(job, { state: "failed", outcome: "needs_manual", lastError: String(reason).slice(0, 300) });
  const copy = outcomeCopy("pending_review", property);
  await notifyOwner(property, copy);
  return { status: "pending_review", score: null, message: copy.body };
};

const retryOrHandOver = async (job, tag, message) => {
  if (Date.now() >= new Date(job.deadlineAt).getTime()) {
    return handOverToAdmin(job, tag, `still failing after the allowed time: ${message}`);
  }
  await scheduleRetry(job, message);
  return null;
};

// ---------------------------------------------------------------------------
// Processing one job
// ---------------------------------------------------------------------------

// Resolves with the final outcome, or null when there is none (yet) - either a
// retry was scheduled or the job was abandoned.
const processJob = async (job, tag) => {
  let property = await Property.findById(job.propertyId);
  if (!isStillOurs(property, job)) {
    return abandon(job, tag, "property was decided or changed since submission");
  }

  try {
    // The verification service sleeps independently of this backend - wake it
    // and wait for it (this is also the "retry after it went to sleep" step).
    console.log(`${tag} waiting for the verification service`);
    await setStage(job, "waking");
    const ready = await waitUntilVerificationServiceReady({ budgetMs: READY_BUDGET_MS });
    if (!ready) {
      throw new MatchingError("The verification service did not wake up in time", "transient");
    }

    // Re-read: the photos or the claim may have changed while we waited.
    property = await Property.findById(job.propertyId);
    if (!isStillOurs(property, job)) {
      return abandon(job, tag, "property was decided or changed while waiting for the service");
    }

    console.log(`${tag} analyzing`);
    await setStage(job, "analyzing");
    const mlResult = await analyzeVideo(property, { deadline: Date.now() + ANALYSIS_BUDGET_MS });

    await setStage(job, "finishing");
    const outcome = await finalizeFromScores(job, mlResult, (decided) => resolveWaiters(job.attemptId, decided));
    if (!outcome) return abandon(job, tag, "property was decided by someone else before the result arrived");
    await finishJob(job, { state: "done", outcome: outcome.status });
    console.log(`${tag} finished: ${outcome.status} (score ${outcome.score})`);
    return outcome;
  } catch (error) {
    if (!(error instanceof MatchingError)) throw error;
    console.warn(`${tag} ${error.kind}: ${error.message}`);

    if (error.kind === "bad_video") {
      const outcome = await finalizeUnreadable(job);
      if (!outcome) return abandon(job, tag, "property was decided by someone else");
      await finishJob(job, { state: "done", outcome: "unreadable", lastError: error.message.slice(0, 300) });
      return outcome;
    }
    if (error.kind === "cannot_process") {
      return handOverToAdmin(job, tag, error.message);
    }
    return retryOrHandOver(job, tag, error.message);
  }
};

const runJob = async (job) => {
  const tag = `[verification ${job.attemptId}]`;
  const heartbeat = setInterval(() => {
    VerificationJob.updateOne({ _id: job._id, state: "running" }, { $set: { lockedAt: new Date() } }).catch(() => {});
  }, HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  try {
    const outcome = await processJob(job, tag);
    resolveWaiters(job.attemptId, outcome);
  } catch (error) {
    // Something unexpected (e.g. a database hiccup) - never leave the job
    // "running"; treat it like any other transient failure.
    console.error(`${tag} unexpected error:`, error);
    try {
      const outcome = await retryOrHandOver(job, tag, error.message || "unexpected error");
      resolveWaiters(job.attemptId, outcome);
    } catch (innerError) {
      console.error(`${tag} could not even reschedule:`, innerError);
      resolveWaiters(job.attemptId, null);
    }
  } finally {
    clearInterval(heartbeat);
  }
};

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

let loopTimer = null;
let processing = false;

const claimNextDueJob = () =>
  VerificationJob.findOneAndUpdate(
    { state: "pending", nextRunAt: { $lte: new Date() } },
    { $set: { state: "running", lockedAt: new Date(), stage: "queued" }, $inc: { tries: 1 } },
    { sort: { nextRunAt: 1 }, new: true }
  );

// Jobs left "running" by a process that died.
const recoverStaleJobs = (maxAgeMs = STALE_LOCK_MS) =>
  VerificationJob.updateMany(
    {
      state: "running",
      $or: [{ lockedAt: null }, { lockedAt: { $lt: new Date(Date.now() - maxAgeMs) } }],
    },
    { $set: { state: "pending", nextRunAt: new Date(), lockedAt: null } }
  );

const hasActiveJobs = async () => Boolean(await VerificationJob.exists({ state: { $in: ACTIVE_STATES } }));

const stopLoop = () => {
  if (loopTimer) clearInterval(loopTimer);
  loopTimer = null;
  stopKeepAlive();
};

const tick = async () => {
  if (processing) return;
  processing = true;
  try {
    await recoverStaleJobs();
    for (let i = 0; i < 50; i += 1) {
      const job = await claimNextDueJob();
      if (!job) break;
      await runJob(job);
    }
  } catch (error) {
    console.error("Verification worker tick failed:", error);
  } finally {
    processing = false;
  }
  try {
    // Keep ticking (and keep this backend awake) while anything is unfinished -
    // including a retry this very run just scheduled; stop once nothing is.
    if (await hasActiveJobs()) ensureLoop();
    else stopLoop();
  } catch (error) {
    console.error("Verification worker could not check for pending jobs:", error);
  }
};

const ensureLoop = () => {
  if (!loopTimer) {
    loopTimer = setInterval(() => {
      tick().catch(() => {});
    }, TICK_MS);
    if (loopTimer.unref) loopTimer.unref();
  }
  startKeepAlive();
};

// Called right after a job row was created: start processing it now.
const enqueueVerificationJob = () => {
  ensureLoop();
  setImmediate(() => {
    tick().catch(() => {});
  });
};

// Call once at boot, after the database is connected: pick up whatever a
// previous run of this backend left unfinished.
const startVerificationWorker = async () => {
  try {
    // A freshly started process has no run in flight, so anything still marked
    // "running" belongs to one that died.
    await recoverStaleJobs(0);
    if (await hasActiveJobs()) {
      console.log("Resuming unfinished property verifications");
      ensureLoop();
      setImmediate(() => {
        tick().catch(() => {});
      });
    }
  } catch (error) {
    console.error("Could not start the verification worker:", error);
  }
};

module.exports = {
  startVerificationWorker,
  enqueueVerificationJob,
  waitForFinalOutcome,
  outcomeCopy,
  JOB_DEADLINE_MS,
  // exported for tests
  _tick: tick,
};
