import crypto from "crypto";
import express from "express";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { verificationRateLimit } from "../middleware/rateLimit.js";
import { admin, db } from "../firebase/firebaseAdmin.js";
import { getPool, query } from "../db/pool.js";

const router = express.Router();
const ADMIN_EMAILS = new Set(
  (process.env.PARTNER_ADMIN_EMAILS || "iadejuwon77@gmail.com,onakomayaokiki@gmail.com")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);

const validCategories = new Set(["campus_ambassador", "media_partner", "organization_partner", "business_partner", "technology_partner"]);
const applicationStatuses = new Set(["submitted", "under_review", "additional_information_required", "approved", "rejected"]);
const normalizeCode = (value) => String(value || "").trim().toUpperCase();
const isValidCode = (value) => /^[A-Z0-9_-]{4,32}$/.test(value);
const generateCode = (prefix = "UH") => `${prefix}${crypto.randomBytes(5).toString("hex").toUpperCase()}`;

const isAdmin = async (req) => {
  const email = String(req.user.email || "").toLowerCase();
  if (req.user.admin === true || ADMIN_EMAILS.has(email)) return true;
  if (!db) return false;
  const snapshot = await db.collection("users").doc(req.user.uid).get();
  return snapshot.exists && snapshot.data()?.admin === true;
};

const verifyPartner = async (req) => {
  if (req.user.email_verified !== true) return { authorized: false, role: "partner", profile: {}, error: "Verify your email address before accessing the partner portal." };
  const email = String(req.user.email || "").toLowerCase();
  if (await isAdmin(req)) return { authorized: true, role: "admin", profile: { email } };
  const result = await query("SELECT id, firebase_uid, partner_code, display_name, organization_name, category, status FROM partners WHERE firebase_uid = $1", [req.user.uid]);
  const profile = result.rows[0] || {};
  return { authorized: profile.status === "active", role: "partner", profile, error: profile.status === "suspended" ? "This partnership is suspended. Contact UniHelp support." : "Your partner account is awaiting approval." };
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
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query(`
      SELECT COUNT(DISTINCT clicks.id)::int AS clicks,
        COUNT(DISTINCT clicks.visitor_hash)::int AS unique_visitors,
        COUNT(DISTINCT attribution.firebase_uid)::int AS registrations,
        COUNT(DISTINCT attribution.firebase_uid) FILTER (WHERE attribution.last_qualifying_activity_at >= NOW() - INTERVAL '30 days')::int AS active_referred_users,
        COUNT(DISTINCT attribution.firebase_uid) FILTER (WHERE attribution.signup_at >= date_trunc('month', NOW()))::int AS registrations_this_month
      FROM partners partner
      LEFT JOIN partner_referral_codes codes ON codes.partner_id = partner.id
      LEFT JOIN partner_referral_clicks clicks ON clicks.referral_code = codes.code
      LEFT JOIN referral_attributions attribution ON attribution.partner_id = partner.id
      WHERE partner.id = $1
    `, [access.profile.id]);
    const stats = result.rows[0] || {};
    const denominator = Number(stats.unique_visitors || 0);
    return res.json({ success: true, data: {
      clicks: Number(stats.clicks || 0),
      uniqueVisitors: denominator,
      registrations: Number(stats.registrations || 0),
      activeReferredUsers: Number(stats.active_referred_users || 0),
      registrationsThisMonth: Number(stats.registrations_this_month || 0),
      conversionRate: denominator ? Number(((Number(stats.registrations || 0) / denominator) * 100).toFixed(2)) : 0,
      activeDefinition: "A referred account is active after a successful streak check-in in the last 30 days.",
    } });
  } catch (error) {
    console.error("Unable to load partner dashboard aggregates:", error);
    return res.status(500).json({ error: "Unable to load partner dashboard data" });
  }
});

