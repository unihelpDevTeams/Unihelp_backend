import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import authRoutes from "./routes/auth.js";
import contactRoutes from "./routes/contact.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import { errorHandler } from "./middleware/errorHandler.js";
import reportRoutes from "./routes/report.js";
import notificationRoutes, {
  cleanupExpiredNotifications,
  sendStudyReminderNotifications,
} from "./routes/notifications.js";
import mediaCleanupRoutes, { cleanupExpiredGroupPosts } from "./routes/mediaCleanup.js";
import { cleanupExpiredGroupSchedules } from "./services/groupScheduleCleanup.js";
import { cleanupExpiredAssignments } from "./services/assignmentCleanup.js";
import aiRoutes from "./routes/aiRoutes.js";
import aiToolsRoutes from "./routes/aiTools.js";
import suggestionsRoutes from "./routes/suggestions.js";
import voiceRoutes from "./routes/voice.js";
import formulasRoutes from "./routes/formulasRoutes.js";
import challengeQuestionRoutes from "./routes/challengeQuestionRoutes.js";
import hostelsRoutes from "./routes/hostelsRoutes.js";
import marketplaceRoutes from "./routes/marketplaceRoutes.js";
import storiesRoutes from "./routes/storiesRoutes.js";
import uploadsRoutes from "./routes/uploads.js";
import resourcesRoutes from "./routes/resources.js";
import chatRoutes from "./routes/chat.js";
import offlineLibraryRoutes from "./routes/offlineLibrary.js";
import cgpaRoutes from "./routes/cgpa.js";
import gpaRoutes from "./routes/gpa.js";
import academicTrackerRoutes from "./routes/academicTracker.js";
import subscriptionRoutes from "./routes/subscriptionRoutes.js";
import streakRoutes from "./routes/streakRoutes.js";
import migrationRoutes from "./routes/migration.js";
import usersRoutes from "./routes/users.js";
import stickerRoutes from "./routes/stickerRoutes.js";
import pastQuestionsRoutes from "./routes/pastQuestionsRoutes.js";
import revenueRoutes from "./routes/revenue.js";
import partnerRoutes from "./routes/partners.js";
import feedRoutes from "./routes/feedRoutes.js";
import tasksRoutes from "./routes/tasks.js";
import friendshipsRoutes from "./routes/friendships.js";
import cbtRoutes from "./routes/CBT.js";
import { initializeDatabase } from "./db/init.js";
import { query } from "./db/pool.js";
import { createServer } from "http";
import { Server } from "socket.io";
import { sendBirthdayGreetingNotifications } from "./utils/birthdayNotifications.js";
import { cleanupExpiredMediaAttachments } from "./services/mediaCleanupWorker.js";
import verificationRoutes from "./routes/verificationRoutes.js";

dotenv.config();

const app = express();
const httpServer = createServer(app);

/* =========================================================
   MIDDLEWARE
========================================================= */

const allowedOrigins = [
  process.env.CLIENT_URL,
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
  "https://unihelp-testing.vercel.app",
  "https://unihelp-testing.vercel.app/",
  "https://myunihelp.com.ng",
  "https://www.myunihelp.com.ng",
  "http://myunihelp.com.ng",
].filter(Boolean);

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  try {
    const { hostname } = new URL(origin);
    if (
      hostname === "myunihelp.com.ng" ||
      hostname.endsWith(".myunihelp.com.ng") ||
      hostname.endsWith(".vercel.app") ||
      hostname === "localhost" ||
      hostname === "127.0.0.1"
    ) {
      return true;
    }
  } catch {
    // ignore parse error
  }
  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      callback(null, true);
      return;
    }

    callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
};

const io = new Server(httpServer, {
  cors: corsOptions,
});

app.set("io", io);

// =========================================================
// WEBSOCKET (SOCKET.IO) LOGIC
// =========================================================
io.on("connection", (socket) => {
  console.log("⚡ A user connected via WebSockets:", socket.id);

  // 1. Join a personal room (so they can receive private notifications/messages)
  socket.on("join_user_room", (userId) => {
    if (userId) {
      socket.join(`user_${userId}`);
      console.log(`User ${userId} joined personal room`);
    }
  });

  // 2. Join a specific conversation room (for chat)
  socket.on("join_conversation", (conversationId) => {
    if (conversationId) {
      socket.join(`conv_${conversationId}`);
      console.log(`Socket ${socket.id} joined conversation ${conversationId}`);
    }
  });

  // 3. Typing Indicator (Bypasses Firebase entirely!)
  socket.on("typing", ({ conversationId, userId, isTyping, name }) => {
    // Broadcast to everyone in the conversation EXCEPT the person typing
    socket.to(`conv_${conversationId}`).emit("typing_update", {
      conversationId,
      userId,
      isTyping,
      name,
    });
  });

  socket.on("disconnect", () => {
    console.log("🔴 User disconnected:", socket.id);
  });
});

