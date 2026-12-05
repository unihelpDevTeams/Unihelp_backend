import express from "express";
import { query } from "../db/pool.js";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { admin, db } from "../firebase/firebaseAdmin.js";
import { normalizeProfileAsset, normalizeProfileMediaValue } from "../utils/profileMedia.js";
import { sendAppNotification } from "../utils/notifications.js";
import { canSendInactiveReminder } from "../utils/userEngagement.js";

const router = express.Router();

const PUBLIC_PROFILE_FIELDS = [
  "username",
  "displayName",
  "firstName",
  "lastName",
  "photo",
  "photoURL",
  "photoThumb",
  "school",
  "universityName",
  "department",
  "departmentName",
  "level",
  "createdAt",
];

router.get("/public/:uid", async (req, res) => {
  try {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(req.params.uid)) {
      return res.status(400).json({ success: false, error: "Invalid profile ID" });
    }
    if (!db) return res.status(503).json({ success: false, error: "Profile service is unavailable" });
    const snapshot = await db.collection("users").doc(req.params.uid).get();
    if (!snapshot.exists) return res.status(404).json({ success: false, error: "Profile not found" });

    const data = snapshot.data() || {};
    const profile = Object.fromEntries(PUBLIC_PROFILE_FIELDS
      .filter((field) => data[field] !== undefined)
      .map((field) => [field, data[field]]));
    return res.json({ success: true, profile: { uid: snapshot.id, ...profile } });
  } catch (error) {
    console.error("Unable to load public profile:", error);
    return res.status(500).json({ success: false, error: "Unable to load profile" });
  }
});

const ADMIN_EMAILS = new Set(["iadejuwon77@gmail.com", "onakomayaokiki@gmail.com"]);
const ADMIN_PREMIUM_GIFT_DAYS = 15;

const toDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const requireAdmin = async (req, res, next) => {
  if (req.user?.admin || ADMIN_EMAILS.has(String(req.user?.email || "").toLowerCase())) return next();
  if (!db) return res.status(503).json({ success: false, error: "Admin service is unavailable" });
  const snapshot = await db.collection("users").doc(req.user.uid).get();
  if (snapshot.exists && snapshot.data()?.admin === true) return next();
  return res.status(403).json({ success: false, error: "Admin access required" });
};

const listAuthUsers = async () => {
  const users = [];
  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    users.push(...page.users);
    pageToken = page.pageToken;
  } while (pageToken);
  return users;
};

const loadUserProfilesById = async () => {
  const snapshot = await db.collection("users").get();
  return new Map(snapshot.docs.map((userDoc) => [userDoc.id, userDoc.data() || {}]));
};

router.get("/admin/engagement", authenticateFirebaseUser, requireAdmin, async (_req, res) => {
  try {
    if (!db || !admin.apps.length) return res.status(503).json({ success: false, error: "User engagement data is unavailable" });
    const [authUsers, profilesById] = await Promise.all([listAuthUsers(), loadUserProfilesById()]);
    const users = authUsers.map((authUser) => {
      const profile = profilesById.get(authUser.uid) || {};
      return {
        uid: authUser.uid,
        email: authUser.email || "",
        hasEmail: Boolean(authUser.email),
        emailVerified: authUser.emailVerified === true,
        authUserExists: true,
        authDisabled: authUser.disabled === true,
        lastSignInTime: authUser.metadata?.lastSignInTime || null,
        authCreatedAt: authUser.metadata?.creationTime || null,
        lastActiveAt: profile.lastActiveAt || null,
      };
    });
    return res.json({ success: true, users });
  } catch (error) {
    console.error("Unable to load admin engagement data:", error);
    return res.status(500).json({ success: false, error: "Could not load user verification and activity data" });
  }
});

