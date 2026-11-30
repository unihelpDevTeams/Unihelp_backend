import { db } from "../firebase/firebaseAdmin.js";

const SHARE_THEMES = new Set(["campus", "ocean", "sunrise", "grove", "berry"]);

const httpError = (message, status) => Object.assign(new Error(message), { status });
const text = (value, limit = 180) => (typeof value === "string" ? value.trim().slice(0, limit) : "");
const mediaUrl = (value) => text(typeof value === "string" ? value : value?.url || value?.secure_url || "", 2048);

export const getShareableGroup = async ({ groupId, userId, shareTheme } = {}) => {
  const id = text(groupId, 128);
  if (!id || !userId) throw httpError("Missing group details", 400);
  if (!db) throw httpError("Group sharing is temporarily unavailable", 503);

  const groupRef = db.collection("groups").doc(id);
  const [groupSnapshot, membershipSnapshot] = await Promise.all([
    groupRef.get(),
    groupRef.collection("members").doc(userId).get(),
  ]);
  if (!groupSnapshot.exists) throw httpError("This group is no longer available", 404);

  const data = groupSnapshot.data() || {};
  const membershipRole = membershipSnapshot.exists ? membershipSnapshot.data()?.role : "";
  const adminIds = Array.isArray(data.adminIds) ? data.adminIds : [];
  const isAdmin = data.ownerId === userId || adminIds.includes(userId) || ["owner", "admin"].includes(membershipRole);
  const isMember = membershipSnapshot.exists || isAdmin;

  if (!isMember) throw httpError("Only group members can share this group", 403);
  if (!isAdmin && data.allowMemberInvites === false) {
    throw httpError("Only group admins can invite people right now", 403);
  }

  return {
    id,
    name: text(data.name, 100) || "UniHelp group",
    description: text(data.description, 240),
    category: text(data.category, 48) || "Study group",
    privacy: data.privacy === "private" ? "private" : "public",
    avatarUrl: mediaUrl(data.photoURL || data.avatarUrl || data.avatar),
    coverUrl: mediaUrl(data.coverUrl || data.cover),
    memberCount: Math.max(0, Number(data.memberCount) || 0),
    shareTheme: SHARE_THEMES.has(shareTheme) ? shareTheme : "campus",
  };
};