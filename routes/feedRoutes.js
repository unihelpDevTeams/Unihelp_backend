import express from "express";
import crypto from "crypto";
import { authenticateFirebaseUser } from "../middleware/auth.js";
import { query } from "../db/pool.js";
import { deleteCloudinaryAsset } from "../utils/cloudinaryCleanup.js";
import { getShareableGroup } from "../utils/groupSharing.js";
import { db } from "../firebase/firebaseAdmin.js";

const router = express.Router();

const VALID_POST_TYPES = new Set(['text', 'image', 'video', 'colored', 'group']);
const VALID_AUDIENCES = new Set(['friends', 'private', 'everyone']);
const VALID_BACKGROUND_PRESETS = new Set([
  'indigo', 'violet', 'blue', 'green', 'orange', 'pink', 'red', 'dark'
]);

export const canViewFeedPost = (post, viewerUid) => {
  if (!post || !viewerUid) return false;
  if (post.author_id === viewerUid) return true;
  const audience = post.audience || "everyone";
  return audience === "everyone" || (audience === "friends" && post.is_friend === true);
};

const validateFeedPostPayload = (payload = {}) => {
  const rawType = typeof payload.type === 'string' ? payload.type.trim().toLowerCase() : payload.type;
  const type = rawType || 'text';
  if (!VALID_POST_TYPES.has(type)) {
    throw new Error('Unsupported post type');
  }

  const audience = typeof payload.audience === 'string' ? payload.audience.trim().toLowerCase() : 'everyone';
  if (!VALID_AUDIENCES.has(audience)) {
    throw new Error('Invalid audience');
  }

  const contentValue = typeof payload.content === 'string' ? payload.content.trim() : String(payload.content ?? '').trim();
  const hasContent = Boolean(contentValue);

  if (type !== 'image' && type !== 'video' && type !== 'group' && !hasContent) {
    throw new Error('Post content cannot be empty');
  }

  if (type === 'group' && !payload.sharedGroup?.id) {
    throw new Error('Group posts require a group invitation');
  }

  if (type === 'image' || type === 'video') {
    const mediaUrl = String(payload.imageUrl ?? payload.videoUrl ?? payload.image_url ?? payload.image ?? '').trim();
    if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) {
      throw new Error(`${type === 'video' ? 'Video' : 'Image'} posts require a valid media URL`);
    }
    // Store both media kinds in the legacy image_url column so existing feed
    // clients and cleanup jobs can continue to use one field.
    payload = { ...payload, imageUrl: mediaUrl };
  }

  if (payload.backgroundPreset !== undefined && payload.backgroundPreset !== null && payload.backgroundPreset !== '') {
    const backgroundPreset = String(payload.backgroundPreset).trim().toLowerCase();
    if (!VALID_BACKGROUND_PRESETS.has(backgroundPreset)) {
      throw new Error('Invalid background preset');
    }
    if (type === 'text' || type === 'image') {
      // The client only sends a background preset for the colored-post format.
      return { ...payload, type, audience, content: contentValue, backgroundPreset };
    }
    return { ...payload, type, audience, content: contentValue, backgroundPreset };
  }

  return { ...payload, type, audience, content: contentValue };
};

// Fire-and-forget cleanup query function
const cleanupExpiredPosts = () => {
  query(`DELETE FROM feed_posts WHERE expires_at < NOW()`).catch(err => {
    console.error("Error during expired posts cleanup:", err);
  });
};

