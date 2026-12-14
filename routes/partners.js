import crypto from "crypto";
import express from "express";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { verificationRateLimit } from "../middleware/rateLimit.js";
import { admin, db } from "../firebase/firebaseAdmin.js";
import { getPool, query } from "../db/pool.js";
import { sendAppNotification } from "../utils/notifications.js";
import { reconcilePartnerCommissions, PARTNER_COMMISSION_RATE } from "../services/partnerCommissionService.js";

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
const referralCodeIsAvailable = async (code, client = null, excludeApplicationId = null) => {
  const runQuery = client ? client.query.bind(client) : query;
  const result = await runQuery(`
    SELECT NOT EXISTS (
      SELECT 1 FROM partner_referral_codes WHERE UPPER(code) = $1
      UNION ALL
      SELECT 1 FROM partners WHERE UPPER(partner_code) = $1
      UNION ALL
      SELECT 1 FROM partnership_applications
      WHERE UPPER(requested_referral_code) = $1
        AND status IN ('submitted', 'under_review', 'additional_information_required', 'approved')
        AND ($2::uuid IS NULL OR id <> $2::uuid)
    ) AS available
  `, [code, excludeApplicationId]);
  return result.rows[0]?.available === true;
};
const REFERRAL_PREMIUM_REWARD_DAYS = 15;
const toDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const normalizeAssetUrl = (value) => {
  if (!value) return null;
  try {
    const url = new URL(String(value).trim());
    return url.protocol === "https:" ? url.toString().slice(0, 2048) : null;
  } catch {
    return null;
  }
};

// The picture set in the UniHelp app or website for this account.
const readAccountPhoto = async (uid) => {
  if (!db || !uid) return null;
  try {
    const snapshot = await db.collection("users").doc(uid).get();
    if (!snapshot.exists) return null;
    const data = snapshot.data() || {};
    return normalizeAssetUrl(data.photoURL || data.photo || data.avatar || data.profileImage);
  } catch (error) {
    console.warn("Unable to read the account picture:", error.message);
    return null;
  }
};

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
  const result = await query(`
    SELECT partners.id, partners.firebase_uid, partners.partner_code, partners.display_name,
      partners.organization_name, partners.category, partners.logo_url, partners.banner_url, partners.status,
      applications.full_name, applications.email, applications.phone, applications.institution,
      applications.position, applications.website
    FROM partners
    LEFT JOIN partnership_applications applications ON applications.id = partners.application_id
    WHERE partners.firebase_uid = $1
  `, [req.user.uid]);
  if (result.rows[0]) {
    const profile = result.rows[0];
    return { authorized: profile.status === "active", role: "partner", profile, error: profile.status === "suspended" ? "This partnership is suspended. Contact UniHelp support." : "Your partner account is not active." };
  }
  const application = await query("SELECT id, status, category, organization_name, full_name, email, phone, institution, position, website, logo_url, banner_url, created_at FROM partnership_applications WHERE firebase_uid = $1", [req.user.uid]);
  if (application.rows[0] && application.rows[0].status !== "rejected") return { authorized: true, role: "applicant", profile: application.rows[0] };
  return { authorized: false, role: application.rows[0]?.status === "rejected" ? "rejected_applicant" : "mobile_user", profile: {}, error: application.rows[0]?.status === "rejected" ? "This application was not approved. Contact UniHelp for assistance." : "This UniHelp account is not a partner yet. You can apply using this account." };
};

