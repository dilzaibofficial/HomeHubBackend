const fs = require("fs");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const Property = require("../models/property");
const VerificationJob = require("../models/VerificationJob");
const { uploadVideoOnCloudinary, deleteFromCloudinary } = require("../Utility/cloudinary");
const {
  getVerificationServiceState,
  checkAndWakeVerificationService,
} = require("../Utility/verificationServiceWarmup");
const {
  enqueueVerificationJob,
  waitForFinalOutcome,
  JOB_DEADLINE_MS,
} = require("../Utility/verificationWorker");

// Cloudinary's free plan refuses videos above 100 MB (and says so only after
// the whole file has been sent), so say it up front instead.
const MAX_VIDEO_BYTES = (Number(process.env.VERIFICATION_MAX_VIDEO_MB) || 100) * 1024 * 1024;

// How the submit request and the background worker (Utility/verificationWorker.js)
// share the work: this request stores the video and records the job, then waits
// a little while for a result - which is what happens when everything is awake,
// exactly like before. If the result isn't there in time (a sleeping service, a
// slow analysis) it answers "received, you'll be notified" and the worker
// finishes the job whenever it can.
//
// The installed mobile app gives up on a request after 150s and Render's edge
// after about 100s, so the request itself is kept comfortably below that,
// upload time included.
const SYNC_WAIT_MS = Number(process.env.VERIFICATION_SYNC_WAIT_MS) || 75000;
const HANDLER_CAP_MS = 95000;
// A request that arrives right after this backend booted may well have sat
// waiting for that boot at Render's edge already, so the app's own clock has
// been running for a good while - answer fast instead of waiting more. (The app
// copes either way: if it times out it asks /status what happened.)
const COLD_BOOT_WINDOW_MS =
  process.env.VERIFICATION_COLD_BOOT_WINDOW_MS !== undefined && process.env.VERIFICATION_COLD_BOOT_WINDOW_MS !== ""
    ? Number(process.env.VERIFICATION_COLD_BOOT_WINDOW_MS)
    : 75000;
const PROCESS_STARTED_AT = Date.now();

const humanDuration = (ms) => {
  const minutes = Math.round(ms / 60000);
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return `${minutes} minutes`;
};

// Shown by the installed app in its "Sent for Review" dialog (it appends its own
// "You can also message us from Help & Support..." sentence), so it has to read
// well on its own.
const ACK_MESSAGE =
  "Your video has been received and is being verified in the background. " +
  `This usually takes a few minutes, but can take up to ${humanDuration(JOB_DEADLINE_MS)} while our servers wake up. ` +
  "We'll send you a notification as soon as the result is ready - you can keep using the app meanwhile.";

// Duplicates only the ownership-check portion of guardEditableProperty
// (controller/property.js), deliberately not that function itself - it
// also blocks on an active/completed agreement, which verification should
// NOT be blocked by (a property can still be verified while a deal is in
// progress). Reusing it unmodified, or adding a flag to it, both risked
// changing behavior for its two existing callers (editProperty/deleteProperty).
const assertOwnsProperty = async (propertyId, requesterId) => {
  const property = await Property.findById(propertyId);
  if (!property) {
    const err = new Error("Property not found");
    err.status = 404;
    throw err;
  }
  if (property.propertyowner.toString() !== requesterId) {
    const err = new Error("You can only verify your own property");
    err.status = 403;
    throw err;
  }
  return property;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Removes a multer temp upload that nobody is going to use. Never throws.
const discardUpload = (file) => {
  try {
    if (file && file.path && fs.existsSync(file.path)) fs.unlinkSync(file.path);
  } catch (error) {
    console.error("Error cleaning up uploaded video:", error);
  }
};

const uploadVideoWithRetry = async (localPath) => {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const uploaded = await uploadVideoOnCloudinary(localPath, { keepLocalFile: true });
    if (uploaded) return uploaded;
    if (attempt < 2) await sleep(2000);
  }
  return null;
};