router.get("/", authenticateFirebaseUser, async (req, res) => {
  try {
    // Perform cleanup asynchronously
    cleanupExpiredPosts();

    const limit = parseInt(req.query.limit) || 20;
    const offset = parseInt(req.query.offset) || 0;

    const result = await query(
      `SELECT feed_posts.*,
              EXISTS (
                SELECT 1 FROM feed_post_likes
                WHERE post_id = feed_posts.id AND user_id = $3
              ) AS liked_by_me
       FROM feed_posts 
       WHERE expires_at > NOW() 
       ORDER BY created_at DESC 
       LIMIT $1 OFFSET $2`,
      [limit, offset, req.user.uid]
    );

    const items = result.rows.map(post => ({
      id: post.id,
      authorId: post.author_id,
      authorName: post.author_name,
      authorAvatar: post.author_photo,
      university: post.university,
      type: post.type,
      audience: post.audience,
      backgroundPreset: post.background_preset,
      sharedGroup: post.shared_group || null,
      repostedPost: post.repost_snapshot || null,
      content: post.content,
      imageUrl: post.image_url,
      cloudinaryPublicId: post.cloudinary_public_id,
      commentsCount: post.comments_count,
      likesCount: post.likes_count,
      likedByMe: post.liked_by_me,
      viewsCount: post.views_count || 0,
      createdAt: post.created_at,
      updatedAt: post.updated_at,
      expiresAt: post.expires_at,
    }));

    res.json({
      success: true,
      items,
      hasMore: result.rows.length === limit,
      nextCursor: String(offset + limit)
    });
  } catch (error) {
    console.error("Error fetching feed:", error);
    res.status(500).json({ success: false, error: "Could not load feed" });
  }
});

router.post("/posts", authenticateFirebaseUser, async (req, res) => {
  try {
    const payload = validateFeedPostPayload(req.body);
    if (payload.type === 'video') {
      const profileSnap = db ? await db.collection('users').doc(req.user.uid).get() : null;
      const profile = profileSnap?.exists ? profileSnap.data() : {};
      const expiryValue = profile.subscriptionExpiresAt || profile.premiumExpiresAt || profile.expiresAt;
      const expiry = expiryValue ? new Date(typeof expiryValue.toDate === 'function' ? expiryValue.toDate() : expiryValue) : null;
      const premium = Boolean(profile.premium) && String(profile.subscriptionStatus || '').toLowerCase() !== 'expired' && (!expiry || Number.isNaN(expiry.getTime()) || expiry.getTime() > Date.now());
      if (!premium) return res.status(403).json({ success: false, error: 'Video posts require active Premium access' });
    }
    const { content, imageUrl, cloudinaryPublicId, university, type, audience, backgroundPreset } = payload;
    const sharedGroup = type === 'group'
      ? await getShareableGroup({
          groupId: payload.sharedGroup?.id,
          userId: req.user.uid,
          shareTheme: payload.sharedGroup?.shareTheme,
        })
      : null;
    
    // Fallback info for user, could come from req.user
    const authorName = req.user.name || req.user.displayName || "Student";
    const authorPhoto = req.user.picture || req.user.photoURL || null;

    const result = await query(
      `INSERT INTO feed_posts 
      (author_id, author_name, author_photo, university, content, type, audience, background_preset, image_url, cloudinary_public_id, shared_group) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) 
       RETURNING *`,
      [
        req.user.uid, 
        authorName, 
        authorPhoto, 
        university || null, 
        content, 
        type || 'text', 
        audience || 'everyone', 
        backgroundPreset || null, 
        imageUrl || null, 
        cloudinaryPublicId || null,
        sharedGroup ? JSON.stringify(sharedGroup) : null
      ]
    );

    const post = result.rows[0];
    const item = {
      id: post.id,
      authorId: post.author_id,
      authorName: post.author_name,
      authorAvatar: post.author_photo,
      university: post.university,
      type: post.type,
      audience: post.audience,
      backgroundPreset: post.background_preset,
      sharedGroup: post.shared_group || null,
      repostedPost: null,
      content: post.content,
      imageUrl: post.image_url,
      cloudinaryPublicId: post.cloudinary_public_id,
      commentsCount: post.comments_count,
      likesCount: post.likes_count,
      likedByMe: false,
      viewsCount: post.views_count || 0,
      createdAt: post.created_at,
      updatedAt: post.updated_at,
      expiresAt: post.expires_at,
    };

    res.status(201).json({ success: true, item });
  } catch (error) {
    console.error("Error creating feed post:", error);
    res.status(error.status || 500).json({ success: false, error: error.message || "Could not create post" });
  }
});