router.get("/access", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    const authorized = access.authorized;
    const photoUrl = await readAccountPhoto(req.user.uid);
    const suspended = !authorized && access.role === "partner" && access.profile?.status === "suspended";
    return res.status(authorized ? 200 : 403).json({
      authorized,
      role: suspended ? "suspended_partner" : access.role,
      profile: authorized
        ? { ...(access.profile || {}), photo_url: photoUrl }
        : suspended
          ? { status: "suspended", organization_name: access.profile.organization_name || null }
          : undefined,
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

router.post("/applications/check-referral-code", verificationRateLimit(60_000, 20), async (req, res) => {
  const referralCode = normalizeCode(req.body?.referralCode);
  if (!isValidCode(referralCode)) {
    return res.status(400).json({ available: false, error: "Referral code must be 4-32 letters, numbers, underscores or hyphens." });
  }
  try {
    const available = await referralCodeIsAvailable(referralCode);
    return res.json({ success: true, available });
  } catch (error) {
    console.error("Unable to check requested referral code:", error);
    return res.status(500).json({ available: false, error: "Unable to verify referral code availability." });
  }
});

router.post("/applications", authenticateFirebaseUser, async (req, res) => {
  try {
    const body = req.body || {};
    const category = String(body.category || "").trim();
    const fullName = String(body.fullName || body.name || req.user.name || "").trim();
    const phone = String(body.phone || "").trim();
    const proposal = String(body.proposal || "").trim();
    const requestedReferralCode = normalizeCode(body.requestedReferralCode);
    const estimatedAudience = body.estimatedAudience === "" || body.estimatedAudience == null ? null : Number(body.estimatedAudience);
    if (!fullName || !phone || !proposal || !validCategories.has(category)) {
      return res.status(400).json({ error: "Full name, phone, partnership category and proposal are required." });
    }
    if (requestedReferralCode && !isValidCode(requestedReferralCode)) {
      return res.status(400).json({ error: "Referral code must be 4-32 letters, numbers, underscores or hyphens." });
    }
    if (!Number.isInteger(estimatedAudience) && estimatedAudience !== null) return res.status(400).json({ error: "Estimated audience must be a whole number." });
    if (estimatedAudience !== null && (estimatedAudience < 0 || estimatedAudience > 100_000_000)) return res.status(400).json({ error: "Estimated audience is out of range." });
    if (requestedReferralCode && !(await referralCodeIsAvailable(requestedReferralCode))) {
      return res.status(409).json({ error: "That referral code is already in use or reserved. Choose another one." });
    }
    const socialLinks = body.socialLinks && typeof body.socialLinks === "object" && !Array.isArray(body.socialLinks) ? body.socialLinks : {};
    const documents = Array.isArray(body.supportingDocuments) ? body.supportingDocuments.slice(0, 10) : [];
    const logoUrl = normalizeAssetUrl(body.logoUrl);
    const bannerUrl = normalizeAssetUrl(body.bannerUrl);
    if ((body.logoUrl && !logoUrl) || (body.bannerUrl && !bannerUrl)) return res.status(400).json({ error: "Logo and banner must be valid HTTPS image URLs." });
    const result = await query(`
      INSERT INTO partnership_applications
        (firebase_uid, email, full_name, phone, organization_name, institution, position, category, website, social_links, estimated_audience, prior_experience, proposal, requested_referral_code, supporting_documents, logo_url, banner_url, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15::jsonb,$16,$17,'submitted')
      ON CONFLICT (firebase_uid) DO UPDATE SET
        email = EXCLUDED.email, full_name = EXCLUDED.full_name, phone = EXCLUDED.phone,
        organization_name = EXCLUDED.organization_name, institution = EXCLUDED.institution,
        position = EXCLUDED.position, category = EXCLUDED.category, website = EXCLUDED.website,
        social_links = EXCLUDED.social_links, estimated_audience = EXCLUDED.estimated_audience,
        prior_experience = EXCLUDED.prior_experience, proposal = EXCLUDED.proposal,
        requested_referral_code = EXCLUDED.requested_referral_code,
        supporting_documents = EXCLUDED.supporting_documents, logo_url = EXCLUDED.logo_url,
        banner_url = EXCLUDED.banner_url, applicant_response = NULL, status = 'submitted',
        review_notes = NULL, reviewed_by = NULL, reviewed_at = NULL, updated_at = NOW()
      WHERE partnership_applications.status IN ('draft','rejected')
      RETURNING id, status, created_at
    `, [req.user.uid, String(req.user.email || "").toLowerCase(), fullName.slice(0, 120), phone.slice(0, 40), String(body.organizationName || "").trim().slice(0, 160) || null, String(body.institution || "").trim().slice(0, 160) || null, String(body.position || "").trim().slice(0, 120) || null, category, String(body.website || "").trim().slice(0, 240) || null, JSON.stringify(socialLinks), estimatedAudience, String(body.priorExperience || "").trim().slice(0, 4000) || null, proposal.slice(0, 8000), requestedReferralCode || null, JSON.stringify(documents), logoUrl, bannerUrl]);
    if (!result.rows[0]) return res.status(409).json({ error: "An application is already being reviewed or has already been approved." });
    return res.status(201).json({ success: true, application: result.rows[0] });
  } catch (error) {
    console.error("Unable to save partner application:", error);
    if (error.code === "23505") return res.status(409).json({ error: "That referral code was just claimed. Choose another one and try again." });
    return res.status(500).json({ error: "Unable to submit partner application" });
  }
});

router.get("/applications/mine", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query("SELECT id, status, category, organization_name, proposal, website, institution, position, review_notes, applicant_response, logo_url, banner_url, created_at, updated_at FROM partnership_applications WHERE firebase_uid = $1", [req.user.uid]);
    return res.json({ success: true, application: result.rows[0] || null });
  } catch (error) {
    console.error("Unable to load applicant status:", error);
    return res.status(500).json({ error: "Unable to load application status" });
  }
});

router.patch("/applications/mine/respond", authenticateFirebaseUser, async (req, res) => {
  const response = typeof req.body?.response === "string" ? req.body.response.trim() : "";
  if (!response || response.length > 4000) return res.status(400).json({ error: "Your response must be between 1 and 4,000 characters." });
  try {
    const updated = await query(`
      UPDATE partnership_applications
      SET applicant_response = $2, status = 'under_review', updated_at = NOW()
      WHERE firebase_uid = $1 AND status = 'additional_information_required'
      RETURNING id, status, review_notes, applicant_response, updated_at
    `, [req.user.uid, response]);
    if (!updated.rows[0]) return res.status(409).json({ error: "There is no open information request for this application." });
    await query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,'application_information_submitted','application',$2,$3::jsonb)", [req.user.uid, updated.rows[0].id, JSON.stringify({ responseLength: response.length })]);
    return res.json({ success: true, application: updated.rows[0] });
  } catch (error) {
    console.error("Unable to submit applicant information:", error);
    return res.status(500).json({ error: "Unable to submit your response" });
  }
});

router.patch("/profile/media", authenticateFirebaseUser, async (req, res) => {
  const logoUrl = normalizeAssetUrl(req.body?.logoUrl);
  const bannerUrl = normalizeAssetUrl(req.body?.bannerUrl);
  if ((req.body?.logoUrl && !logoUrl) || (req.body?.bannerUrl && !bannerUrl)) return res.status(400).json({ error: "Logo and banner must be valid HTTPS image URLs." });
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const updated = await query(`
      UPDATE partners SET logo_url = COALESCE($2, logo_url), banner_url = COALESCE($3, banner_url), updated_at = NOW()
      WHERE firebase_uid = $1 RETURNING logo_url, banner_url
    `, [req.user.uid, logoUrl, bannerUrl]);
    return res.json({ success: true, profile: updated.rows[0] });
  } catch (error) {
    console.error("Unable to update partner media:", error);
    return res.status(500).json({ error: "Unable to update partner images" });
  }
});

router.get("/admin/applications", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const status = String(req.query.status || "").trim();
    const values = status && applicationStatuses.has(status) ? [status] : [];
    const result = await query(`SELECT id, firebase_uid, email, full_name, phone, organization_name, institution, position, category, website, social_links, estimated_audience, prior_experience, proposal, requested_referral_code, supporting_documents, logo_url, banner_url, applicant_response, status, review_notes, created_at FROM partnership_applications ${values.length ? "WHERE status = $1" : ""} ORDER BY created_at DESC LIMIT 200`, values);
    return res.json({ success: true, applications: result.rows });
  } catch (error) {
    console.error("Unable to list partner applications:", error);
    return res.status(500).json({ error: "Unable to load applications" });
  }
});

