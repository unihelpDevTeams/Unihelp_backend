import express from "express";
import axios from "axios";
import { admin } from "../firebase/firebaseAdmin.js";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { verificationRateLimit } from "../middleware/rateLimit.js";

const router = express.Router();

const escapeHtml = (value) =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const sendBrevoEmail = async ({ to, subject, html }) => {
  const apiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.BREVO_SENDER_EMAIL;
  const senderName = process.env.BREVO_SENDER_NAME || "UniHelp";

  if (!apiKey || !senderEmail) {
    throw new Error("Brevo is not configured. Set BREVO_API_KEY and BREVO_SENDER_EMAIL.");
  }

  await axios.post(
    "https://api.brevo.com/v3/smtp/email",
    {
      sender: { name: senderName, email: senderEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    },
    {
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    }
  );
};

const buildVerificationEmail = ({ name, link }) => {
  const safeName = escapeHtml(name || "there");
  const safeLink = escapeHtml(link);

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Verify your email for UniHelp</title>
  </head>
  <body style="margin:0;padding:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6fb;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 10px 30px rgba(15,23,42,0.08);">
            <tr>
              <td style="padding:32px 32px 16px;background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#ffffff;">
                <div style="font-size:24px;font-weight:700;letter-spacing:-0.02em;">UniHelp</div>
                <div style="margin-top:8px;font-size:14px;opacity:0.9;">Verify your email address</div>
              </td>
            </tr>
            <tr>
              <td style="padding:32px;">
                <p style="margin:0 0 16px;font-size:16px;line-height:1.6;">Hi ${safeName},</p>
                <p style="margin:0 0 24px;font-size:16px;line-height:1.6;">
                  Thanks for creating your UniHelp account. Click the button below to verify your email address and finish setting up your account.
                </p>
                <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 24px;">
                  <tr>
                    <td align="center" style="border-radius:10px;background:#2563eb;">
                      <a href="${safeLink}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">Verify email</a>
                    </td>
                  </tr>
                </table>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#4b5563;">
                  If the button does not work, copy and paste this link into your browser:
                </p>
                <p style="margin:0 0 24px;font-size:13px;line-height:1.6;word-break:break-all;">
                  <a href="${safeLink}" style="color:#2563eb;">${safeLink}</a>
                </p>
                <p style="margin:0;font-size:13px;line-height:1.6;color:#6b7280;">
                  If you did not create this account, you can ignore this email.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
};

router.post("/send-verification", authenticateFirebaseUser, verificationRateLimit(60_000, 5), async (req, res) => {
  try {
    const email = String(req.user?.email || "").trim().toLowerCase();
    const name = req.user?.name || req.user?.displayName || "";

    if (!email) {
      return res.status(400).json({ success: false, error: "Your account has no email address." });
    }

    if (req.user?.email_verified) {
      return res.json({ success: true, alreadyVerified: true });
    }

    const clientUrl = String(process.env.CLIENT_URL || "").trim().replace(/\/$/, "");
    const actionSettings = clientUrl
      ? { url: `${clientUrl}/login`, handleCodeInApp: false }
      : undefined;

    const link = await admin.auth().generateEmailVerificationLink(email, actionSettings);

    await sendBrevoEmail({
      to: email,
      subject: "Verify your email for UniHelp",
      html: buildVerificationEmail({ name, link }),
    });

    return res.json({ success: true });
  } catch (error) {
    console.error("[auth] Failed to send verification email", error?.response?.data || error?.message || error);
    return res.status(500).json({
      success: false,
      error: "Could not send the verification email. Please try again.",
    });
  }
});

export default router;