router.post("/applications", authenticateFirebaseUser, async (req, res) => {
  try {
    const body = req.body || {};
    const category = String(body.category || "").trim();
    const fullName = String(body.fullName || body.name || req.user.name || "").trim();
    const phone = String(body.phone || "").trim();
    const proposal = String(body.proposal || "").trim();
    const estimatedAudience = body.estimatedAudience === "" || body.estimatedAudience == null ? null : Number(body.estimatedAudience);
    if (!fullName || !phone || !proposal || !validCategories.has(category)) {
      return res.status(400).json({ error: "Full name, phone, partnership category and proposal are required." });
    }
    if (!Number.isInteger(estimatedAudience) && estimatedAudience !== null) return res.status(400).json({ error: "Estimated audience must be a whole number." });
    if (estimatedAudience !== null && (estimatedAudience < 0 || estimatedAudience > 100_000_000)) return res.status(400).json({ error: "Estimated audience is out of range." });
    const socialLinks = body.socialLinks && typeof body.socialLinks === "object" && !Array.isArray(body.socialLinks) ? body.socialLinks : {};
    const documents = Array.isArray(body.supportingDocuments) ? body.supportingDocuments.slice(0, 10) : [];
    const result = await query(`
      INSERT INTO partnership_applications
        (firebase_uid, email, full_name, phone, organization_name, institution, position, category, website, social_links, estimated_audience, prior_experience, proposal, supporting_documents, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14::jsonb,'submitted')
      ON CONFLICT (firebase_uid) DO UPDATE SET
        email = EXCLUDED.email, full_name = EXCLUDED.full_name, phone = EXCLUDED.phone,
        organization_name = EXCLUDED.organization_name, institution = EXCLUDED.institution,
        position = EXCLUDED.position, category = EXCLUDED.category, website = EXCLUDED.website,
        social_links = EXCLUDED.social_links, estimated_audience = EXCLUDED.estimated_audience,
        prior_experience = EXCLUDED.prior_experience, proposal = EXCLUDED.proposal,
        supporting_documents = EXCLUDED.supporting_documents, status = 'submitted',
        review_notes = NULL, reviewed_by = NULL, reviewed_at = NULL, updated_at = NOW()
      WHERE partnership_applications.status IN ('draft','rejected')
      RETURNING id, status, created_at
    `, [req.user.uid, String(req.user.email || "").toLowerCase(), fullName.slice(0, 120), phone.slice(0, 40), String(body.organizationName || "").trim().slice(0, 160) || null, String(body.institution || "").trim().slice(0, 160) || null, String(body.position || "").trim().slice(0, 120) || null, category, String(body.website || "").trim().slice(0, 240) || null, JSON.stringify(socialLinks), estimatedAudience, String(body.priorExperience || "").trim().slice(0, 4000) || null, proposal.slice(0, 8000), JSON.stringify(documents)]);
    if (!result.rows[0]) return res.status(409).json({ error: "An application is already being reviewed or has already been approved." });
    return res.status(201).json({ success: true, application: result.rows[0] });
  } catch (error) {
    console.error("Unable to save partner application:", error);
    return res.status(500).json({ error: "Unable to submit partner application" });
  }
});

router.get("/applications/mine", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query("SELECT id, status, category, organization_name, review_notes, created_at, updated_at FROM partnership_applications WHERE firebase_uid = $1", [req.user.uid]);
    return res.json({ success: true, application: result.rows[0] || null });
  } catch (error) {
    console.error("Unable to load applicant status:", error);
    return res.status(500).json({ error: "Unable to load application status" });
  }
});

router.get("/admin/applications", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const status = String(req.query.status || "").trim();
    const values = status && applicationStatuses.has(status) ? [status] : [];
    const result = await query(`SELECT id, firebase_uid, email, full_name, phone, organization_name, institution, position, category, website, social_links, estimated_audience, prior_experience, proposal, supporting_documents, status, review_notes, created_at FROM partnership_applications ${values.length ? "WHERE status = $1" : ""} ORDER BY created_at DESC LIMIT 200`, values);
    return res.json({ success: true, applications: result.rows });
  } catch (error) {
    console.error("Unable to list partner applications:", error);
    return res.status(500).json({ error: "Unable to load applications" });
  }
});