router.patch("/admin/applications/:applicationId", authenticateFirebaseUser, async (req, res) => {
  const { applicationId } = req.params;
  const { status, reviewNotes = "" } = req.body || {};
  const requestedReferralCodeOverride = normalizeCode(req.body?.referralCode);
  const managerUid = String(req.body?.managerUid || "").trim();
  if (!applicationStatuses.has(status)) return res.status(400).json({ error: "Invalid application status" });
  if (status === "draft") return res.status(400).json({ error: "Draft is an applicant-only status" });
  if (typeof reviewNotes !== "string" || reviewNotes.length > 4000) return res.status(400).json({ error: "Review notes are invalid" });
  if (status === "additional_information_required" && !reviewNotes.trim()) return res.status(400).json({ error: "Add the information needed before sending this request." });
  if (requestedReferralCodeOverride && !isValidCode(requestedReferralCodeOverride)) return res.status(400).json({ error: "Referral code must be 4-32 letters, numbers, underscores or hyphens." });
  if (managerUid.length > 128) return res.status(400).json({ error: "Manager user ID is invalid." });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    if (managerUid) {
      try {
        await admin.auth().getUser(managerUid);
      } catch {
        return res.status(400).json({ error: "The assigned manager account could not be found." });
      }
    }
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
      const requestedReferralCode = requestedReferralCodeOverride || normalizeCode(application.requested_referral_code);
      if (requestedReferralCode && !isValidCode(requestedReferralCode)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Referral code must be 4-32 letters, numbers, underscores or hyphens." });
      }

      let partner = null;
      if (status === "approved") {
        const existing = await client.query("SELECT * FROM partners WHERE firebase_uid = $1 FOR UPDATE", [application.firebase_uid]);
        partner = existing.rows[0] || null;
        if (!partner) {
          if (requestedReferralCode && !(await referralCodeIsAvailable(requestedReferralCode, client, application.id))) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "The requested referral code is no longer available. Choose another code." });
          }
          const partnerId = crypto.randomUUID();
          const partnerCode = requestedReferralCode || generateCode("UHP");
          partner = (await client.query(`
            INSERT INTO partners (id, firebase_uid, application_id, partner_code, display_name, organization_name, category, manager_uid, approved_by, logo_url, banner_url)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *
          `, [partnerId, application.firebase_uid, application.id, partnerCode, application.full_name, application.organization_name, application.category, managerUid || req.user.uid, req.user.uid, application.logo_url, application.banner_url])).rows[0];
          await client.query("INSERT INTO partner_referral_codes (code, partner_id) VALUES ($1,$2)", [partnerCode, partnerId]);
        } else {
          if (requestedReferralCode && requestedReferralCode !== partner.partner_code) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "This partner already has a referral code. Existing partner codes cannot be replaced during reapproval." });
          }
          partner = (await client.query(`
            UPDATE partners SET status = 'active', manager_uid = COALESCE(NULLIF($3,''), manager_uid),
              logo_url = COALESCE(logo_url, $4), banner_url = COALESCE(banner_url, $5),
              approved_by = $2, approved_at = NOW(), updated_at = NOW()
            WHERE id = $1 RETURNING *
          `, [partner.id, req.user.uid, managerUid, application.logo_url, application.banner_url])).rows[0];
          await client.query("UPDATE partner_referral_codes SET is_active = TRUE WHERE partner_id = $1", [partner.id]);
          const baseCode = await client.query("SELECT code FROM partner_referral_codes WHERE partner_id = $1 AND campaign_id IS NULL ORDER BY created_at ASC LIMIT 1", [partner.id]);
          if (!baseCode.rows[0]) {
            await client.query("INSERT INTO partner_referral_codes (code, partner_id) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING", [partner.partner_code, partner.id]);
          }
        }
      }

      const referralCode = partner ? (await client.query("SELECT code FROM partner_referral_codes WHERE partner_id = $1 AND campaign_id IS NULL AND is_active = TRUE ORDER BY created_at ASC LIMIT 1", [partner.id])).rows[0]?.code : null;
      const updated = await client.query(`UPDATE partnership_applications SET status = $2, review_notes = NULLIF($3,''), reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING id, status, review_notes, reviewed_at`, [applicationId, status, reviewNotes.trim(), req.user.uid]);
      await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,$2,'application',$3,$4::jsonb)", [req.user.uid, `application_${status}`, applicationId, JSON.stringify({ applicantUid: application.firebase_uid })]);
      if (status === "additional_information_required") {
        await client.query("INSERT INTO partner_notifications (event_key, firebase_uid, title, body) VALUES ($1,$2,$3,$4)", [`application-info:${applicationId}:${crypto.randomUUID()}`, application.firebase_uid, "More information requested", reviewNotes.trim()]);
      }
      if (status === "approved") {
        await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,'partner_approved','partner',$2,$3::jsonb) ON CONFLICT DO NOTHING", [req.user.uid, partner.id, JSON.stringify({ applicationId, managerUid: partner.manager_uid, referralCode })]);
        await client.query(`INSERT INTO partner_notifications (event_key, firebase_uid, title, body) VALUES ($1,$2,$3,$4) ON CONFLICT (event_key) DO NOTHING`, [`application-approved:${applicationId}`, application.firebase_uid, "Partnership approved", "Your UniHelp partnership is approved. Your referral link is ready in the portal."]);
      }
      await client.query("COMMIT");
      return res.json({ success: true, application: updated.rows[0], partner: partner ? { id: partner.id, partnerCode: partner.partner_code, referralCode, managerUid: partner.manager_uid, status: partner.status } : null });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Unable to review partner application:", error);
    if (error.code === "23505") return res.status(409).json({ error: "That referral code is already assigned. Choose a different code." });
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
    const source = ["web", "android_app_link", "ios_app_link", "android_install_referrer", "qr", "campaign"].includes(req.body?.source) ? req.body.source : "web";
    await query("INSERT INTO partner_referral_clicks (referral_code, visitor_hash, source) VALUES ($1,$2,$3)", [referralCode, visitorHash, source]);
    return res.json({ valid: true });
  } catch (error) {
    console.error("Unable to record partner referral click:", error);
    return res.status(500).json({ valid: false, error: "Unable to record referral click" });
  }
});