// Puts a property back exactly as it was before this submission claimed it - but
// only if the claim is still in place (a newer attempt or an admin decision is
// never touched).
const restoreProperty = (propertyId, attemptId, previous) =>
  Property.updateOne(
    { _id: propertyId, verificationAttemptId: attemptId },
    {
      $set: {
        verificationStatus: previous.verificationStatus,
        verificationScore: previous.verificationScore,
        verificationDecidedAt: previous.verificationDecidedAt,
        verificationDecisionSource: previous.verificationDecisionSource,
        verificationSubmittedAt: previous.verificationSubmittedAt,
        verificationVideoUrl: previous.verificationVideoUrl,
        verificationVideoPublicId: previous.verificationVideoPublicId,
        verificationAttemptId: previous.verificationAttemptId,
      },
    }
  );

// How long this request may wait for the job to finish on its own.
const chooseWaitMs = (handlerStartedAt) => {
  let waitMs = Math.min(SYNC_WAIT_MS, HANDLER_CAP_MS - (Date.now() - handlerStartedAt));
  // A verification service that isn't known to be awake needs a cold boot first
  // (20-90s+) - waiting here would only delay the "received" answer.
  if (getVerificationServiceState() !== "ready") waitMs = 0;
  if (Date.now() - PROCESS_STARTED_AT < COLD_BOOT_WINDOW_MS) waitMs = 0;
  return Math.max(0, waitMs);
};

// GET /api/verification/warmup - public and deliberately trivial (no auth, no
// database). Opening it wakes this backend (the request itself is what does
// that) and the verification service behind it, and reports whether that
// service is already up. Handy before a demo, or for an uptime monitor.
const warmup = (req, res) => {
  res.set("Cache-Control", "no-store");
  res.status(200).json({
    ok: true,
    verificationService: checkAndWakeVerificationService(), // "ready" | "waking" | "disabled"
  });
};

// GET /api/verification/status?propertyId=... - where a property's verification
// stands right now. The app uses it to find out what really happened when a
// submission's response got lost on the way (flaky connection, Render's edge
// cutting a slow request off) instead of reporting a failure for a video the
// server did receive. Same auth and ownership rules as submit.
const getVerificationStatus = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return res.status(401).json({ message: "Authorization header missing" });
  }
  try {
    const verify = jwt.verify(authHeader.split(" ")[1], process.env.ACCESS_TOKEN_SECRET);
    const propertyId = req.query.propertyId;
    if (!propertyId || !mongoose.isValidObjectId(propertyId)) {
      return res.status(400).json({ message: "A valid propertyId is required" });
    }
    const property = await assertOwnsProperty(propertyId, verify.response._id);
    const processing = Boolean(
      await VerificationJob.exists({ propertyId: property._id, state: { $in: ["pending", "running"] } })
    );
    return res.status(200).json({
      verificationStatus: property.verificationStatus,
      processing,
      score: property.verificationScore,
      submittedAt: property.verificationSubmittedAt,
      decidedAt: property.verificationDecidedAt,
    });
  } catch (error) {
    if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Invalid or expired login. Please sign in again." });
    }
    console.error("Error reading verification status:", error);
    return res.status(error.status || 500).json({ message: error.message || "Server error" });
  }
};