router.get("/users/:uid/posts", authenticateFirebaseUser, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 50);
    const offset = parseInt(req.query.offset) || 0;
    
    // Support pagination for a specific user's posts
    let sql = `SELECT feed_posts.*,
                      EXISTS (
                        SELECT 1 FROM feed_post_likes
                        WHERE post_id = feed_posts.id AND user_id = $4
                      ) AS liked_by_me
               FROM feed_posts
               WHERE author_id = $1 AND expires_at > NOW()
               ORDER BY created_at DESC LIMIT $2 OFFSET $3`;
    let values = [req.params.uid, limit, offset, req.user.uid];
    
    const { rows } = await query(sql, values);
    
    const items = rows.map(post => ({
      id: post.id,
      authorId: post.author_id,
      authorName: post.author_name,
      authorAvatar: post.author_photo,
      university: post.university,
      type: post.type,
      audience: post.audience,
      backgroundPreset: post.background_preset,
      sharedGroup: post.shared_group || null,
      repostedPost: post.repost_snapshot || null,
      content: post.content,
      imageUrl: post.image_url,
      cloudinaryPublicId: post.cloudinary_public_id,
      commentsCount: post.comments_count,
      likesCount: post.likes_count,
      likedByMe: post.liked_by_me,
      viewsCount: post.views_count || 0,
      createdAt: post.created_at,
      updatedAt: post.updated_at,
      expiresAt: post.expires_at,
    }));
    
    res.json({
      success: true,
      items,
      hasMore: rows.length === limit,
      nextCursor: String(offset + limit)
    });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not fetch user posts" });
  }
});