// Public lookup used by signup surfaces to show the verified partner name.
// It deliberately returns no private partner or campaign data.
router.get("/referrals/resolve", async (req, res) => {
  const referralCode = normalizeCode(req.query?.code);
  if (!isValidCode(referralCode)) return res.status(400).json({ valid: false, error: "Invalid referral code" });
  try {
    const result = await query(`
      SELECT codes.code, partners.organization_name, partners.display_name
      FROM partner_referral_codes codes
      JOIN partners ON partners.id = codes.partner_id
      WHERE codes.code = $1 AND codes.is_active = TRUE AND partners.status = 'active'
    `, [referralCode]);
    const partner = result.rows[0];
    if (!partner) return res.status(404).json({ valid: false, error: "Referral code is inactive or unknown" });
    return res.json({ valid: true, referralCode: partner.code, organizationName: partner.organization_name || partner.display_name || "UniHelp partner" });
  } catch (error) {
    console.error("Unable to resolve partner referral:", error);
    return res.status(500).json({ valid: false, error: "Unable to resolve referral" });
  }
});

router.post("/referrals/attribute", authenticateFirebaseUser, verificationRateLimit(60_000, 10), async (req, res) => {
  const referralCode = normalizeCode(req.body?.referralCode);
  if (!isValidCode(referralCode)) return res.status(400).json({ attributed: false, error: "Invalid referral code" });
  if (!db) return res.status(503).json({ attributed: false, error: "Referral rewards are temporarily unavailable" });
  try {
    const [authUser, profileResult, codeResult] = await Promise.all([
      admin.auth().getUser(req.user.uid),
      query("SELECT created_at FROM users WHERE id = $1", [req.user.uid]),
      query("SELECT codes.code, codes.partner_id, codes.campaign_id, partners.organization_name, partners.display_name FROM partner_referral_codes codes JOIN partners ON partners.id = codes.partner_id WHERE codes.code = $1 AND codes.is_active = TRUE AND partners.status = 'active'", [referralCode]),
    ]);
    if (!codeResult.rows[0]) return res.status(404).json({ attributed: false, error: "Referral code is inactive or unknown" });
    const authCreatedAt = Date.parse(authUser.metadata?.creationTime || "");
    const profileCreatedAt = new Date(profileResult.rows[0]?.created_at || 0).getTime();
    const recentAccount = Number.isFinite(authCreatedAt) && Date.now() - authCreatedAt <= 24 * 60 * 60 * 1000;
    if (!profileResult.rows[0]) {
      return res.status(503).json({ attributed: false, code: "PROFILE_SYNC_PENDING", error: "UniHelp is still saving your profile. Referral attribution can be retried after profile sync." });
    }
    const profileBelongsToNewAccount = profileCreatedAt > 0 && profileCreatedAt >= authCreatedAt - 10 * 60 * 1000;
    if (!recentAccount || !profileBelongsToNewAccount) {
      return res.status(409).json({ attributed: false, code: "REFERRAL_NOT_NEW_USER", error: "Referral links can only be attached to a newly created UniHelp account." });
    }
    const code = codeResult.rows[0];
    const inserted = await query(`
      INSERT INTO referral_attributions (firebase_uid, partner_id, referral_code, campaign_id)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT (firebase_uid) DO NOTHING
      RETURNING firebase_uid
    `, [req.user.uid, code.partner_id, code.code, code.campaign_id]);
    const existingAttribution = await query(
      "SELECT referral_code FROM referral_attributions WHERE firebase_uid = $1",
      [req.user.uid]
    );
    const attributionMatches = inserted.rowCount === 1 || existingAttribution.rows[0]?.referral_code === code.code;
    const organizationName = code.organization_name || code.display_name || "UniHelp partner";
    const userRef = db.collection("users").doc(req.user.uid);
    let reward = null;

    // The SQL primary key makes attribution one-time. The Firestore marker makes
    // the Premium reward one-time as well, including safe retries after a
    // network failure between the SQL insert and the profile update.
    if (!attributionMatches) {
      return res.status(409).json({
        attributed: false,
        code: "REFERRAL_ALREADY_ATTRIBUTED",
        error: "This account already has a referral attribution.",
      });
    }
    if (attributionMatches) {
      let rewardNotification = null;
      await db.runTransaction(async (transaction) => {
        const userSnapshot = await transaction.get(userRef);
        const currentProfile = userSnapshot.exists ? userSnapshot.data() || {} : {};
        if (currentProfile.referralPremiumRewardGrantedAt) {
          transaction.set(userRef, { referralCode: code.code, referralOrganization: organizationName, updatedAt: new Date() }, { merge: true });
          return;
        }

        const existingExpiry = [
          toDate(currentProfile.subscriptionExpiresAt),
          toDate(currentProfile.premiumExpiresAt),
          toDate(currentProfile.expiresAt),
        ].filter(Boolean).sort((a, b) => b.getTime() - a.getTime())[0];
        const rewardStart = existingExpiry && existingExpiry.getTime() > Date.now() ? existingExpiry : new Date();
        const rewardExpiry = new Date(rewardStart.getTime() + REFERRAL_PREMIUM_REWARD_DAYS * 24 * 60 * 60 * 1000);
        transaction.set(userRef, {
          referralCode: code.code,
          referralOrganization: organizationName,
          premium: true,
          premiumExpiresAt: rewardExpiry,
          subscriptionExpiresAt: rewardExpiry,
          subscriptionStatus: currentProfile.subscriptionStatus || "referral_reward",
          referralPremiumRewardDays: REFERRAL_PREMIUM_REWARD_DAYS,
          referralPremiumRewardGrantedAt: new Date(),
          referralPremiumRewardExpiresAt: rewardExpiry,
          updatedAt: new Date(),
        }, { merge: true });
        reward = { days: REFERRAL_PREMIUM_REWARD_DAYS, expiresAt: rewardExpiry.toISOString() };
        rewardNotification = reward;
      });

      if (rewardNotification) {
        try {
          await sendAppNotification({
            userIds: req.user.uid,
            title: "15 days of Premium unlocked",
            body: `You joined through ${organizationName}. Your free Premium access is active for 15 days.`,
            type: "premium",
            category: "Premium",
            url: "/premium",
            data: { premium: "true", source: "referral_reward", expiresAt: rewardNotification.expiresAt, referralCode: code.code },
          });
        } catch (notificationError) {
          console.warn("Referral Premium notification failed:", notificationError.message);
        }
      }
    }
    return res.json({ success: true, attributed: inserted.rowCount === 1, reason: inserted.rowCount === 1 ? "created" : "already_attributed", organizationName, reward });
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

router.get("/audience", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query(`
      SELECT COALESCE(NULLIF(BTRIM(users.university), ''), 'Other') AS label, COUNT(*)::int AS total
      FROM referral_attributions attribution
      LEFT JOIN users ON users.id = attribution.firebase_uid
      WHERE attribution.partner_id = $1
      GROUP BY 1 ORDER BY total DESC LIMIT 10
    `, [access.profile.id]);
    return res.json({ success: true, audience: result.rows.map((row) => ({ label: row.label, total: Number(row.total) })) });
  } catch (error) {
    console.error("Unable to load partner audience aggregates:", error);
    return res.status(500).json({ error: "Unable to load audience data" });
  }
});

router.get("/payments", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    await reconcilePartnerCommissions();
    const result = await query(`
      SELECT commission.id, commission.transaction_id, commission.referral_code,
        commission.subscription_amount, commission.commission_rate,
        commission.commission_amount, commission.status, commission.created_at,
        tx.payment_method
      FROM partner_commissions commission
      LEFT JOIN transactions tx ON tx.transaction_id = commission.transaction_id
      WHERE commission.partner_id = $1
      ORDER BY commission.created_at DESC
      LIMIT 500
    `, [access.profile.id]);
    const totals = await query(`
      SELECT COALESCE(SUM(commission_amount) FILTER (WHERE status <> 'cancelled'), 0)::numeric AS total,
        COALESCE(SUM(commission_amount) FILTER (WHERE status = 'pending'), 0)::numeric AS pending,
        COALESCE(SUM(commission_amount) FILTER (WHERE status = 'paid'), 0)::numeric AS paid,
        COUNT(*)::int AS transactions
      FROM partner_commissions WHERE partner_id = $1
    `, [access.profile.id]);
    const summary = totals.rows[0] || {};
    return res.json({
      success: true, commissionRate: PARTNER_COMMISSION_RATE,
      summary: { total: Number(summary.total || 0), pending: Number(summary.pending || 0), paid: Number(summary.paid || 0), transactions: Number(summary.transactions || 0) },
      payments: result.rows.map((row) => ({ ...row, subscription_amount: Number(row.subscription_amount || 0), commission_rate: Number(row.commission_rate || PARTNER_COMMISSION_RATE), commission_amount: Number(row.commission_amount || 0) })),
    });
  } catch (error) {
    console.error("Unable to load partner payments:", error);
    return res.status(500).json({ error: "Unable to load partner payment tracking" });
  }
});