const submitVerification = async (req, res) => {
  if (process.env.VERIFICATION_ENABLED === "false") {
    discardUpload(req.file);
    return res
      .status(503)
      .json({ message: "Property verification is temporarily unavailable. Please try again later." });
  }

  const authHeader = req.headers.authorization;
  if (!authHeader) {
    discardUpload(req.file);
    return res.status(401).json({ message: "Authorization header missing" });
  }

  const handlerStartedAt = Date.now();
  let uploadedVideo = null;
  // Set while the property is marked "being verified" by this request but the job
  // that will actually do the work isn't recorded yet - if anything goes wrong in
  // that window the property must not be left stuck "under review".
  let claim = null; // { propertyId, attemptId, previous }
  let jobRecorded = false;

  try {
    const verify = jwt.verify(authHeader.split(" ")[1], process.env.ACCESS_TOKEN_SECRET);
    const property = await assertOwnsProperty(req.body.propertyId, verify.response._id);

    if (!req.file) {
      return res.status(400).json({ message: "A video file is required" });
    }
    if (!property.assest || property.assest.length === 0) {
      return res.status(400).json({ message: "This property has no reference photos to verify against" });
    }
    if (property.verificationStatus === "pending_review") {
      const processing = await VerificationJob.exists({
        propertyId: property._id,
        state: { $in: ["pending", "running"] },
      });
      return res.status(409).json({
        message: processing
          ? "Your video for this property is already being verified. We'll notify you as soon as the result is ready."
          : "A previous video is already awaiting admin review for this property",
      });
    }
    if (req.file.size > MAX_VIDEO_BYTES) {
      const sizeMb = Math.round(req.file.size / (1024 * 1024));
      const limitMb = Math.round(MAX_VIDEO_BYTES / (1024 * 1024));
      return res.status(413).json({
        message: `Your video is ${sizeMb} MB, which is more than the ${limitMb} MB limit. Please record a shorter video (about 20-40 seconds).`,
      });
    }

    // 1. Store the video where the verification service can fetch it.
    uploadedVideo = await uploadVideoWithRetry(req.file.path);
    if (!uploadedVideo) {
      return res.status(502).json({ message: "Could not upload the video. Please try again." });
    }

    // 2. Mark the property as being verified ("under review" in the app) in one
    //    atomic step, so two quick submissions can't both get through.
    const attemptId = new mongoose.Types.ObjectId();
    const previous = await Property.findOneAndUpdate(
      { _id: property._id, verificationStatus: { $ne: "pending_review" } },
      {
        $set: {
          verificationStatus: "pending_review",
          verificationScore: null,
          verificationDecidedAt: null,
          verificationDecisionSource: null,
          verificationSubmittedAt: new Date(),
          verificationVideoUrl: uploadedVideo.secureUrl,
          verificationVideoPublicId: uploadedVideo.publicId,
          verificationAttemptId: attemptId,
        },
      },
      { new: false }
    );
    if (!previous) {
      return res.status(409).json({
        message: "Your video for this property is already being verified. We'll notify you as soon as the result is ready.",
      });
    }
    claim = { propertyId: property._id, attemptId, previous };

    // A video left behind by an earlier attempt that never finished.
    if (previous.verificationVideoPublicId && previous.verificationVideoPublicId !== uploadedVideo.publicId) {
      await deleteFromCloudinary(previous.verificationVideoPublicId, "video");
    }

    // 3. Record the job - from here on it no longer depends on this request or
    //    even on this process staying alive.
    await VerificationJob.create({
      propertyId: property._id,
      ownerId: verify.response._id,
      attemptId,
      videoPublicId: uploadedVideo.publicId,
      deadlineAt: new Date(Date.now() + JOB_DEADLINE_MS),
    });
    jobRecorded = true;

    // 4. Start the worker and give it a chance to finish while we wait. Register
    //    the waiter first so a very fast result can't slip past.
    const waitMs = chooseWaitMs(handlerStartedAt);
    const outcomePromise = waitMs > 0 ? waitForFinalOutcome(attemptId, waitMs) : Promise.resolve(null);
    enqueueVerificationJob();
    const outcome = await outcomePromise;

    if (outcome) {
      // Same answer the app has always got when verification finishes in time.
      return res.status(200).json({ status: outcome.status, score: outcome.score, message: outcome.message });
    }
    // Not finished yet - the installed app shows any status other than
    // verified/rejected as "Sent for Review" together with this message.
    return res.status(200).json({ status: "processing", score: null, message: ACK_MESSAGE });
  } catch (error) {
    console.error("Error submitting verification:", error);
    return res.status(error.status || 500).json({
      message: claim && !jobRecorded ? "Could not start the verification. Please try again." : error.message || "Server error",
    });
  } finally {
    try {
      if (!jobRecorded) {
        // Nothing will ever process this video, and the property must not stay
        // marked as being verified - undo whatever this request did.
        if (claim) await restoreProperty(claim.propertyId, claim.attemptId, claim.previous);
        if (uploadedVideo) await deleteFromCloudinary(uploadedVideo.publicId, "video");
      }
    } catch (cleanupError) {
      console.error("Error undoing a failed verification submission:", cleanupError);
    }
    // The upload helper keeps the temp file for its retry; this is the one place
    // that removes it, whichever way the request ends.
    discardUpload(req.file);
  }
};

module.exports = { submitVerification, getVerificationStatus, warmup };