router.post("/posts/:id/repost", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }

    const authorName = req.user.name || req.user.displayName || "Student";
    const authorPhoto = req.user.picture || req.user.photoURL || null;
    const result = await query(
      `INSERT INTO feed_posts (
         author_id, author_name, author_photo, university, content, type, audience,
         background_preset, image_url, shared_group, repost_of_id, repost_snapshot
       )
       SELECT $1, $2, $3, original.university, original.content, original.type, 'everyone',
              original.background_preset, original.image_url, original.shared_group, original.id,
              jsonb_build_object(
                'id', original.id,
                'authorId', original.author_id,
                'authorName', original.author_name,
                'authorAvatar', original.author_photo,
                'university', original.university,
                'type', original.type,
                'audience', original.audience,
                'backgroundPreset', original.background_preset,
                'sharedGroup', original.shared_group,
                'content', original.content,
                'imageUrl', original.image_url,
                'createdAt', original.created_at
              )
       FROM feed_posts AS original
       WHERE original.id = $4
         AND original.author_id <> $1
         AND original.audience = 'everyone'
         AND original.expires_at > NOW()
       ON CONFLICT (author_id, repost_of_id) WHERE repost_of_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [req.user.uid, authorName, authorPhoto, req.params.id]
    );

    if (!result.rows.length) {
      const existing = await query(
        `SELECT id FROM feed_posts WHERE author_id = $1 AND repost_of_id = $2`,
        [req.user.uid, req.params.id]
      );
      if (existing.rows.length) {
        return res.status(409).json({ success: false, error: "You have already reposted this post" });
      }
      return res.status(404).json({ success: false, error: "Post not found or cannot be reposted" });
    }

    const post = result.rows[0];
    return res.status(201).json({
      success: true,
      item: {
        id: post.id,
        authorId: post.author_id,
        authorName: post.author_name,
        authorAvatar: post.author_photo,
        university: post.university,
        type: post.type,
        audience: post.audience,
        backgroundPreset: post.background_preset,
        sharedGroup: post.shared_group || null,
        repostedPost: post.repost_snapshot,
        content: post.content,
        imageUrl: post.image_url,
        commentsCount: post.comments_count,
        likesCount: post.likes_count,
        likedByMe: false,
        viewsCount: post.views_count || 0,
        createdAt: post.created_at,
        updatedAt: post.updated_at,
        expiresAt: post.expires_at,
      },
    });
  } catch (error) {
    console.error("Error reposting feed post:", error);
    return res.status(500).json({ success: false, error: "Could not repost this post" });
  }
});

router.get("/posts/:id", authenticateFirebaseUser, async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }
    const result = await query(
      `SELECT feed_posts.*,
              EXISTS (
                SELECT 1 FROM feed_post_likes
                WHERE post_id = feed_posts.id AND user_id = $2
              ) AS liked_by_me,
              EXISTS (
                SELECT 1 FROM friends
                WHERE (user_id_1 = $2 AND user_id_2 = feed_posts.author_id)
                   OR (user_id_2 = $2 AND user_id_1 = feed_posts.author_id)
              ) AS is_friend
       FROM feed_posts
       WHERE id = $1 AND expires_at > NOW()`,
      [req.params.id, req.user.uid]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }

    const post = result.rows[0];
    if (!canViewFeedPost(post, req.user.uid)) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }
    const item = {
      id: post.id,
      authorId: post.author_id,
      authorName: post.author_name,
      authorAvatar: post.author_photo,
      university: post.university,
      type: post.type,
      audience: post.audience,
      backgroundPreset: post.background_preset,
      sharedGroup: post.shared_group || null,
      repostedPost: post.repost_snapshot || null,
      content: post.content,
      imageUrl: post.image_url,
      cloudinaryPublicId: post.cloudinary_public_id,
      commentsCount: post.comments_count,
      likesCount: post.likes_count,
      likedByMe: post.liked_by_me,
      viewsCount: post.views_count || 0,
      createdAt: post.created_at,
      updatedAt: post.updated_at,
      expiresAt: post.expires_at,
    };

    res.json({ success: true, item });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not fetch post" });
  }
});

router.get("/posts/:id/public", async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
      return res.status(400).json({ success: false, error: "Invalid post ID" });
    }
    const result = await query(
            `SELECT id, author_id, author_name, author_photo, university, type,
              background_preset, content, image_url, shared_group, comments_count,
              likes_count, views_count, created_at, updated_at, expires_at
       FROM feed_posts
       WHERE id = $1 AND audience = 'everyone' AND expires_at > NOW()`,
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }

    const post = result.rows[0];
    return res.json({
      success: true,
      item: {
        id: post.id,
        authorId: post.author_id,
        authorName: post.author_name,
        authorAvatar: post.author_photo,
        university: post.university,
        type: post.type,
        audience: "everyone",
        backgroundPreset: post.background_preset,
        sharedGroup: post.shared_group || null,
        repostedPost: post.repost_snapshot || null,
        content: post.content,
        imageUrl: post.image_url,
        commentsCount: post.comments_count,
        likesCount: post.likes_count,
        likedByMe: false,
        viewsCount: post.views_count || 0,
        createdAt: post.created_at,
        updatedAt: post.updated_at,
        expiresAt: post.expires_at,
      },
    });
  } catch (error) {
    console.error("Error fetching public shared post:", error);
    return res.status(500).json({ success: false, error: "Could not fetch post" });
  }
});

router.get("/posts/:id/comments", authenticateFirebaseUser, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const offset = parseInt(req.query.offset) || 0;

    const result = await query(
      `SELECT feed_comments.*,
              EXISTS (
                SELECT 1 FROM feed_comment_likes
                WHERE comment_id = feed_comments.id AND user_id = $4
              ) AS liked
       FROM feed_comments
       WHERE post_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [req.params.id, limit, offset, req.user.uid]
    );

    const items = result.rows.map(comment => ({
      id: comment.id,
      postId: comment.post_id,
      authorId: comment.author_id,
      authorName: comment.author_name,
      authorAvatar: comment.author_photo,
      text: comment.text,
      content: comment.text,
      likesCount: comment.likes_count,
      liked: comment.liked,
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
    }));

    res.json({
      success: true,
      items,
      hasMore: result.rows.length === limit,
      nextCursor: String(offset + limit)
    });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not load comments" });
  }
});