router.get("/admin/overview", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const result = await query(`
      SELECT
        (SELECT COUNT(*)::int FROM partnership_applications) AS applications,
        (SELECT COUNT(*)::int FROM partnership_applications WHERE status IN ('submitted','under_review','additional_information_required')) AS pending_applications,
        (SELECT COUNT(*)::int FROM partners) AS total_partners,
        (SELECT COUNT(*)::int FROM partners WHERE status = 'active') AS active_partners,
        (SELECT COUNT(*)::int FROM partner_referral_clicks) AS referral_clicks,
        (SELECT COUNT(*)::int FROM referral_attributions) AS attributed_registrations,
        (SELECT COUNT(*)::int FROM referral_attributions WHERE last_qualifying_activity_at >= NOW() - INTERVAL '30 days') AS active_referred_users
    `);
    return res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Unable to load partnership admin overview:", error);
    return res.status(500).json({ error: "Unable to load admin dashboard" });
  }
});

router.get("/admin/partners", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const status = ["active", "suspended", "terminated"].includes(req.query.status) ? req.query.status : null;
    const values = status ? [status] : [];
    const result = await query(`
      SELECT partners.id, partners.firebase_uid, partners.partner_code, partners.manager_uid, partners.display_name,
        partners.organization_name, partners.category, partners.status, partners.approved_at,
        COUNT(DISTINCT referrals.firebase_uid)::int AS registrations,
        COUNT(DISTINCT clicks.id)::int AS clicks
      FROM partners
      LEFT JOIN referral_attributions referrals ON referrals.partner_id = partners.id
      LEFT JOIN partner_referral_codes codes ON codes.partner_id = partners.id
      LEFT JOIN partner_referral_clicks clicks ON clicks.referral_code = codes.code
      ${status ? "WHERE partners.status = $1" : ""}
      GROUP BY partners.id ORDER BY partners.created_at DESC LIMIT 500
    `, values);
    return res.json({ success: true, partners: result.rows });
  } catch (error) {
    console.error("Unable to list partners:", error);
    return res.status(500).json({ error: "Unable to load partners" });
  }
});

