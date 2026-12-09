import express from "express";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { getTrustedEntitlementProfile } from "../services/entitlementService.js";

const router = express.Router();

// The client may show a lock optimistically, but premium entitlement is always
// resolved from the server-side users document for protected academic actions.
router.get("/entitlement", authenticateFirebaseUser, async (req, res) => {
  try {
    const profile = await getTrustedEntitlementProfile(req.user.uid);
    res.json({ success: true, premium: Boolean(profile.premium) });
  } catch (error) {
    console.error("Academic tracker entitlement check failed:", error);
    res.status(500).json({ success: false, error: "Could not verify Premium access" });
  }
});

export default router;
