// Talks to the separately-hosted matching service (verification-service/).
//
// One call, analyzeVideo(), runs one analysis attempt and either returns the
// service's result or throws a MatchingError saying what kind of problem it was
// - which is what lets the background worker decide between "try again later",
// "ask the user to retake the video" and "hand this to an admin".

// kind:
//   "transient"      - the service is asleep / restarting / slow / unreachable.
//                      Nothing is wrong with the video; worth retrying later.
//   "bad_video"      - the video itself can't be analyzed (unreadable, no frames,
//                      too large). Retrying the same file won't help; the owner
//                      needs to record a new one.
//   "cannot_process" - can't be decided automatically and a new video wouldn't
//                      change that (e.g. the listing photos can't be loaded).
class MatchingError extends Error {
  constructor(message, kind = "transient") {
    super(message);
    this.name = "MatchingError";
    this.kind = kind;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ML_JOB_POLL_MS = Number(process.env.VERIFICATION_POLL_MS) || 3000;
// Consecutive failed polls before we conclude the service went away mid-job.
const MAX_POLL_FAILURES = 10;
// The synchronous /verify call (only used against a service that predates the
// job API) - one long request, bounded by what Render's edge tolerates.
const SYNC_CALL_TIMEOUT_MS = Number(process.env.ML_VERIFY_TIMEOUT_MS) || 120000;

const mlRequest = async (path, { method = "GET", body, timeoutMs = 30000 } = {}) => {
  const baseUrl = process.env.ML_VERIFICATION_SERVICE_URL;
  const secret = process.env.ML_VERIFICATION_SERVICE_SECRET;
  if (!baseUrl || !secret) {
    throw new MatchingError("Verification service is not configured", "cannot_process");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Service-Secret": secret },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
};

// The service reports failures as { status, code, detail } (job API) - turn that
// into a MatchingError of the right kind.
const errorFromReport = (report) => {
  const code = report && report.code;
  const detail = (report && report.detail) || "verification failed";
  if (code === "video_unreadable" || code === "video_too_large") {
    return new MatchingError(detail, "bad_video");
  }
  if (code === "reference_photos_unreadable") {
    return new MatchingError(detail, "cannot_process");
  }
  // video_download_failed, internal, anything unknown: not the user's doing.
  return new MatchingError(detail, "transient");
};

// Analysis through the job API: start a job, then poll it, so no single request
// has to stay open for the whole analysis (Render's edge cuts requests off at
// ~100s, which a real phone video can exceed on the free CPU).
// Resolves with the result, or null if the service has no job API (older
// deployment). Throws MatchingError otherwise.
const analyzeViaJob = async (payload, deadline) => {
  let jobId;
  try {
    const startRes = await mlRequest("/verify/jobs", { method: "POST", body: payload, timeoutMs: 30000 });
    if (startRes.status === 404 || startRes.status === 405) return null;
    if (startRes.status === 429) throw new MatchingError("The verification service is busy", "transient");
    if (!startRes.ok) throw new MatchingError(`Could not start analysis (HTTP ${startRes.status})`, "transient");
    jobId = (await startRes.json()).jobId;
    if (!jobId) throw new MatchingError("The verification service returned no job id", "transient");
  } catch (error) {
    if (error instanceof MatchingError) throw error;
    throw new MatchingError(`Could not reach the verification service: ${error.message}`, "transient");
  }

  let consecutiveFailures = 0;
  while (Date.now() < deadline) {
    await sleep(ML_JOB_POLL_MS);
    let data;
    try {
      const pollRes = await mlRequest(`/verify/jobs/${jobId}`, { timeoutMs: 20000 });
      if (pollRes.status === 404) {
        // The service restarted and forgot the job.
        throw new MatchingError("The verification service restarted during the analysis", "transient");
      }
      if (!pollRes.ok) throw new Error(`HTTP ${pollRes.status}`);
      data = await pollRes.json();
      consecutiveFailures = 0;
    } catch (error) {
      if (error instanceof MatchingError) throw error;
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_POLL_FAILURES) {
        throw new MatchingError("The verification service stopped responding during the analysis", "transient");
      }
      continue;
    }

    if (data.state === "done") return data.result;
    if (data.state === "error") {
      console.error("Verification service reported a failure:", JSON.stringify(data.error));
      throw errorFromReport(data.error);
    }
    // queued / running - keep polling
  }
  throw new MatchingError("The analysis is taking longer than expected", "transient");
};

// Analysis through the single long /verify call - the only option against a
// service without the job API.
const analyzeViaSyncCall = async (payload, deadline) => {
  const remaining = deadline - Date.now();
  if (remaining < 5000) throw new MatchingError("No time left for the analysis", "transient");
  let response;
  try {
    response = await mlRequest("/verify", {
      method: "POST",
      body: payload,
      timeoutMs: Math.min(SYNC_CALL_TIMEOUT_MS, remaining),
    });
  } catch (error) {
    if (error instanceof MatchingError) throw error;
    throw new MatchingError(
      error.name === "AbortError" ? "The verification service timed out" : `Could not reach the verification service: ${error.message}`,
      "transient"
    );
  }
  if (response.ok) return response.json();

  const body = await response.text();
  console.error("Verification service error:", response.status, body);
  if (response.status === 422) {
    const unreadable = /frames|open downloaded video|too large/i.test(body);
    throw new MatchingError(
      "The verification service could not use this video",
      unreadable ? "bad_video" : "cannot_process"
    );
  }
  throw new MatchingError(`Verification service error (HTTP ${response.status})`, "transient");
};

// One analysis attempt for a property whose verification video is already
// stored (property.verificationVideoUrl). `deadline` is an absolute timestamp.
const analyzeVideo = async (property, { deadline }) => {
  const payload = {
    propertyId: property._id.toString(),
    videoUrl: property.verificationVideoUrl,
    referencePhotoUrls: property.assest,
  };
  const viaJob = await analyzeViaJob(payload, deadline);
  if (viaJob !== null) return viaJob;
  return analyzeViaSyncCall(payload, deadline);
};

module.exports = { analyzeVideo, MatchingError };