router.patch("/admin/partners/:partnerId", authenticateFirebaseUser, async (req, res) => {
  const { status } = req.body || {};
  if (!["active", "suspended", "terminated"].includes(status)) return res.status(400).json({ error: "Invalid partner status" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query("UPDATE partners SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING id, firebase_uid, status", [req.params.partnerId, status]);
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Partner not found" });
      }
      await client.query("UPDATE partner_referral_codes SET is_active = ($2 = 'active') WHERE partner_id = $1", [req.params.partnerId, status]);
      await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,$2,'partner',$3,$4::jsonb)", [req.user.uid, `partner_${status}`, req.params.partnerId, JSON.stringify({ status })]);
      await client.query("COMMIT");
      return res.json({ success: true, partner: result.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Unable to update partner status:", error);
    return res.status(500).json({ error: "Unable to update partner" });
  }
});

// Temporary admin cleanup action. This removes partnership records and linked
// referral/payment data, but deliberately does not delete the Firebase user or
// their UniHelp student profile.
router.delete("/admin/partners/:partnerId", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const partnerResult = await client.query("SELECT id, firebase_uid, application_id, display_name FROM partners WHERE id = $1 FOR UPDATE", [req.params.partnerId]);
      const partner = partnerResult.rows[0];
      if (!partner) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Partner not found" });
      }

      await client.query("DELETE FROM partner_commissions WHERE partner_id = $1", [partner.id]);
      await client.query("DELETE FROM referral_attributions WHERE partner_id = $1", [partner.id]);
      await client.query("DELETE FROM partner_referral_clicks WHERE referral_code IN (SELECT code FROM partner_referral_codes WHERE partner_id = $1)", [partner.id]);
      await client.query("DELETE FROM partner_referral_codes WHERE partner_id = $1", [partner.id]);
      await client.query("DELETE FROM partner_campaign_participants WHERE partner_id = $1", [partner.id]);
      await client.query("DELETE FROM partner_support_tickets WHERE partner_id = $1", [partner.id]);
      await client.query("DELETE FROM partner_notifications WHERE firebase_uid = $1", [partner.firebase_uid]);
      await client.query("DELETE FROM partnership_audit_logs WHERE entity_id = $1 OR entity_id = $2", [partner.id, partner.application_id]);
      await client.query("UPDATE partnership_announcements SET target_partner_ids = array_remove(target_partner_ids, $1::uuid) WHERE $1::uuid = ANY(target_partner_ids)", [partner.id]);
      await client.query("DELETE FROM partners WHERE id = $1", [partner.id]);
      await client.query("DELETE FROM partnership_applications WHERE id = $1", [partner.application_id]);
      await client.query("COMMIT");
      return res.json({ success: true, deleted: { partnerId: partner.id, displayName: partner.display_name } });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Unable to delete partner and partnership data:", error);
    return res.status(500).json({ error: "Unable to delete partner data. Nothing was removed if the transaction failed." });
  }
});

router.get("/campaigns", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query(`
      SELECT campaigns.*, participants.status AS participation_status,
        codes.code AS referral_code
      FROM partner_campaigns campaigns
      LEFT JOIN partner_campaign_participants participants ON participants.campaign_id = campaigns.id AND participants.partner_id = $1
      LEFT JOIN partner_referral_codes codes ON codes.campaign_id = campaigns.id AND codes.partner_id = $1 AND codes.is_active = TRUE
      WHERE campaigns.status IN ('active','scheduled') ORDER BY campaigns.starts_at NULLS FIRST, campaigns.created_at DESC
    `, [access.profile.id]);
    return res.json({ success: true, campaigns: result.rows });
  } catch (error) {
    console.error("Unable to load partner campaigns:", error);
    return res.status(500).json({ error: "Unable to load campaigns" });
  }
});

router.post("/campaigns/:campaignId/join", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const campaignResult = await query("SELECT id, requires_approval FROM partner_campaigns WHERE id = $1 AND status = 'active' AND (ends_at IS NULL OR ends_at >= NOW())", [req.params.campaignId]);
    const campaign = campaignResult.rows[0];
    if (!campaign) return res.status(404).json({ error: "Campaign is not open for participation" });
    const status = campaign.requires_approval ? "pending" : "approved";
    const participant = await query(`
      INSERT INTO partner_campaign_participants (campaign_id, partner_id, status)
      VALUES ($1,$2,$3) ON CONFLICT (campaign_id,partner_id) DO NOTHING
      RETURNING status
    `, [campaign.id, access.profile.id, status]);
    const current = participant.rows[0] || (await query("SELECT status FROM partner_campaign_participants WHERE campaign_id = $1 AND partner_id = $2", [campaign.id, access.profile.id])).rows[0];
    if (current?.status === "approved") {
      const campaignCode = generateCode("UHC");
      await query("INSERT INTO partner_referral_codes (code, partner_id, campaign_id) VALUES ($1,$2,$3) ON CONFLICT (partner_id,campaign_id) DO NOTHING", [campaignCode, access.profile.id, campaign.id]);
    }
    return res.status(201).json({ success: true, participationStatus: current?.status || status });
  } catch (error) {
    console.error("Unable to join campaign:", error);
    return res.status(500).json({ error: "Unable to join campaign" });
  }
});

router.get("/materials", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query(`SELECT materials.id, materials.campaign_id, materials.title, materials.description, materials.asset_url, materials.asset_type, materials.created_at FROM partner_promotional_materials materials ORDER BY materials.created_at DESC LIMIT 200`);
    return res.json({ success: true, materials: result.rows });
  } catch (error) {
    console.error("Unable to load promotional materials:", error);
    return res.status(500).json({ error: "Unable to load materials" });
  }
});

