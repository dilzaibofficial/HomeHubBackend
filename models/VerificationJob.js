const mongoose = require("mongoose");

// One row per verification attempt. The mobile app only waits a short while for
// an answer when a video is submitted; whatever is left to do (waking the
// verification service, analysing the video, deciding, notifying the owner)
// continues in the background and is recorded here so it survives this backend
// being restarted or put to sleep by Render's free tier - see
// Utility/verificationWorker.js.
const verificationJobSchema = new mongoose.Schema(
  {
    propertyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // Same value as Property.verificationAttemptId for this submission - how a
    // job recognises that the property still belongs to it.
    attemptId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      unique: true,
    },
    // The Cloudinary copy of the submitted video, so it can be cleaned up even
    // if the property itself no longer points at it.
    videoPublicId: {
      type: String,
      default: null,
    },
    // pending: waiting for its (next) run   running: being processed right now
    // done: reached a final outcome         failed: gave up / abandoned
    state: {
      type: String,
      enum: ["pending", "running", "done", "failed"],
      default: "pending",
    },
    // verified | rejected | pending_review (borderline score) | unreadable
    // (video could not be read -> asked to retake) | needs_manual (gave up
    // automatic verification -> admin review) | abandoned (property changed or
    // was decided by an admin meanwhile)
    outcome: {
      type: String,
      default: null,
    },
    stage: {
      type: String,
      default: "queued", // queued | waking | analyzing | finishing
    },
    tries: {
      type: Number,
      default: 0,
    },
    lastError: {
      type: String,
      default: null,
    },
    nextRunAt: {
      type: Date,
      default: Date.now,
    },
    // Heartbeat while running, so a job orphaned by a crash can be recognised.
    lockedAt: {
      type: Date,
      default: null,
    },
    // After this, stop retrying and hand the case to the admin review queue.
    deadlineAt: {
      type: Date,
      required: true,
    },
    // Finished rows are kept for two weeks (useful for diagnosing) and then
    // removed by MongoDB itself.
    finishedAt: {
      type: Date,
      default: null,
      expires: 14 * 24 * 60 * 60,
    },
  },
  { timestamps: true }
);

verificationJobSchema.index({ state: 1, nextRunAt: 1 });

module.exports = mongoose.model("VerificationJob", verificationJobSchema);