router.post("/admin/inactive-reminder", authenticateFirebaseUser, requireAdmin, async (req, res) => {
  try {
    if (!db || !admin.apps.length) return res.status(503).json({ success: false, error: "User engagement data is unavailable" });
    const [authUsers, profilesById] = await Promise.all([listAuthUsers(), loadUserProfilesById()]);
    const now = Date.now();
    const recipients = authUsers.filter((authUser) => {
      const profile = profilesById.get(authUser.uid);
      return profile && canSendInactiveReminder(authUser, profile, now);
    });

    if (!recipients.length) {
      return res.json({ success: true, recipientCount: 0, pushSent: 0, message: "No eligible inactive users need a reminder right now." });
    }

    const delivery = await sendAppNotification({
      userIds: recipients.map((authUser) => authUser.uid),
      title: "We miss you on UniHelp",
      body: "It's been a while since you visited. Come back to explore study tools, CBT practice and campus updates.",
      type: "general",
      category: "Reminder",
      url: "/(tabs)",
      data: { source: "admin_inactive_user_reminder" },
    });

    for (let index = 0; index < recipients.length; index += 450) {
      const batch = db.batch();
      recipients.slice(index, index + 450).forEach((authUser) => {
        batch.set(db.collection("users").doc(authUser.uid), {
          inactiveReminderSentAt: new Date(now),
          inactiveReminderSentBy: req.user.uid,
        }, { merge: true });
      });
      await batch.commit();
    }

    return res.json({
      success: true,
      recipientCount: recipients.length,
      pushSent: delivery?.sent || 0,
      remindedUserIds: recipients.map((authUser) => authUser.uid),
      message: `Reminder added for ${recipients.length} inactive users.`,
    });
  } catch (error) {
    console.error("Unable to send inactive user reminders:", error);
    return res.status(500).json({ success: false, error: "Could not send inactive user reminders" });
  }
});

const getLatestActiveExpiry = (profile = {}) => {
  const expiries = [
    toDate(profile.subscriptionExpiresAt),
    toDate(profile.subscriptionExpireAt),
    toDate(profile.subscriptionExpireAT),
    toDate(profile.premiumExpiresAt),
    toDate(profile.expiresAt),
  ]
    .filter((date) => date && date.getTime() > Date.now());
  return expiries.reduce((latest, date) => (date > latest ? date : latest), new Date(0));
};

const getFriendIds = async (uid) => {
  if (!uid) return [];
  const { rows } = await query(`
    SELECT CASE WHEN user_id_1 = $1 THEN user_id_2 ELSE user_id_1 END as friend_id
    FROM friends
    WHERE user_id_1 = $1 OR user_id_2 = $1
  `, [uid]);

  const ids = new Set(rows.map((row) => row.friend_id));

  // Fallback to Firebase for lazy migration
  if (db) {
    try {
      const snapshot = await db
        .collection("friends")
        .where("users", "array-contains", uid)
        .limit(1000)
        .get();
        
      const newFriendships = [];
      
      snapshot.docs.forEach((friendship) => {
        const users = friendship.data()?.users || [];
        if (users.length === 2 && users.includes(uid)) {
          const friendId = users[0] === uid ? users[1] : users[0];
          ids.add(friendId);
          const sorted = [...users].sort();
          newFriendships.push({
            user_id_1: sorted[0],
            user_id_2: sorted[1]
          });
        }
      });
      
      // Lazy migrate to Postgres in background
      if (newFriendships.length > 0) {
        Promise.all(newFriendships.map(f => 
          query(
            `INSERT INTO friends (user_id_1, user_id_2) VALUES ($1, $2) ON CONFLICT (user_id_1, user_id_2) DO NOTHING`,
            [f.user_id_1, f.user_id_2]
          ).catch(e => console.error("[Lazy Migration] Error inserting friendship:", e.message))
        )).catch(() => {});
      }
      
      return [...ids];
    } catch (err) {
      console.error("[Lazy Migration] Firebase fallback error:", err.message);
    }
  }

  return [...ids];
};

router.get("/:uid/social-counts", authenticateFirebaseUser, async (req, res) => {
  try {
    const targetUid = String(req.params.uid || "");
    if (!targetUid) return res.status(400).json({ success: false, error: "User id is required" });

    const [targetFriends, viewerFriends] = await Promise.all([
      getFriendIds(targetUid),
      req.user.uid === targetUid ? Promise.resolve([]) : getFriendIds(req.user.uid),
    ]);

    const viewerSet = new Set(viewerFriends);
    const mutualFriendIds = req.user.uid === targetUid ? [] : targetFriends.filter((id) => viewerSet.has(id));

    const data = {
      uid: targetUid,
      friendCount: targetFriends.length,
      mutualCount: mutualFriendIds.length,
      mutualFriendIds: mutualFriendIds.slice(0, 10),
      isFriend: targetFriends.includes(req.user.uid),
    };

    return res.json({ success: true, data });
  } catch (error) {
    console.error("Error fetching social counts:", error);
    return res.status(500).json({ success: false, error: "Could not load friend counts" });
  }
});