router.post("/support", authenticateFirebaseUser, async (req, res) => {
  const subject = String(req.body?.subject || "").trim();
  const message = String(req.body?.message || "").trim();
  if (!subject || !message || subject.length > 200 || message.length > 5000) return res.status(400).json({ error: "A subject and message are required." });
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query("INSERT INTO partner_support_tickets (partner_id, firebase_uid, subject, message) VALUES ($1,$2,$3,$4) RETURNING id, status, created_at", [access.profile.id, req.user.uid, subject, message]);
    return res.status(201).json({ success: true, ticket: result.rows[0] });
  } catch (error) {
    console.error("Unable to create partner support ticket:", error);
    return res.status(500).json({ error: "Unable to submit support request" });
  }
});

router.get("/support", authenticateFirebaseUser, async (req, res) => {
  try {
    const access = await verifyPartner(req);
    if (!access.authorized || access.role !== "partner") return res.status(403).json({ error: "Active partner access required" });
    const result = await query("SELECT id, subject, message, status, admin_reply, replied_at, created_at, updated_at FROM partner_support_tickets WHERE partner_id = $1 ORDER BY created_at DESC LIMIT 100", [access.profile.id]);
    return res.json({ success: true, tickets: result.rows });
  } catch (error) {
    console.error("Unable to load support tickets:", error);
    return res.status(500).json({ error: "Unable to load support tickets" });
  }
});

router.get("/admin/support", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const result = await query(`SELECT tickets.*, partners.partner_code, partners.organization_name FROM partner_support_tickets tickets JOIN partners ON partners.id = tickets.partner_id WHERE tickets.status IN ('open','in_progress') ORDER BY tickets.created_at ASC LIMIT 300`);
    return res.json({ success: true, tickets: result.rows });
  } catch (error) {
    console.error("Unable to list support requests:", error);
    return res.status(500).json({ error: "Unable to load support requests" });
  }
});

router.patch("/admin/support/:ticketId", authenticateFirebaseUser, async (req, res) => {
  const status = String(req.body?.status || "in_progress");
  const reply = String(req.body?.reply || "").trim();
  if (!["in_progress", "resolved", "closed"].includes(status) || reply.length > 5000) return res.status(400).json({ error: "Invalid support update" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const result = await query("UPDATE partner_support_tickets SET status = $2, admin_reply = NULLIF($3,''), replied_by = $4, replied_at = CASE WHEN $3 = '' THEN replied_at ELSE NOW() END, updated_at = NOW() WHERE id = $1 RETURNING id, firebase_uid, subject, status, admin_reply", [req.params.ticketId, status, reply, req.user.uid]);
    if (!result.rows[0]) return res.status(404).json({ error: "Support ticket not found" });
    if (reply) await query("INSERT INTO partner_notifications (event_key, firebase_uid, title, body) VALUES ($1,$2,'Support request updated',$3) ON CONFLICT (event_key) DO NOTHING", [`support:${result.rows[0].id}:${Date.now()}`, result.rows[0].firebase_uid, reply]);
    return res.json({ success: true, ticket: result.rows[0] });
  } catch (error) {
    console.error("Unable to update support ticket:", error);
    return res.status(500).json({ error: "Unable to update support request" });
  }
});

router.get("/admin/campaigns", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const result = await query(`SELECT campaigns.*, COUNT(participants.partner_id)::int AS participants FROM partner_campaigns campaigns LEFT JOIN partner_campaign_participants participants ON participants.campaign_id = campaigns.id GROUP BY campaigns.id ORDER BY campaigns.created_at DESC LIMIT 300`);
    return res.json({ success: true, campaigns: result.rows });
  } catch (error) {
    console.error("Unable to load campaigns:", error);
    return res.status(500).json({ error: "Unable to load campaigns" });
  }
});

router.post("/admin/campaigns", authenticateFirebaseUser, async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || "").trim();
  const description = String(body.description || "").trim();
  const status = ["draft", "scheduled", "active"].includes(body.status) ? body.status : "draft";
  if (!name || name.length > 180 || description.length > 5000) return res.status(400).json({ error: "A campaign name is required and campaign details must be under the size limit." });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const startsAt = body.startsAt ? new Date(body.startsAt) : null;
    const endsAt = body.endsAt ? new Date(body.endsAt) : null;
    if ((startsAt && Number.isNaN(startsAt.getTime())) || (endsAt && Number.isNaN(endsAt.getTime())) || (startsAt && endsAt && endsAt <= startsAt)) return res.status(400).json({ error: "Campaign dates are invalid" });
    const result = await query(`INSERT INTO partner_campaigns (name, description, category, objectives, requirements, starts_at, ends_at, status, requires_approval, created_by) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10) RETURNING *`, [name, description, String(body.category || "").slice(0, 100) || null, JSON.stringify(Array.isArray(body.objectives) ? body.objectives.slice(0, 20) : []), JSON.stringify(Array.isArray(body.requirements) ? body.requirements.slice(0, 20) : []), startsAt, endsAt, status, body.requiresApproval !== false, req.user.uid]);
    const campaign = result.rows[0];
    await query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,'campaign_created','campaign',$2,$3::jsonb)", [req.user.uid, campaign.id, JSON.stringify({ status })]);
    return res.status(201).json({ success: true, campaign });
  } catch (error) {
    console.error("Unable to create campaign:", error);
    return res.status(500).json({ error: "Unable to create campaign" });
  }
});

