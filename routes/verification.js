const express = require("express");
const router = express.Router();
const { videoUpload } = require("../middleware/videoUpload.middleware");
const { submitVerification, getVerificationStatus, warmup } = require("../controller/verification");

// Multer reports a problem with the upload (file too large, not a video) by
// passing an Error on, which Express answers with an HTML error page the mobile
// app can't read - so it only ever showed a vague "check your connection".
// Answer with JSON and a message instead.
const receiveVideo = (req, res, next) => {
  videoUpload.single("video")(req, res, (error) => {
    if (!error) return next();
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        message: "Your video is too large to upload. Please record a shorter video (about 20-40 seconds).",
      });
    }
    return res.status(400).json({ message: error.message || "Could not read the uploaded video." });
  });
};

router.get("/warmup", warmup);
router.get("/status", getVerificationStatus);
router.route("/submit").post(receiveVideo, submitVerification);

module.exports = router;