router.patch("/admin/applications/:applicationId", authenticateFirebaseUser, async (req, res) => {
  const { applicationId } = req.params;
  const { status, reviewNotes = "" } = req.body || {};
  if (!applicationStatuses.has(status)) return res.status(400).json({ error: "Invalid application status" });
  if (status === "draft") return res.status(400).json({ error: "Draft is an applicant-only status" });
  if (typeof reviewNotes !== "string" || reviewNotes.length > 4000) return res.status(400).json({ error: "Review notes are invalid" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const applicationResult = await client.query("SELECT * FROM partnership_applications WHERE id = $1 FOR UPDATE", [applicationId]);
      const application = applicationResult.rows[0];
      if (!application) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Application not found" });
      }

      let partner = null;
      if (status === "approved") {
        const existing = await client.query("SELECT * FROM partners WHERE firebase_uid = $1 FOR UPDATE", [application.firebase_uid]);
        partner = existing.rows[0] || null;
        if (!partner) {
          const partnerId = crypto.randomUUID();
          const partnerCode = generateCode("UHP");
          partner = (await client.query(`
            INSERT INTO partners (id, firebase_uid, application_id, partner_code, display_name, organization_name, category, approved_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *
          `, [partnerId, application.firebase_uid, application.id, partnerCode, application.full_name, application.organization_name, application.category, req.user.uid])).rows[0];
          await client.query("INSERT INTO partner_referral_codes (code, partner_id) VALUES ($1,$2)", [partnerCode, partnerId]);
        } else if (partner.status !== "active") {
          partner = (await client.query("UPDATE partners SET status = 'active', approved_by = $2, approved_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *", [partner.id, req.user.uid])).rows[0];
          await client.query("UPDATE partner_referral_codes SET is_active = TRUE WHERE partner_id = $1", [partner.id]);
        }
      }

      const updated = await client.query(`UPDATE partnership_applications SET status = $2, review_notes = NULLIF($3,''), reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING id, status, review_notes, reviewed_at`, [applicationId, status, reviewNotes.trim(), req.user.uid]);
      await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,$2,'application',$3,$4::jsonb)", [req.user.uid, `application_${status}`, applicationId, JSON.stringify({ applicantUid: application.firebase_uid })]);
      if (status === "approved") {
        await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,'partner_approved','partner',$2,$3::jsonb) ON CONFLICT DO NOTHING", [req.user.uid, partner.id, JSON.stringify({ applicationId })]);
        await client.query(`INSERT INTO partner_notifications (event_key, firebase_uid, title, body) VALUES ($1,$2,$3,$4) ON CONFLICT (event_key) DO NOTHING`, [`application-approved:${applicationId}`, application.firebase_uid, "Partnership approved", "Your UniHelp partnership is approved. Your referral link is ready in the portal."]);
      }
      await client.query("COMMIT");
      return res.json({ success: true, application: updated.rows[0], partner: partner ? { id: partner.id, partnerCode: partner.partner_code, status: partner.status } : null });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Unable to review partner application:", error);
    return res.status(500).json({ error: "Unable to review application" });
  }
});

router.post("/referrals/click", verificationRateLimit(60_000, 30), async (req, res) => {
  const referralCode = normalizeCode(req.body?.referralCode);
  const visitorId = String(req.body?.visitorId || "").trim();
  if (!isValidCode(referralCode)) return res.status(400).json({ valid: false, error: "Invalid referral code" });
  if (visitorId.length < 8 || visitorId.length > 160) return res.status(400).json({ valid: false, error: "Invalid visitor identifier" });
  try {
    const result = await query(`
      SELECT codes.code FROM partner_referral_codes codes
      JOIN partners ON partners.id = codes.partner_id
      WHERE codes.code = $1 AND codes.is_active = TRUE AND partners.status = 'active'
    `, [referralCode]);
    if (!result.rows.length) return res.status(404).json({ valid: false, error: "Referral code is inactive or unknown" });
    const visitorHash = crypto.createHash("sha256").update(visitorId).digest("hex");
    const source = ["web", "android_app_link", "ios_app_link", "qr", "campaign"].includes(req.body?.source) ? req.body.source : "web";
    await query("INSERT INTO partner_referral_clicks (referral_code, visitor_hash, source) VALUES ($1,$2,$3)", [referralCode, visitorHash, source]);
    return res.json({ valid: true });
  } catch (error) {
    console.error("Unable to record partner referral click:", error);
    return res.status(500).json({ valid: false, error: "Unable to record referral click" });
  }
});

router.post("/referrals/attribute", authenticateFirebaseUser, verificationRateLimit(60_000, 10), async (req, res) => {
  const referralCode = normalizeCode(req.body?.referralCode);
  if (!isValidCode(referralCode)) return res.status(400).json({ attributed: false, error: "Invalid referral code" });
  try {
    const [authUser, profileResult, codeResult] = await Promise.all([
      admin.auth().getUser(req.user.uid),
      query("SELECT created_at FROM users WHERE id = $1", [req.user.uid]),
      query("SELECT codes.code, codes.partner_id, codes.campaign_id FROM partner_referral_codes codes JOIN partners ON partners.id = codes.partner_id WHERE codes.code = $1 AND codes.is_active = TRUE AND partners.status = 'active'", [referralCode]),
    ]);
    if (!codeResult.rows[0]) return res.status(404).json({ attributed: false, error: "Referral code is inactive or unknown" });
    const authCreatedAt = Date.parse(authUser.metadata?.creationTime || "");
    const profileCreatedAt = new Date(profileResult.rows[0]?.created_at || 0).getTime();
    const recentAccount = Number.isFinite(authCreatedAt) && Date.now() - authCreatedAt <= 24 * 60 * 60 * 1000;
    const profileMatchesAccountCreation = profileCreatedAt > 0 && Math.abs(profileCreatedAt - authCreatedAt) <= 10 * 60 * 1000;
    if (!recentAccount || !profileMatchesAccountCreation) {
      return res.status(409).json({ attributed: false, error: "Referral links can only be attached to a newly created UniHelp account." });
    }
    const code = codeResult.rows[0];
    const inserted = await query(`
      INSERT INTO referral_attributions (firebase_uid, partner_id, referral_code, campaign_id)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT (firebase_uid) DO NOTHING
      RETURNING firebase_uid
    `, [req.user.uid, code.partner_id, code.code, code.campaign_id]);
    return res.json({ success: true, attributed: inserted.rowCount === 1, reason: inserted.rowCount === 1 ? "created" : "already_attributed" });
  } catch (error) {
    console.error("Unable to attribute UniHelp registration:", error);
    return res.status(500).json({ attributed: false, error: "Unable to save referral attribution" });
  }
});