app.use(cors(corsOptions));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use("/api/payments", paymentRoutes);
app.use("/api/subscriptions", subscriptionRoutes);
app.use("/api/streak", streakRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/suggestions", suggestionsRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/media-cleanup", mediaCleanupRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/ai", aiToolsRoutes);
app.use("/api/voice", voiceRoutes);
app.use("/api/feed", feedRoutes);
app.use("/api/formulas", formulasRoutes);
app.use("/api/challenge-questions", challengeQuestionRoutes);
app.use("/api/cbt", cbtRoutes);
app.use("/api/uploads", uploadsRoutes);
app.use("/api/resources", resourcesRoutes);
app.use("/api/hostels", hostelsRoutes);
app.use("/api/marketplace", marketplaceRoutes);
app.use("/api/stories", storiesRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/offline-library", offlineLibraryRoutes);
app.use("/api/cgpa", cgpaRoutes);
app.use("/api/gpa", gpaRoutes);
app.use("/api/academic-tracker", academicTrackerRoutes);
app.use("/api/migration-status", migrationRoutes);
app.use("/api/users", usersRoutes);
app.use("/api/stickers", stickerRoutes);
app.use("/api/past-questions", pastQuestionsRoutes);
app.use("/api/revenue", revenueRoutes);
app.use("/api/partners", partnerRoutes);
app.use("/api/tasks", tasksRoutes);
app.use("/api/friendships", friendshipsRoutes);
app.use("/api/verification", verificationRoutes);
console.log("Formulas route loaded successfully");
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Backend is running 🚀",
  });
});

app.get("/api/health", (req, res) => {
  const storageConfigured = Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET_NAME &&
      process.env.R2_PUBLIC_URL
  );

  const retentionConfig = {
    mediaRetentionDays: Number(process.env.MEDIA_RETENTION_DAYS || 7),
    mediaMaxUndeliveredDays: Number(process.env.MEDIA_MAX_UNDELIVERED_DAYS || 30),
  };

  return res.status(200).json({
    success: true,
    service: "unihelp-backend",
    storage: storageConfigured ? "r2-configured" : "r2-missing-config",
    storageProvider: "cloudflare-r2",
    mediaRetention: retentionConfig,
  });
});

app.use(errorHandler);

app.use((err, req, res, next) => {
  console.log(err);

  res.status(500).json({
    success: false,
    error: err.message || "Server Error",
  });
});

const PORT = process.env.PORT || 5000;

let reminderSchedulerStarted = false;
let reminderJobInFlight = false;
let supportCleanupStarted = false;
let notificationCleanupStarted = false;
let birthdayGreetingSchedulerStarted = false;
let groupPostCleanupStarted = false;
let mediaRetentionCleanupStarted = false;
let groupScheduleCleanupStarted = false;
let assignmentCleanupStarted = false;

const startReminderScheduler = () => {
  if (reminderSchedulerStarted) {
    return;
  }

  reminderSchedulerStarted = true;

  const runReminderJob = async () => {
    if (reminderJobInFlight) {
      console.log("[reminder] skipped - previous reminder job still running");
      return;
    }

    reminderJobInFlight = true;

    try {
      const result = await sendStudyReminderNotifications();
      if (result?.success !== false) {
        console.log("[reminder] processed", {
          sent: result?.sent ?? 0,
          recipients: result?.recipients ?? 0,
          skipped: result?.skipped ?? 0,
        });
      }
    } catch (error) {
      console.error("Reminder scheduler failed:", error);
    } finally {
      reminderJobInFlight = false;
    }
  };

  runReminderJob();
    setInterval(() => {
      runReminderJob();
    }, 15 * 60 * 1000);
  };

const startSupportCleanupScheduler = () => {
  if (supportCleanupStarted || !process.env.DATABASE_URL) {
    return;
  }

  supportCleanupStarted = true;

  const runSupportCleanup = async () => {
    try {
      const [reportsResult, suggestionsResult] = await Promise.all([
        query(`
        DELETE FROM reports
        WHERE viewed_at IS NOT NULL AND viewed_at <= NOW() - INTERVAL '3 days';
        `),
        query(`
        DELETE FROM suggestions
        WHERE status = 'closed' AND updated_at <= NOW() - INTERVAL '24 hours';
        `),
      ]);
      console.log("[support-cleanup] removed expired viewed reports and closed suggestions", {
        rowsAffected: (reportsResult?.rowCount || 0) + (suggestionsResult?.rowCount || 0),
      });
    } catch (error) {
      console.error("Support cleanup failed:", error);
    }
  };

  runSupportCleanup();
  setInterval(runSupportCleanup, 60 * 60 * 1000);
};