router.get("/:uid/friends", authenticateFirebaseUser, async (req, res) => {
  try {
    const targetUid = String(req.params.uid || "");
    if (!targetUid) return res.status(400).json({ success: false, error: "User id is required" });
    if (!db) return res.status(503).json({ success: false, error: "Friend list is unavailable" });

    const viewerUid = req.user.uid;
    const [targetBlocksViewer, viewerBlocksTarget] = viewerUid === targetUid
      ? [{ exists: false }, { exists: false }]
      : await Promise.all([
          db.collection("blockedUsers").doc(`${targetUid}_${viewerUid}`).get(),
          db.collection("blockedUsers").doc(`${viewerUid}_${targetUid}`).get(),
        ]);
    if (targetBlocksViewer.exists || viewerBlocksTarget.exists) {
      return res.status(403).json({ success: false, error: "Friend list is unavailable" });
    }

    const friendIds = [...new Set(await getFriendIds(targetUid))].sort();
    let hiddenFriendIds = new Set();
    if (viewerUid !== targetUid) {
      const [blockedByViewer, blockedViewer] = await Promise.all([
        db.collection("blockedUsers").where("blockerId", "==", viewerUid).get(),
        db.collection("blockedUsers").where("blockedId", "==", viewerUid).get(),
      ]);
      hiddenFriendIds = new Set([
        ...blockedByViewer.docs.map((item) => item.data()?.blockedId),
        ...blockedViewer.docs.map((item) => item.data()?.blockerId),
      ]);
    }

    const visibleIds = friendIds.filter((uid) => !hiddenFriendIds.has(uid));
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const pageSize = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 50) : 30;
    const cursor = String(req.query.cursor || "");
    const cursorIndex = cursor ? visibleIds.indexOf(cursor) : -1;
    if (cursor && cursorIndex < 0) {
      return res.status(400).json({ success: false, error: "Invalid friend list cursor" });
    }
    const startIndex = cursorIndex + 1;
    const pageIds = visibleIds.slice(startIndex, startIndex + pageSize);
    const snapshots = await Promise.all(pageIds.map((uid) => db.collection("users").doc(uid).get()));
    const friends = snapshots.flatMap((snapshot) => {
      if (!snapshot.exists) return [];
      const user = snapshot.data() || {};
      return [{
        uid: snapshot.id,
        username: user.username || "",
        displayName: user.displayName || user.firstName || user.username || "Student",
        photo: user.photo || user.photoURL || user.avatar || "",
        photoURL: user.photoURL || user.photo || user.avatar || "",
        photoThumb: user.photoThumb || user.photoURL || user.photo || user.avatar || "",
        school: user.school || user.universityName || user.university || "",
        department: user.department || user.departmentName || "",
        level: user.level || "",
      }];
    });

    const nextIndex = startIndex + pageIds.length;
    return res.json({
      success: true,
      data: {
        friends,
        total: visibleIds.length,
        hasMore: nextIndex < visibleIds.length,
        nextCursor: nextIndex < visibleIds.length ? pageIds[pageIds.length - 1] || null : null,
      },
    });
  } catch (error) {
    console.error("Error fetching friend list:", error);
    return res.status(500).json({ success: false, error: "Could not load friend list" });
  }
});

router.post("/:uid/premium-trial", authenticateFirebaseUser, requireAdmin, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ success: false, error: "Premium service is unavailable" });
    const targetRef = db.collection("users").doc(req.params.uid);
    const target = await targetRef.get();
    if (!target.exists) return res.status(404).json({ success: false, error: "User not found" });

    const current = target.data() || {};
    const currentExpiry = getLatestActiveExpiry(current);
    const start = currentExpiry.getTime() > Date.now() ? currentExpiry : new Date();
    const expiresAt = new Date(start.getTime() + ADMIN_PREMIUM_GIFT_DAYS * 24 * 60 * 60 * 1000);

    await targetRef.set({
      premium: true,
      premiumExpiresAt: expiresAt,
      subscriptionExpiresAt: expiresAt,
      subscriptionStatus: "admin_grant",
      premiumGrantedBy: req.user.uid,
      premiumGrantedAt: new Date(),
      updatedAt: new Date(),
    }, { merge: true });

    try {
      await sendAppNotification({
        userIds: req.params.uid,
        title: "Premium gift activated",
        body: `An admin gifted you ${ADMIN_PREMIUM_GIFT_DAYS} days of UniHelp Premium.`,
        type: "premium",
        category: "Premium",
        url: "/premium",
        data: {
          premium: "true",
          source: "admin_grant",
          expiresAt: expiresAt.toISOString(),
        },
      });
    } catch (notificationError) {
      console.warn("Premium gift notification failed:", notificationError.message);
    }

    const data = {
      uid: req.params.uid,
      premium: true,
      premiumExpiresAt: expiresAt.toISOString(),
      subscriptionExpiresAt: expiresAt.toISOString(),
      subscriptionStatus: "admin_grant",
      daysGranted: ADMIN_PREMIUM_GIFT_DAYS,
    };

    return res.json({
      success: true,
      ...data,
      data,
    });
  } catch (error) {
    console.error("Error granting premium trial:", error);
    return res.status(500).json({ success: false, error: "Could not grant premium access" });
  }
});