router.get("/referral", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query(`SELECT codes.code, codes.campaign_id FROM partner_referral_codes codes WHERE codes.partner_id = $1 AND codes.is_active = TRUE ORDER BY codes.created_at ASC LIMIT 1`, [access.profile.id]);
    const referral = result.rows[0];
    if (!referral) return res.status(404).json({ error: "No active referral code is configured" });
    const baseUrl = (process.env.PARTNER_REFERRAL_BASE_URL || "https://myunihelp.com.ng/").replace(/\/?$/, "/");
    return res.json({ success: true, partnerId: access.profile.partner_code, referralCode: referral.code, referralUrl: `${baseUrl}?ref=${encodeURIComponent(referral.code)}` });
  } catch (error) {
    console.error("Unable to load referral details:", error);
    return res.status(500).json({ error: "Unable to load referral details" });
  }
});

router.get("/analytics", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || "")) ? req.query.to : new Date().toISOString().slice(0, 10);
    const result = await query(`
      WITH daily_clicks AS (
        SELECT DATE(clicks.created_at) AS day, COUNT(*)::int AS clicks, COUNT(DISTINCT clicks.visitor_hash)::int AS unique_visitors
        FROM partner_referral_clicks clicks JOIN partner_referral_codes codes ON codes.code = clicks.referral_code
        WHERE codes.partner_id = $1 AND clicks.created_at >= $2::date AND clicks.created_at < ($3::date + INTERVAL '1 day')
        GROUP BY DATE(clicks.created_at)
      ), daily_signups AS (
        SELECT DATE(signup_at) AS day, COUNT(*)::int AS registrations,
          COUNT(*) FILTER (WHERE last_qualifying_activity_at >= NOW() - INTERVAL '30 days')::int AS active_users
        FROM referral_attributions WHERE partner_id = $1 AND signup_at >= $2::date AND signup_at < ($3::date + INTERVAL '1 day')
        GROUP BY DATE(signup_at)
      ), days AS (
        SELECT generate_series($2::date, $3::date, INTERVAL '1 day')::date AS day
      )
      SELECT days.day, COALESCE(daily_clicks.clicks,0)::int AS clicks,
        COALESCE(daily_clicks.unique_visitors,0)::int AS unique_visitors,
        COALESCE(daily_signups.registrations,0)::int AS registrations,
        COALESCE(daily_signups.active_users,0)::int AS active_users
      FROM days LEFT JOIN daily_clicks USING(day) LEFT JOIN daily_signups USING(day) ORDER BY days.day
    `, [access.profile.id, from, to]);
    return res.json({ success: true, from, to, series: result.rows });
  } catch (error) {
    console.error("Unable to load partner analytics:", error);
    return res.status(500).json({ error: "Unable to load analytics" });
  }
});

router.get("/achievements", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query("SELECT COUNT(*)::int AS registrations FROM referral_attributions WHERE partner_id = $1", [access.profile.id]);
    const registrations = Number(result.rows[0]?.registrations || 0);
    const milestones = [10, 50, 100, 500].map((threshold) => ({ threshold, achieved: registrations >= threshold, progress: Math.min(registrations, threshold) }));
    return res.json({ success: true, registrations, milestones });
  } catch (error) {
    console.error("Unable to load partner achievements:", error);
    return res.status(500).json({ error: "Unable to load achievements" });
  }
});

router.get("/notifications", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query("SELECT id, title, body, read_at, created_at FROM partner_notifications WHERE firebase_uid = $1 ORDER BY created_at DESC LIMIT 50", [req.user.uid]);
    return res.json({ success: true, notifications: result.rows });
  } catch (error) {
    console.error("Unable to load partner notifications:", error);
    return res.status(500).json({ error: "Unable to load notifications" });
  }
});

router.post("/notifications/:notificationId/read", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query("UPDATE partner_notifications SET read_at = NOW() WHERE id = $1 AND firebase_uid = $2 RETURNING id", [req.params.notificationId, req.user.uid]);
    if (!result.rowCount) return res.status(404).json({ error: "Notification not found" });
    return res.json({ success: true });
  } catch (error) {
    console.error("Unable to mark partner notification read:", error);
    return res.status(500).json({ error: "Unable to update notification" });
  }
});

export default router;