const startNotificationCleanupScheduler = () => {
  if (notificationCleanupStarted) {
    return;
  }

  notificationCleanupStarted = true;

  const runNotificationCleanup = async () => {
    try {
      const result = await cleanupExpiredNotifications();
      console.log("[notification-cleanup] removed expired notifications", result);
    } catch (error) {
      console.error("Notification cleanup scheduler failed:", error);
    }
  };

  runNotificationCleanup();
  setInterval(runNotificationCleanup, 60 * 60 * 1000);
};

const startBirthdayGreetingScheduler = () => {
  if (birthdayGreetingSchedulerStarted || !process.env.DATABASE_URL) {
    return;
  }

  birthdayGreetingSchedulerStarted = true;
  let jobInFlight = false;

  const runBirthdayGreetingJob = async () => {
    if (jobInFlight) return;
    jobInFlight = true;
    try {
      const result = await sendBirthdayGreetingNotifications();
      if (result.birthdays > 0 || result.failed > 0) {
        console.log("[birthday] processed", result);
      }
    } catch (error) {
      console.error("Birthday greeting scheduler failed:", error);
    } finally {
      jobInFlight = false;
    }
  };

  runBirthdayGreetingJob();
  setInterval(runBirthdayGreetingJob, 15 * 60 * 1000);
};

const startGroupPostCleanupScheduler = () => {
  if (groupPostCleanupStarted) return;
  groupPostCleanupStarted = true;

  const run = async () => {
    try {
      const result = await cleanupExpiredGroupPosts();
      if (result.removed) console.log("[group-post-cleanup] removed expired posts", result);
    } catch (error) {
      console.error("[group-post-cleanup] failed", error?.message || error);
    }
  };

  run();
  setInterval(run, 60 * 60 * 1000);
};

const startMediaRetentionCleanupScheduler = () => {
  if (mediaRetentionCleanupStarted) return;
  mediaRetentionCleanupStarted = true;

  const run = async () => {
    try {
      const result = await cleanupExpiredMediaAttachments({ dryRun: process.env.MEDIA_CLEANUP_DRY_RUN !== 'false' });
      if (result?.deleted || result?.scanned) {
        console.log("[media-retention-cleanup] processed", result);
      }
    } catch (error) {
      console.error("[media-retention-cleanup] failed", error?.message || error);
    }
  };

  run();
  setInterval(run, 60 * 60 * 1000);
};

const startGroupScheduleCleanupScheduler = () => {
  if (groupScheduleCleanupStarted) return;
  groupScheduleCleanupStarted = true;

  const run = async () => {
    try {
      const result = await cleanupExpiredGroupSchedules();
      if (result.removed) console.log("[group-schedule-cleanup] removed expired schedules", result);
    } catch (error) {
      console.error("[group-schedule-cleanup] failed", error?.message || error);
    }
  };

  run();
  setInterval(run, 15 * 60 * 1000);
};

const startAssignmentCleanupScheduler = () => {
  if (assignmentCleanupStarted) return;
  assignmentCleanupStarted = true;
  const run = async () => {
    try {
      const result = await cleanupExpiredAssignments();
      if (result.removed || result.scanned) console.log('[assignment-cleanup] processed', result);
    } catch (error) {
      console.error('[assignment-cleanup] failed', error?.message || error);
    }
  };
  run();
  setInterval(run, 60 * 60 * 1000);
};
  
  // Initialize database if DATABASE_URL is configured
  if (process.env.DATABASE_URL) {
    try {
      await initializeDatabase();
      console.log("✅ Database initialized successfully");
    } catch (dbError) {
      console.warn("⚠️ Database initialization failed:", dbError.message);
      console.warn("PostgreSQL-backed routes (hostels, marketplace, stories) will not work");
    }
  } else {
    console.warn("⚠️ DATABASE_URL not configured. PostgreSQL-backed routes will not work without it.");
  }

  httpServer.listen(PORT, () => {
    console.log(
      `🚀 Server running on port ${PORT}`
    );
    startReminderScheduler();
    startSupportCleanupScheduler();
    startNotificationCleanupScheduler();
    startBirthdayGreetingScheduler();
    startGroupPostCleanupScheduler();
    startMediaRetentionCleanupScheduler();
    startGroupScheduleCleanupScheduler();
    startAssignmentCleanupScheduler();
  });