router.post("/:uid/sync-premium-expiry", authenticateFirebaseUser, requireAdmin, async (req, res) => {
  try {
    if (!db) return res.status(503).json({ success: false, error: "Premium service is unavailable" });

    const targetRef = db.collection("users").doc(req.params.uid);
    const target = await targetRef.get();
    if (!target.exists) return res.status(404).json({ success: false, error: "User not found" });

    const current = target.data() || {};
    const expiry = getLatestActiveExpiry(current);

    if (!current.premium || expiry.getTime() <= Date.now()) {
      return res.status(400).json({ success: false, error: "User does not have an active premium expiry to sync" });
    }

    await targetRef.set({
      premium: true,
      premiumExpiresAt: expiry,
      subscriptionExpiresAt: expiry,
      subscriptionStatus: current.subscriptionStatus || "active",
      premiumExpirySyncedBy: req.user.uid,
      premiumExpirySyncedAt: new Date(),
      updatedAt: new Date(),
    }, { merge: true });

    const data = {
      uid: req.params.uid,
      premium: true,
      premiumExpiresAt: expiry.toISOString(),
      subscriptionExpiresAt: expiry.toISOString(),
      subscriptionStatus: current.subscriptionStatus || "active",
    };

    return res.json({ success: true, ...data, data });
  } catch (error) {
    console.error("Error syncing premium expiry:", error);
    return res.status(500).json({ success: false, error: "Could not sync premium expiry" });
  }
});

// GET / - Get user profile
router.get("/", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      "SELECT * FROM users WHERE id = $1",
      [req.user.uid]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "User not found" });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Error fetching user profile:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// PUT / - Update user profile