router.post("/posts/:id/view", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      `WITH inserted_view AS (
         INSERT INTO feed_post_views (post_id, user_id)
         SELECT id, $2
         FROM feed_posts
         WHERE id = $1 AND expires_at > NOW()
         ON CONFLICT (post_id, user_id) DO NOTHING
         RETURNING post_id
       ),
       incremented_post AS (
         UPDATE feed_posts
         SET views_count = views_count + 1
         WHERE id = $1 AND EXISTS (SELECT 1 FROM inserted_view)
         RETURNING views_count
       )
       SELECT
         COALESCE((SELECT views_count FROM incremented_post), post.views_count) AS views_count,
         EXISTS (SELECT 1 FROM inserted_view) AS counted
       FROM feed_posts AS post
       WHERE post.id = $1 AND post.expires_at > NOW()`,
      [req.params.id, req.user.uid]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }

    res.json({
      success: true,
      counted: result.rows[0].counted,
      viewsCount: result.rows[0].views_count,
    });
  } catch (error) {
    console.error("Error recording feed post view:", error);
    res.status(500).json({ success: false, error: "Could not record post view" });
  }
});

router.post("/posts/:id/comments", authenticateFirebaseUser, async (req, res) => {
  try {
    const { text, content } = req.body;
    const commentText = text || content;
    if (!commentText) {
      return res.status(400).json({ success: false, error: "Comment text cannot be empty" });
    }

    const authorName = req.user.name || req.user.displayName || "Student";
    const authorPhoto = req.user.picture || req.user.photoURL || null;

    const commentResult = await query(
      `INSERT INTO feed_comments (post_id, author_id, author_name, author_photo, text)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [req.params.id, req.user.uid, authorName, authorPhoto, commentText]
    );

    await query(`UPDATE feed_posts SET comments_count = comments_count + 1 WHERE id = $1`, [req.params.id]);

    const comment = commentResult.rows[0];
    const item = {
      id: comment.id,
      postId: comment.post_id,
      authorId: comment.author_id,
      authorName: comment.author_name,
      authorAvatar: comment.author_photo,
      text: comment.text,
      content: comment.text,
      likesCount: comment.likes_count,
      liked: false,
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
    };

    res.status(201).json({ success: true, item });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not create comment" });
  }
});

router.delete("/comments/:commentId", authenticateFirebaseUser, async (req, res) => {
  try {
    const checkResult = await query(`SELECT post_id, author_id FROM feed_comments WHERE id = $1`, [req.params.commentId]);
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Comment not found" });
    }

    const comment = checkResult.rows[0];
    if (comment.author_id !== req.user.uid) {
      return res.status(403).json({ success: false, error: "You can only delete your own comments" });
    }

    await query(`DELETE FROM feed_comments WHERE id = $1`, [req.params.commentId]);
    await query(`UPDATE feed_posts SET comments_count = comments_count - 1 WHERE id = $1`, [comment.post_id]);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not delete comment" });
  }
});

router.post("/posts/:id/like", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      `WITH inserted AS (
         INSERT INTO feed_post_likes (post_id, user_id)
         SELECT id, $2 FROM feed_posts WHERE id = $1
         ON CONFLICT (post_id, user_id) DO NOTHING
         RETURNING post_id
       ),
       updated AS (
         UPDATE feed_posts
         SET likes_count = likes_count + 1
         WHERE id = $1 AND EXISTS (SELECT 1 FROM inserted)
         RETURNING likes_count
       )
       SELECT COALESCE((SELECT likes_count FROM updated), post.likes_count) AS likes_count,
              TRUE AS liked
       FROM feed_posts AS post
       WHERE post.id = $1`,
      [req.params.id, req.user.uid]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: "Post not found" });
    res.status(201).json({ success: true, liked: result.rows[0].liked, likesCount: result.rows[0].likes_count });
  } catch (error) {
    console.error("Error liking feed post:", error);
    res.status(500).json({ success: false, error: "Could not like post" });
  }
});

router.delete("/posts/:id/like", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      `WITH deleted AS (
         DELETE FROM feed_post_likes WHERE post_id = $1 AND user_id = $2
         RETURNING post_id
       ),
       updated AS (
         UPDATE feed_posts
         SET likes_count = GREATEST(likes_count - 1, 0)
         WHERE id = $1 AND EXISTS (SELECT 1 FROM deleted)
         RETURNING likes_count
       )
       SELECT COALESCE((SELECT likes_count FROM updated), post.likes_count) AS likes_count
       FROM feed_posts AS post
       WHERE post.id = $1`,
      [req.params.id, req.user.uid]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: "Post not found" });
    res.json({ success: true, liked: false, likesCount: result.rows[0].likes_count });
  } catch (error) {
    console.error("Error removing feed post like:", error);
    res.status(500).json({ success: false, error: "Could not remove like" });
  }
});

router.post("/comments/:commentId/like", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      `WITH inserted AS (
         INSERT INTO feed_comment_likes (comment_id, user_id)
         SELECT id, $2 FROM feed_comments WHERE id = $1
         ON CONFLICT (comment_id, user_id) DO NOTHING
         RETURNING comment_id
       ),
       updated AS (
         UPDATE feed_comments
         SET likes_count = likes_count + 1
         WHERE id = $1 AND EXISTS (SELECT 1 FROM inserted)
         RETURNING likes_count
       )
       SELECT COALESCE((SELECT likes_count FROM updated), comment.likes_count) AS likes_count,
              TRUE AS liked
       FROM feed_comments AS comment
       WHERE comment.id = $1`,
      [req.params.commentId, req.user.uid]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: "Comment not found" });
    res.status(201).json({ success: true, liked: result.rows[0].liked, likesCount: result.rows[0].likes_count });
  } catch (error) {
    console.error("Error liking feed comment:", error);
    res.status(500).json({ success: false, error: "Could not like comment" });
  }
});

router.delete("/comments/:commentId/like", authenticateFirebaseUser, async (req, res) => {
  try {
    const result = await query(
      `WITH deleted AS (
         DELETE FROM feed_comment_likes WHERE comment_id = $1 AND user_id = $2
         RETURNING comment_id
       ),
       updated AS (
         UPDATE feed_comments
         SET likes_count = GREATEST(likes_count - 1, 0)
         WHERE id = $1 AND EXISTS (SELECT 1 FROM deleted)
         RETURNING likes_count
       )
       SELECT COALESCE((SELECT likes_count FROM updated), comment.likes_count) AS likes_count
       FROM feed_comments AS comment
       WHERE comment.id = $1`,
      [req.params.commentId, req.user.uid]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: "Comment not found" });
    res.json({ success: true, liked: false, likesCount: result.rows[0].likes_count });
  } catch (error) {
    console.error("Error removing feed comment like:", error);
    res.status(500).json({ success: false, error: "Could not remove comment like" });
  }
});

router.delete("/posts/:id", authenticateFirebaseUser, async (req, res) => {
  try {
    const checkResult = await query(`SELECT author_id, type, image_url, cloudinary_public_id FROM feed_posts WHERE id = $1`, [req.params.id]);
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Post not found" });
    }

    const post = checkResult.rows[0];
    if (post.author_id !== req.user.uid) {
      return res.status(403).json({ success: false, error: "You can only delete your own posts" });
    }

    if (post.image_url || post.cloudinary_public_id) {
      await deleteCloudinaryAsset({
        publicId: post.cloudinary_public_id,
        resourceType: post.type === "video" ? "video" : "image",
        url: post.image_url,
      }).catch(err => console.error("Cloudinary delete error:", err));
    }

    await query(`DELETE FROM feed_posts WHERE id = $1`, [req.params.id]);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not delete post" });
  }
});

router.post("/posts/:id/report", authenticateFirebaseUser, async (req, res) => {
  try {
    const reportType = req.body?.reportType || req.body?.category || "Inappropriate content";
    const details = req.body?.details || req.body?.message || "Reported a post in the UniHelp Feed.";

    const id = crypto.randomUUID();
    await query(
      `INSERT INTO reports (id, user_id, display_name, email, report_type, title, description, attachments, target_type, target_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '[]'::jsonb, 'feed_post', $8, 'pending')`,
      [
        id,
        req.user.uid,
        req.user.name || req.user.displayName || "Student",
        req.user.email || "",
        reportType,
        `Feed post report: ${req.params.id}`,
        details,
        req.params.id,
      ]
    );

    res.status(201).json({ success: true, message: "Report submitted successfully" });
  } catch (error) {
    res.status(500).json({ success: false, error: "Could not submit report" });
  }
});

export { validateFeedPostPayload };
export default router;
