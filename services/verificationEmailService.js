import nodemailer from "nodemailer";
import { admin } from "../firebase/firebaseAdmin.js";

const frontendUrl = (process.env.FRONTEND_URL || "https://myunihelp.com.ng").replace(/\/$/, "");
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const getTransporter = () => nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: String(process.env.SMTP_SECURE).toLowerCase() === "true",
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

export async function sendBrandedVerificationEmail(user) {
  if (!user?.email) throw new Error("A valid email address is required");
  const link = await admin.auth().generateEmailVerificationLink(user.email, { url: `${frontendUrl}/verify-email`, handleCodeInApp: false });
  const name = escapeHtml(user.displayName || "there");
  const from = process.env.SMTP_FROM || `UniHelp <${process.env.SMTP_USER}>`;
  const html = `<!doctype html><html><body style="margin:0;background:#f8fafc;font-family:Arial,sans-serif;color:#172554"><div style="max-width:560px;margin:32px auto;background:#fff;border-radius:20px;padding:40px 32px;border:1px solid #e0e7ff"><div style="font-size:28px;font-weight:800;color:#4338ca">UniHelp</div><p style="color:#64748b">Nigeria's Next Student Super App</p><h1 style="font-size:26px">Welcome${name !== "there" ? `, ${name}` : ""}!</h1><p style="font-size:16px;line-height:1.6;color:#475569">Your account has been created successfully. Please verify your email address to activate your UniHelp account.</p><p style="text-align:center;margin:32px 0"><a href="${link}" style="display:inline-block;background:#4338ca;color:#fff;text-decoration:none;padding:15px 26px;border-radius:12px;font-weight:700">VERIFY MY EMAIL</a></p><p style="font-size:13px;color:#64748b;line-height:1.6">If you did not create a UniHelp account, you can safely ignore this email.</p><hr style="border:0;border-top:1px solid #e2e8f0;margin:28px 0"><p style="font-size:12px;color:#94a3b8">UniHelp | Nigeria's Next Student Super App<br>myunihelp.com.ng</p></div></body></html>`;
  await getTransporter().sendMail({ from, to: user.email, subject: "Verify your UniHelp account", html, text: `Welcome to UniHelp! Verify your account: ${link}` });
}