router.put("/", authenticateFirebaseUser, async (req, res) => {
  try {
    const {
      display_name,
      username,
      email,
      university,
      department,
      level,
      avatar,
      photo_asset,
      cover_url,
      cover_asset,
      bio,
      total_points,
      rank_name,
      gender,
      location,
      date_of_birth,
    } = req.body;
    const cleanAvatar = normalizeProfileMediaValue(avatar);
    const cleanPhotoAsset = normalizeProfileAsset(photo_asset);
    const cleanCoverUrl = normalizeProfileMediaValue(cover_url);
    const cleanCoverAsset = normalizeProfileAsset(cover_asset);
    const hasGender = Object.hasOwn(req.body, "gender");
    const hasDateOfBirth = Object.hasOwn(req.body, "date_of_birth");
    const cleanUsername = typeof username === "string" && username.trim() ? username.trim() : null;
    const cleanUsernameLower = cleanUsername ? cleanUsername.toLowerCase() : null;

    const allowedGenders = new Set(["female", "male", "woman", "man", "non_binary", "another_identity", "prefer_not_to_say"]);
    if (hasGender && gender && !allowedGenders.has(gender)) {
      return res.status(400).json({ success: false, error: "Please select a valid gender." });
    }

    let normalizedDateOfBirth = null;
    if (hasDateOfBirth && date_of_birth) {
      const validShape = typeof date_of_birth === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date_of_birth);
      const parsedDate = validShape ? new Date(`${date_of_birth}T00:00:00.000Z`) : null;
      const isValidDate = parsedDate
        && !Number.isNaN(parsedDate.getTime())
        && parsedDate.toISOString().slice(0, 10) === date_of_birth
        && date_of_birth >= "1900-01-01"
        && date_of_birth <= new Date().toISOString().slice(0, 10);
      if (!isValidDate) {
        return res.status(400).json({ success: false, error: "Please provide a valid date of birth." });
      }
      normalizedDateOfBirth = date_of_birth;
    }
    
    // UPSERT pattern if the user doesn't exist yet, or just UPDATE if you prefer.
    // The prompt says "users (id TEXT PRIMARY KEY...)", let's do an INSERT ... ON CONFLICT DO UPDATE
    
    const result = await query(
      `INSERT INTO users (id, display_name, email, university, department, level, avatar, cover_url, cover_asset, bio, total_points, rank_name, gender, date_of_birth, location, photo_asset, username, username_lower, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $17, $18, $19, $20, NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         email = EXCLUDED.email,
         university = EXCLUDED.university,
         department = EXCLUDED.department,
         level = EXCLUDED.level,
         avatar = EXCLUDED.avatar,
         photo_asset = COALESCE(EXCLUDED.photo_asset, users.photo_asset),
         cover_url = COALESCE(EXCLUDED.cover_url, users.cover_url),
         cover_asset = COALESCE(EXCLUDED.cover_asset, users.cover_asset),
         bio = EXCLUDED.bio,
         total_points = COALESCE(EXCLUDED.total_points, users.total_points),
         rank_name = COALESCE(EXCLUDED.rank_name, users.rank_name),
         gender = CASE WHEN $15 THEN EXCLUDED.gender ELSE users.gender END,
         date_of_birth = CASE WHEN $16 THEN EXCLUDED.date_of_birth ELSE users.date_of_birth END,
         location = EXCLUDED.location,
         username = COALESCE(EXCLUDED.username, users.username),
         username_lower = COALESCE(EXCLUDED.username_lower, users.username_lower),
         updated_at = NOW()
       RETURNING *`,
      [
        req.user.uid,
        display_name,
        email,
        university,
        department,
        level,
        cleanAvatar,
        cleanCoverUrl,
        cleanCoverAsset,
        bio,
        total_points,
        rank_name,
        hasGender ? (gender || null) : null,
        hasDateOfBirth ? normalizedDateOfBirth : null,
        hasGender,
        hasDateOfBirth,
        location,
        cleanPhotoAsset || null,
        cleanUsername,
        cleanUsernameLower,
      ]
    );

    if (db && (hasGender || hasDateOfBirth)) {
      const profilePatch = {};
      if (hasGender) profilePatch.gender = gender || "";
      if (hasDateOfBirth) profilePatch.dateOfBirth = normalizedDateOfBirth || "";
      await db.collection("users").doc(req.user.uid).set(profilePatch, { merge: true });
    }

    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Error updating user profile:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /bookmarks
router.get("/bookmarks", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      "SELECT * FROM bookmarks WHERE user_id = $1 ORDER BY created_at DESC",
      [req.user.uid]
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Error fetching bookmarks:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// POST /bookmarks
router.post("/bookmarks", authenticateFirebaseUser, async (req, res) => {
  try {
    const { item_id, item_type } = req.body;
    if (!item_id || !item_type) {
      return res.status(400).json({ success: false, error: "item_id and item_type are required" });
    }
    const result = await query(
      `INSERT INTO bookmarks (user_id, item_id, item_type, created_at) 
       VALUES ($1, $2, $3, NOW()) RETURNING *`,
      [req.user.uid, item_id, item_type]
    );
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Error adding bookmark:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// DELETE /bookmarks/:id
router.delete("/bookmarks/:id", authenticateFirebaseUser, async (req, res) => {
  try {
    const { id } = req.params;
    // Allow delete by bookmark ID or by item_id (which might be the case from UI)
    // Actually, usually users delete by item_id or ID. Let's assume ID is what they pass if it's UUID.
    // Let's also support deleting by item_id if they pass it as query params? 
    // "DELETE /bookmarks/:id" -> we will assume id is the UUID of the bookmark.
    // What if they only know item_id? Let's just delete by bookmark ID for now.
    const result = await query(
      "DELETE FROM bookmarks WHERE id = $1 AND user_id = $2 RETURNING *",
      [id, req.user.uid]
    );
    
    // Some frontends might send item_id instead of id if they don't know the bookmark UUID.
    // Let's add a fallback if no rows are deleted and it looks like it might be an item_id.
    if (result.rowCount === 0) {
      const altResult = await query(
        "DELETE FROM bookmarks WHERE item_id = $1 AND user_id = $2 RETURNING *",
        [id, req.user.uid]
      );
      if (altResult.rowCount === 0) {
         return res.status(404).json({ success: false, error: "Bookmark not found" });
      }
      return res.json({ success: true, data: altResult.rows[0] });
    }

    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Error deleting bookmark:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /activity
router.get("/activity", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      "SELECT * FROM activity_feeds WHERE user_id = $1 ORDER BY created_at DESC",
      [req.user.uid]
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Error fetching activity:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

// GET /:uid - Fetch another user's public profile
router.get("/:uid", authenticateFirebaseUser, async (req, res) => {
  try {
    const targetUid = String(req.params.uid || "").trim();
    if (!targetUid) {
      return res.status(400).json({ success: false, error: "User ID is required" });
    }
    const result = await query(
      "SELECT id, display_name, username, university, department, level, avatar, photo_asset, cover_url, cover_asset, bio, total_points, rank_name, gender, date_of_birth, location, created_at, updated_at FROM users WHERE id = $1",
      [targetUid]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "User not found" });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Error fetching public user profile:", error);
    res.status(500).json({ success: false, error: "Internal Server Error" });
  }
});

export default router;
