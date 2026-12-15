import express from "express";
import { admin } from "../firebase/firebaseAdmin.js";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { sendBrandedVerificationEmail } from "../services/verificationEmailService.js";

const router = express.Router();
const attempts = new Map();
const allowed = (uid) => { const now = Date.now(); const prior = attempts.get(uid) || 0; if (now - prior < 60_000) return false; attempts.set(uid, now); return true; };
router.post("/send", authenticateFirebaseUser, async (req, res) => {
  try {
    const user = await admin.auth().getUser(req.user.uid);
    if (user.emailVerified) return res.status(200).json({ success: true, verified: true });
    if (!allowed(user.uid)) return res.status(429).json({ success: false, error: "Please wait before requesting another email." });
    await sendBrandedVerificationEmail(user);
    return res.status(202).json({ success: true });
  } catch (error) { console.error("[verification] delivery failed", error?.code || error?.message); return res.status(500).json({ success: false, error: "Unable to send verification email." }); }
});
router.get("/status", authenticateFirebaseUser, async (req, res) => { const user = await admin.auth().getUser(req.user.uid); res.json({ success: true, emailVerified: user.emailVerified }); });
export default router;
