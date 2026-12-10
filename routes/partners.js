import express from "express";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { db } from "../firebase/firebaseAdmin.js";
import { query } from "../db/pool.js";

const router = express.Router();
const ADMIN_EMAILS = new Set(
  (process.env.PARTNER_ADMIN_EMAILS || "iadejuwon77@gmail.com,onakomayaokiki@gmail.com")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);

const verifyPartner = async (req) => {
  if (req.user.email_verified !== true) return { authorized: false, role: "partner", profile: {}, error: "Verify your email address before accessing the partner portal." };
  const email = String(req.user.email || "").toLowerCase();
  if (req.user.admin === true || ADMIN_EMAILS.has(email)) return { authorized: true, role: "admin", profile: { email } };
  if (!db) throw new Error("Partner access service is unavailable");
  const userSnapshot = await db.collection("users").doc(req.user.uid).get();
  if (userSnapshot.exists && userSnapshot.data()?.admin === true) {
    return { authorized: true, role: "admin", profile: { email } };
  }
  const snapshot = await db.collection("partnerAccounts").doc(req.user.uid).get();
  const profile = snapshot.exists ? snapshot.data() || {} : {};
  return { authorized: profile.status === "active", role: profile.role || "partner", profile };
};

router.get("/access", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    const authorized = access.authorized;
    return res.status(authorized ? 200 : 403).json({
      authorized,
      role: access.role,
      profile: authorized ? access.profile : undefined,
      error: authorized ? undefined : access.error || "Your partner account is awaiting approval.",
    });
  } catch (error) {
    console.error("Unable to verify partner access:", error);
    return res.status(500).json({ authorized: false, error: "Unable to verify partner access" });
  }
});

router.get("/dashboard", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized) return res.status(403).json({ error: "Active partner access required" });

    const [totalResult, locationsResult] = await Promise.all([
      query("SELECT COUNT(*)::int AS total FROM users"),
      query(`
        SELECT COALESCE(NULLIF(TRIM(university), ''), NULLIF(TRIM(location), ''), 'Other') AS label,
          COUNT(*)::int AS total
        FROM users
        GROUP BY 1
        ORDER BY total DESC
        LIMIT 4
      `),
    ]);

    return res.json({
      success: true,
      totalStudents: Number(totalResult.rows[0]?.total || 0),
      locations: locationsResult.rows.map((row) => [row.label, Number(row.total)]),
    });
  } catch (error) {
    console.error("Unable to load partner dashboard aggregates:", error);
    return res.status(500).json({ error: "Unable to load partner dashboard data" });
  }
});

router.post("/applications", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ error: "Partner application service is unavailable" });
    const { name = "", organization, phone = "", location, website = "" } = req.body || {};
    if (![organization, location].every((value) => typeof value === "string" && value.trim())) {
      return res.status(400).json({ error: "Organization and location are required" });
    }

    const application = {
      uid: req.user.uid,
      email: String(req.user.email || "").toLowerCase(),
      name: String(name || req.user.name || req.user.email || "Partner applicant").trim().slice(0, 120),
      organization: organization.trim().slice(0, 160),
      phone: String(phone).trim().slice(0, 40),
      location: location.trim().slice(0, 160),
      website: String(website).trim().slice(0, 240),
      status: "pending",
      submittedAt: new Date().toISOString(),
    };

    await db.collection("partnerApplications").doc(req.user.uid).set(application, { merge: true });
    return res.status(201).json({ success: true, status: "pending" });
  } catch (error) {
    console.error("Unable to save partner application:", error);
    return res.status(500).json({ error: "Unable to submit partner application" });
  }
});

export default router;