router.patch("/admin/campaigns/:campaignId", authenticateFirebaseUser, async (req, res) => {
  const body = req.body || {};
  const status = body.status;
  if (status !== undefined && !["draft", "scheduled", "active", "ended", "cancelled"].includes(status)) return res.status(400).json({ error: "Invalid campaign status" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const result = await query(`UPDATE partner_campaigns SET
      name = COALESCE($2,name), description = COALESCE($3,description), category = COALESCE($4,category),
      status = COALESCE($5,status), starts_at = CASE WHEN $6 THEN $7 ELSE starts_at END,
      ends_at = CASE WHEN $8 THEN $9 ELSE ends_at END, requires_approval = COALESCE($10,requires_approval), updated_at = NOW()
      WHERE id = $1 RETURNING *`, [req.params.campaignId, body.name || null, body.description ?? null, body.category ?? null, status || null, Object.hasOwn(body, "startsAt"), body.startsAt ? new Date(body.startsAt) : null, Object.hasOwn(body, "endsAt"), body.endsAt ? new Date(body.endsAt) : null, typeof body.requiresApproval === "boolean" ? body.requiresApproval : null]);
    if (!result.rows[0]) return res.status(404).json({ error: "Campaign not found" });
    await query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,'campaign_updated','campaign',$2,$3::jsonb)", [req.user.uid, req.params.campaignId, JSON.stringify({ status: status || null })]);
    return res.json({ success: true, campaign: result.rows[0] });
  } catch (error) {
    console.error("Unable to update campaign:", error);
    return res.status(500).json({ error: "Unable to update campaign" });
  }
});

router.patch("/admin/campaigns/:campaignId/partners/:partnerId", authenticateFirebaseUser, async (req, res) => {
  const status = req.body?.status;
  if (!["approved", "rejected"].includes(status)) return res.status(400).json({ error: "Participation status must be approved or rejected" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const participation = await client.query("UPDATE partner_campaign_participants SET status = $3, reviewed_by = $4, reviewed_at = NOW() WHERE campaign_id = $1 AND partner_id = $2 RETURNING *", [req.params.campaignId, req.params.partnerId, status, req.user.uid]);
      if (!participation.rows[0]) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Campaign participation not found" });
      }
      let referralCode = null;
      if (status === "approved") {
        const code = generateCode("UHC");
        const inserted = await client.query("INSERT INTO partner_referral_codes (code, partner_id, campaign_id) VALUES ($1,$2,$3) ON CONFLICT (partner_id,campaign_id) DO NOTHING RETURNING code", [code, req.params.partnerId, req.params.campaignId]);
        referralCode = inserted.rows[0]?.code || (await client.query("SELECT code FROM partner_referral_codes WHERE partner_id = $1 AND campaign_id = $2", [req.params.partnerId, req.params.campaignId])).rows[0]?.code;
      }
      await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,$2,'campaign_participation',$3,$4::jsonb)", [req.user.uid, `campaign_participation_${status}`, `${req.params.campaignId}:${req.params.partnerId}`, JSON.stringify({ status })]);
      await client.query("COMMIT");
      return res.json({ success: true, participation: participation.rows[0], referralCode });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Unable to review campaign participation:", error);
    return res.status(500).json({ error: "Unable to review campaign participation" });
  }
});

router.post("/admin/materials", authenticateFirebaseUser, async (req, res) => {
  const title = String(req.body?.title || "").trim();
  const assetUrl = String(req.body?.assetUrl || "").trim();
  let validHttps = false;
  try { validHttps = new URL(assetUrl).protocol === "https:"; } catch {}
  if (!title || title.length > 180 || !validHttps) return res.status(400).json({ error: "Title and a valid HTTPS asset URL are required" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const result = await query("INSERT INTO partner_promotional_materials (campaign_id,title,description,asset_url,asset_type,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [req.body?.campaignId || null, title, String(req.body?.description || "").slice(0, 1500), assetUrl, String(req.body?.assetType || "link").slice(0, 40), req.user.uid]);
    await query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id) VALUES ($1,'material_created','material',$2)", [req.user.uid, result.rows[0].id]);
    return res.status(201).json({ success: true, material: result.rows[0] });
  } catch (error) {
    console.error("Unable to create promotional material:", error);
    return res.status(500).json({ error: "Unable to create promotional material" });
  }
});

router.post("/admin/announcements", authenticateFirebaseUser, async (req, res) => {
  const title = String(req.body?.title || "").trim();
  const body = String(req.body?.body || "").trim();
  if (!title || !body || title.length > 180 || body.length > 5000) return res.status(400).json({ error: "Title and announcement body are required" });
  try {
    if (!(await isAdmin(req))) return res.status(403).json({ error: "Admin access required" });
    const categories = Array.isArray(req.body?.targetCategories) ? req.body.targetCategories.filter((item) => validCategories.has(item)) : [];
    const partnerIds = Array.isArray(req.body?.targetPartnerIds) ? req.body.targetPartnerIds.slice(0, 500) : [];
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const announcement = (await client.query("INSERT INTO partnership_announcements (title,body,target_categories,target_partner_ids,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [title, body, categories, partnerIds, req.user.uid])).rows[0];
      const recipients = await client.query(`SELECT id, firebase_uid FROM partners WHERE status = 'active' AND (($1::text[] = '{}'::text[] AND $2::uuid[] = '{}'::uuid[]) OR category = ANY($1::text[]) OR id = ANY($2::uuid[]))`, [categories, partnerIds]);
      for (const partner of recipients.rows) {
        await client.query("INSERT INTO partner_notifications (event_key,firebase_uid,title,body) VALUES ($1,$2,$3,$4) ON CONFLICT (event_key) DO NOTHING", [`announcement:${announcement.id}:${partner.firebase_uid}`, partner.firebase_uid, title, body]);
      }
      await client.query("INSERT INTO partnership_audit_logs (actor_uid, action, entity_type, entity_id, metadata) VALUES ($1,'announcement_sent','announcement',$2,$3::jsonb)", [req.user.uid, announcement.id, JSON.stringify({ recipientCount: recipients.rowCount })]);
      await client.query("COMMIT");
      return res.status(201).json({ success: true, announcementId: announcement.id, recipients: recipients.rowCount });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Unable to send partner announcement:", error);
    return res.status(500).json({ error: "Unable to send announcement" });
  }
});

export default router;
