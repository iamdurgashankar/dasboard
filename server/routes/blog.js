/**
 * Blog & Omnichannel Editorial Studio Router
 * Handles Blog articles, Instagram & Facebook auto-population, Meta Graph / Webhook
 * publishing, and daily.dev omnichannel content automation.
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import express from "express";
import db from "../db.js";
import {
  sendJsonResponse,
  requireAuth,
  requireMutatingAuth,
  requireMutatingAdmin,
  normalizeRole,
  createNotification,
} from "../utils.js";
import {
  generateBlogReelVideo,
  extractReelInsights,
  REELS_DIR,
} from "../reelGenerator.js";
import { sendDailyPublishingApprovalEmail } from "../mailer.js";

const router = express.Router();

const listPaths = ["/list", "/list.php"];
const createPaths = ["/create", "/create.php"];
const syncPaths = ["/sync", "/sync.php"];
const updatePaths = ["/update", "/update.php"];
const deletePaths = ["/delete", "/delete.php"];
const configPaths = ["/config", "/config.php"];
const automationStatusPaths = ["/automation/status", "/automation/status.php"];
const automationConfigPaths = ["/automation/config", "/automation/config.php"];
const automationRunPaths = ["/automation/run", "/automation/run.php"];

// Social Studio & Omnichannel Automation paths
const socialListPaths = ["/social/list", "/social/list.php"];
const socialSavePaths = ["/social/save", "/social/save.php"];
const socialDeletePaths = ["/social/delete", "/social/delete.php"];
const socialPublishPaths = ["/social/publish", "/social/publish.php"];
const socialPopulateAllPaths = ["/social/populate-all", "/social/populate-all.php"];
const socialConfigPaths = ["/social/config", "/social/config.php"];
const socialOAuthUrlPaths = ["/social/oauth/url", "/social/oauth/url.php"];
const socialOAuthCallbackPaths = ["/social/oauth/callback", "/social/oauth/callback.php"];
const socialDiscoverPaths = ["/social/discover", "/social/discover.php"];
const socialSelectPagePaths = ["/social/select-page", "/social/select-page.php"];
const socialVerifyPaths = ["/social/verify", "/social/verify.php"];
const socialDisconnectPaths = ["/social/disconnect", "/social/disconnect.php"];
const reelsGeneratePaths = ["/reels/generate", "/reels/generate.php"];
const deduplicatePaths = ["/deduplicate", "/deduplicate.php"];
const socialApprovalStatusPaths = ["/social/approval/status", "/social/approval/status.php"];
const socialApprovalApprovePaths = ["/social/approval/approve", "/social/approval/approve.php"];
const socialApprovalEmailPaths = ["/social/approval/send-email", "/social/approval/send-email.php"];

const WORKER_ID = `pid-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
const localActiveLocks = new Set();

const OAUTH_STATE_SECRET =
  process.env.SESSION_SECRET ||
  process.env.JWT_SECRET ||
  "devinquire-meta-oauth-state-secret-2026";

function createOAuthState(data = {}) {
  const payload = {
    ...data,
    nonce: crypto.randomBytes(8).toString("hex"),
    exp: Date.now() + 20 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", OAUTH_STATE_SECRET)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyOAuthState(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  try {
    const [encoded, sig] = token.split(".");
    if (!encoded || !sig) return null;
    const expected = crypto
      .createHmac("sha256", OAUTH_STATE_SECRET)
      .update(encoded)
      .digest("base64url");
    if (sig !== expected) return null;
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || (parsed.exp && Date.now() > parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULT_AUTOMATION_CONFIG = {
  enabled: true,
  intervalMinutes: 1440,
  autoPublish: true,
  maxPerRun: 10,
  maxDailyBlogs: 10,
  categoryOverride: "Auto",
  autoPopulateSocial: true,
  dailyQuota10Applied: true,
  lastRunAt: null,
  lastImportedCount: 0,
  lastSkippedCount: 0,
  lastSocialCount: 0,
  lastError: null,
};

const DEFAULT_SOCIAL_CONFIG = {
  autoPopulateInstagram: true,
  autoPopulateFacebook: true,
  autoPopulateInstagramReels: true,
  autoPopulateFacebookReels: true,
  autoPopulateThreads: true,
  socialPublishFormat: "images_and_reels",
  autoSyncOnBlogUpdate: true,
  autoPopulateDailyDev: true,
  autoPublishOnBlogPublish: true,
  instagramHandle: "@devinquire",
  facebookPageName: "DevInquire",
  threadsHandle: "@devinquire",
  defaultHashtags: ["DevInquire", "SoftwareEngineering", "TechInsights"],
  ctaTemplate: "Read the full engineering breakdown:",
  defaultSocialImageUrl:
    process.env.DEFAULT_SOCIAL_IMAGE_URL ||
    "https://images.unsplash.com/photo-1555066931-4365d14bab8c?auto=format&fit=crop&w=1080&q=80",
  metaAppId: process.env.META_APP_ID || "",
  metaAppSecret: process.env.META_APP_SECRET || "",
  metaConfigId: process.env.META_LOGIN_CONFIG_ID || "",
  oauthScopeMode: "instagram_and_facebook",
  includeBusinessManagement: false,
  instagramAccountId: process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID || "",
  instagramAccessToken: process.env.INSTAGRAM_ACCESS_TOKEN || "",
  facebookPageId: process.env.FACEBOOK_PAGE_ID || "",
  facebookAccessToken: process.env.FACEBOOK_PAGE_ACCESS_TOKEN || "",
  threadsUserId: process.env.THREADS_USER_ID || "",
  threadsAccessToken: process.env.THREADS_ACCESS_TOKEN || "",
  webhookUrl: process.env.SOCIAL_AUTOMATION_WEBHOOK_URL || "",
  connectedPages: [],
  connectedAt: null,
  lastVerifiedAt: null,
  socialMinIntervalMinutes: 120,
  maxDailySocialPosts: 10,
  dailyQuota10Applied: true,
  requireDailyApproval: true,
  approvalEmail: process.env.ADMIN_ALERT_EMAIL || process.env.ADMIN_EMAIL || "admin@devinquire.com",
  dailyApprovalSendHourIst: 9,
  approvedDayKey: null,
  approvedAt: null,
  approvedBy: null,
  lastApprovalEmailDayKey: null,
  lastApprovalEmailSentAt: null,
  lastApprovalEmailError: null,
  approvalWorkflow1Applied: true,
  facebookCooldownUntil: null,
  instagramCooldownUntil: null,
  threadsCooldownUntil: null,
  lastFacebookPublishedAt: null,
  lastInstagramPublishedAt: null,
  lastThreadsPublishedAt: null,
  lastFacebookKind: "image",
  lastInstagramKind: "image",
  lastSyncAt: null,
  lastSyncedCount: 0,
  lastDispatchError: null,
};

function isMetaRateLimitError(msg = "", code = null) {
  if ([4, 9, 17, 32, 368, 613].includes(Number(code))) return true;
  return /too many actions|rate limit|going too fast|limit reached|temporarily blocked|misusing this feature|spam/i.test(
    String(msg || "")
  );
}

const VALID_SOCIAL_PLATFORMS = new Set([
  "instagram",
  "facebook",
  "instagram_reel",
  "facebook_reel",
  "threads",
]);

function isInstagramFamily(plt = "") {
  return plt === "instagram" || plt === "instagram_reel";
}

function isFacebookFamily(plt = "") {
  return plt === "facebook" || plt === "facebook_reel";
}

function isThreadsFamily(plt = "") {
  return plt === "threads";
}

function isReelPlatform(plt = "") {
  return plt === "instagram_reel" || plt === "facebook_reel";
}

function createDailyApprovalToken(dayKey) {
  return crypto
    .createHmac("sha256", OAUTH_STATE_SECRET)
    .update(`daily-publish-approval:${dayKey}`)
    .digest("base64url");
}

function verifyDailyApprovalToken(dayKey, token) {
  if (!dayKey || !token) return false;
  const expected = createDailyApprovalToken(String(dayKey));
  return String(token) === expected;
}

function isDailyPublishApproved(socialCfg = {}) {
  if (socialCfg.requireDailyApproval === false) return true;
  return String(socialCfg.approvedDayKey || "") === getIstDayKey();
}

// Calendar-day key in Asia/Kolkata (UTC+05:30) for consistent daily 10/platform quotas
function getIstDayKey(dateInput = Date.now()) {
  const ms =
    dateInput instanceof Date
      ? dateInput.getTime()
      : typeof dateInput === "number"
      ? dateInput
      : new Date(dateInput).getTime();
  if (!Number.isFinite(ms)) return "";
  const ist = new Date(ms + 330 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

async function countPublishedSocialToday(family) {
  try {
    const todayKey = getIstDayKey();
    const res = await db.query(
      "SELECT id, platform, status, payload, updated_at FROM social_posts ORDER BY id DESC LIMIT 400"
    );
    let count = 0;
    for (const r of res.rows || []) {
      if (r.status !== "published") continue;
      const inFam =
        family === "instagram"
          ? isInstagramFamily(r.platform)
          : family === "threads"
          ? isThreadsFamily(r.platform)
          : isFacebookFamily(r.platform);
      if (!inFam) continue;
      const parsed = parseSocialRow(r);
      const ts = parsed.publishedAt || r.updated_at || parsed.updatedAt;
      if (ts && getIstDayKey(ts) === todayKey) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

async function countBlogsCreatedToday() {
  try {
    const todayKey = getIstDayKey();
    const res = await db.query("SELECT id, created_at FROM blog_posts ORDER BY id DESC LIMIT 100");
    let count = 0;
    for (const r of res.rows || []) {
      if (r.created_at && getIstDayKey(r.created_at) === todayKey) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function getSiblingFormatPlatform(plt = "") {
  if (plt === "instagram") return "instagram_reel";
  if (plt === "instagram_reel") return "instagram";
  if (plt === "facebook") return "facebook_reel";
  if (plt === "facebook_reel") return "facebook";
  return null;
}

// Deterministically split blogs so Blog/Image Posts and 9:16 Reels always showcase DIFFERENT articles
function shouldBlogBeReel(blog = {}) {
  const numId = Number(blog?.id);
  if (Number.isFinite(numId) && numId > 0) {
    return numId % 2 !== 0;
  }
  const key = String(blog?.slug || blog?.title || "");
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return hash % 2 !== 0;
}

function formatPlatformLabel(plt = "") {
  if (plt === "instagram_reel") return "Instagram Reels";
  if (plt === "facebook_reel") return "Facebook Reels";
  if (plt === "instagram") return "Instagram";
  if (plt === "threads") return "Threads";
  return "Facebook";
}

function getReelSafeKeyFromBlog(blog = {}) {
  return String(blog.id || blog.slug || `custom-${Date.now()}`)
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .slice(0, 80);
}

async function ensureReelBufferForSocialPost(socialPost = {}) {
  // Check existing file in REELS_DIR first
  if (socialPost.videoUrl && socialPost.videoUrl.includes("/api/public/reels/")) {
    const fname = path.basename(socialPost.videoUrl.split("?")[0]);
    const candidate = path.join(REELS_DIR, fname);
    if (fs.existsSync(candidate) && fs.statSync(candidate).size > 10000) {
      return { mp4Path: candidate, mp4Filename: fname, buffer: fs.readFileSync(candidate) };
    }
  }

  let blogSource = null;
  if (socialPost.blogId) {
    const bRes = await db
      .query("SELECT * FROM blog_posts WHERE id = $1 LIMIT 1", [socialPost.blogId])
      .catch(() => ({ rows: [] }));
    blogSource = bRes.rows?.[0] || null;
  }

  const rendered = await generateBlogReelVideo(
    blogSource || {
      id: socialPost.blogId || socialPost.id || `reel-${Date.now()}`,
      slug: socialPost.blogSlug || "",
      title: socialPost.title || "Engineering Insight",
      excerpt: socialPost.excerpt || socialPost.caption || "",
      content: socialPost.caption || "",
      category: socialPost.category || "Engineering",
      tags: socialPost.hashtags || [],
      featured_image: socialPost.imageUrl || "",
    },
    { handle: socialPost.accountHandle?.startsWith("@") ? socialPost.accountHandle : "@devinquire" }
  );

  return {
    mp4Path: rendered.mp4Path,
    mp4Filename: rendered.mp4Filename,
    buffer: fs.readFileSync(rendered.mp4Path),
  };
}

function slugifyText(text) {
  return String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

function stripMarkdown(md) {
  return String(md || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeHashtag(tag) {
  const cleaned = String(tag || "")
    .trim()
    .replace(/^#+/, "")
    .replace(/[^a-zA-Z0-9_]/g, "");
  return cleaned || null;
}

function buildHashtags(blogTags = [], category = "", defaultHashtags = []) {
  const seen = new Set();
  const result = [];
  const pushTag = (raw) => {
    const clean = normalizeHashtag(raw);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(clean);
  };

  if (category) pushTag(category);
  (Array.isArray(blogTags) ? blogTags : []).forEach(pushTag);
  (Array.isArray(defaultHashtags) ? defaultHashtags : []).forEach(pushTag);

  return result.slice(0, 10);
}

export async function ensureSocialPostsTable() {
  await db
    .query(`
      CREATE TABLE IF NOT EXISTS social_posts (
        id SERIAL PRIMARY KEY,
        blog_id INT DEFAULT NULL,
        platform VARCHAR(50) NOT NULL,
        title VARCHAR(255) NOT NULL,
        caption TEXT,
        status VARCHAR(50) DEFAULT 'draft',
        payload TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    .catch(() => {});
}

async function loadSocialConfig() {
  const fallback = {
    ...DEFAULT_SOCIAL_CONFIG,
    ...(db.getSettings("social_config") || {}),
  };
  try {
    const res = await db.query(
      "SELECT setting_value FROM system_settings WHERE setting_key = $1 LIMIT 1",
      ["social_config"]
    );
    const row = res.rows?.[0];
    if (row && row.setting_value) {
      const parsed =
        typeof row.setting_value === "string"
          ? JSON.parse(row.setting_value)
          : row.setting_value;
      const merged = {
        ...DEFAULT_SOCIAL_CONFIG,
        ...fallback,
        ...(parsed || {}),
      };
      db.updateSettings("social_config", merged);
      return merged;
    }
  } catch {
    // fallback to embedded settings
  }
  return fallback;
}

async function saveSocialConfig(patch = {}) {
  const current = await loadSocialConfig();
  const merged = {
    ...DEFAULT_SOCIAL_CONFIG,
    ...current,
    ...(patch || {}),
  };
  db.updateSettings("social_config", merged);
  const jsonStr = JSON.stringify(merged);
  try {
    const check = await db.query(
      "SELECT setting_key FROM system_settings WHERE setting_key = $1 LIMIT 1",
      ["social_config"]
    );
    if (check.rows && check.rows.length > 0) {
      await db.query(
        "UPDATE system_settings SET setting_value = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE setting_key = $2",
        [jsonStr, "social_config"]
      );
    } else {
      await db.query(
        "INSERT INTO system_settings (setting_key, setting_value) VALUES ($1, $2::jsonb)",
        ["social_config", jsonStr]
      );
    }
  } catch {
    // db.updateSettings already persisted to fallback store
  }
  return merged;
}

async function loadAutomationConfig() {
  const fallback = {
    ...DEFAULT_AUTOMATION_CONFIG,
    ...(db.getSettings("blog_automation") || {}),
  };
  try {
    const res = await db.query(
      "SELECT setting_value FROM system_settings WHERE setting_key = $1 LIMIT 1",
      ["blog_automation"]
    );
    const row = res.rows?.[0];
    if (row && row.setting_value) {
      const parsed =
        typeof row.setting_value === "string"
          ? JSON.parse(row.setting_value)
          : row.setting_value;
      const merged = {
        ...DEFAULT_AUTOMATION_CONFIG,
        ...fallback,
        ...(parsed || {}),
      };
      db.updateSettings("blog_automation", merged);
      return merged;
    }
  } catch {
    // fallback
  }
  return fallback;
}

async function saveAutomationConfig(patch = {}) {
  const current = await loadAutomationConfig();
  const merged = {
    ...DEFAULT_AUTOMATION_CONFIG,
    ...current,
    ...(patch || {}),
  };
  db.updateSettings("blog_automation", merged);
  const jsonStr = JSON.stringify(merged);
  try {
    const check = await db.query(
      "SELECT setting_key FROM system_settings WHERE setting_key = $1 LIMIT 1",
      ["blog_automation"]
    );
    if (check.rows && check.rows.length > 0) {
      await db.query(
        "UPDATE system_settings SET setting_value = $1::jsonb, updated_at = CURRENT_TIMESTAMP WHERE setting_key = $2",
        [jsonStr, "blog_automation"]
      );
    } else {
      await db.query(
        "INSERT INTO system_settings (setting_key, setting_value) VALUES ($1, $2::jsonb)",
        ["blog_automation", jsonStr]
      );
    }
  } catch {
    // fallback already saved
  }
  return merged;
}

async function ensureLocksTable() {
  await db
    .query(`
      CREATE TABLE IF NOT EXISTS automation_locks (
        lock_name VARCHAR(120) PRIMARY KEY,
        locked_until BIGINT NOT NULL,
        owner VARCHAR(100) NOT NULL
      )
    `)
    .catch(() => {});
}

async function acquireDistributedLock(lockName, ttlMs = 120000) {
  const cleanKey = String(lockName || "").slice(0, 118);
  if (!cleanKey) return false;
  if (localActiveLocks.has(cleanKey)) return false;
  localActiveLocks.add(cleanKey);

  try {
    await ensureLocksTable();
    const now = Date.now();
    await db
      .query(
        "DELETE FROM automation_locks WHERE lock_name = $1 AND locked_until < $2",
        [cleanKey, now]
      )
      .catch(() => {});

    await db.query(
      "INSERT INTO automation_locks (lock_name, locked_until, owner) VALUES ($1, $2, $3)",
      [cleanKey, now + ttlMs, WORKER_ID]
    );
    return true;
  } catch {
    localActiveLocks.delete(cleanKey);
    return false;
  }
}

async function releaseDistributedLock(lockName) {
  const cleanKey = String(lockName || "").slice(0, 118);
  localActiveLocks.delete(cleanKey);
  if (!cleanKey) return;
  await db
    .query("DELETE FROM automation_locks WHERE lock_name = $1", [cleanKey])
    .catch(() => {});
}

async function deduplicateEditorialTables() {
  await ensureSocialPostsTable();
  let removedBlogs = 0;
  let removedSocial = 0;

  // 1. Deduplicate blog_posts by normalized slug / title (keep earliest ID)
  const blogRes = await db.query(
    "SELECT id, title, slug, status, created_at FROM blog_posts ORDER BY id ASC"
  );
  const blogs = blogRes.rows || [];
  const seenSlugs = new Map();
  const seenTitles = new Map();

  for (const row of blogs) {
    const cleanTitle = String(row.title || "").trim();
    const resolvedSlug = slugifyText(row.slug || cleanTitle) || `post-${row.id}`;
    if (!row.slug && resolvedSlug) {
      await db
        .query("UPDATE blog_posts SET slug = $1 WHERE id = $2", [resolvedSlug, row.id])
        .catch(() => {});
    }

    const slugKey = resolvedSlug.toLowerCase();
    const titleKey = cleanTitle.toLowerCase();
    const keepId = seenSlugs.get(slugKey) || (titleKey ? seenTitles.get(titleKey) : null);

    if (keepId && Number(keepId) !== Number(row.id)) {
      await db
        .query("DELETE FROM social_posts WHERE blog_id = $1", [row.id])
        .catch(() => {});
      await db
        .query("DELETE FROM blog_posts WHERE id = $1", [row.id])
        .catch(() => {});
      removedBlogs += 1;
    } else {
      seenSlugs.set(slugKey, row.id);
      if (titleKey) seenTitles.set(titleKey, row.id);
    }
  }

  // 2. Deduplicate social_posts by (platform + blog_id) and (platform + normalized title)
  const socialRes = await db.query(
    "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts ORDER BY id ASC"
  );
  const allSocial = (socialRes.rows || []).map((r) => ({
    raw: r,
    parsed: parseSocialRow(r),
  }));

  const bestByKey = new Map();
  const toDeleteSocialIds = new Set();

  for (const item of allSocial) {
    const plt = String(item.parsed.platform || "instagram").toLowerCase();
    const titleNorm = slugifyText(item.parsed.title || "");
    const keys = [];
    if (item.raw.blog_id !== null && item.raw.blog_id !== undefined) {
      keys.push(`blog:${plt}:${item.raw.blog_id}`);
    }
    if (titleNorm) {
      keys.push(`title:${plt}:${titleNorm}`);
    }
    if (keys.length === 0) continue;

    let existingWinner = null;
    for (const k of keys) {
      if (bestByKey.has(k)) {
        existingWinner = bestByKey.get(k);
        break;
      }
    }

    if (!existingWinner) {
      for (const k of keys) bestByKey.set(k, item);
    } else {
      const winnerHasExternal = Boolean(existingWinner.parsed.externalPostId);
      const currentHasExternal = Boolean(item.parsed.externalPostId);
      if (!winnerHasExternal && currentHasExternal) {
        toDeleteSocialIds.add(existingWinner.raw.id);
        for (const k of keys) bestByKey.set(k, item);
      } else {
        toDeleteSocialIds.add(item.raw.id);
      }
    }
  }

  for (const dupSocialId of toDeleteSocialIds) {
    await db
      .query("DELETE FROM social_posts WHERE id = $1", [dupSocialId])
      .catch(() => {});
    removedSocial += 1;
  }

  // 3. Enforce DB-level UNIQUE indexes now that duplicates are cleaned
  await db
    .query("ALTER TABLE blog_posts ADD UNIQUE INDEX idx_blog_posts_unique_slug (slug)")
    .catch(() => {});
  await db
    .query("CREATE UNIQUE INDEX IF NOT EXISTS idx_blog_posts_unique_slug ON blog_posts (slug)")
    .catch(() => {});
  await db
    .query(
      "ALTER TABLE social_posts ADD UNIQUE INDEX idx_social_posts_blog_platform (blog_id, platform)"
    )
    .catch(() => {});
  await db
    .query(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_social_posts_blog_platform ON social_posts (blog_id, platform)"
    )
    .catch(() => {});

  if (removedBlogs > 0) {
    await triggerMainSiteSync().catch(() => {});
  }

  return { removedBlogs, removedSocial };
}

function parseSocialRow(row) {
  let parsed = {};
  try {
    parsed =
      typeof row.payload === "string"
        ? JSON.parse(row.payload)
        : row.payload || {};
  } catch {
    parsed = {};
  }
  return {
    ...parsed,
    id: String(row.id),
    blogId:
      row.blog_id !== null && row.blog_id !== undefined
        ? String(row.blog_id)
        : parsed.blogId || null,
    platform: row.platform || parsed.platform || "instagram",
    title: row.title || parsed.title || "",
    caption: row.caption ?? parsed.caption ?? "",
    status: row.status || parsed.status || "draft",
    createdAt: row.created_at || parsed.createdAt || new Date().toISOString(),
    updatedAt: row.updated_at || parsed.updatedAt || row.created_at || new Date().toISOString(),
  };
}

function buildSocialPayloadFromBlog(blog, platform, socialCfg, blogCfg, overrides = {}) {
  const baseSite = String(blogCfg?.siteUrl || "https://devinquire.com")
    .replace(/\/$/, "");
  const cleanSite = baseSite.includes("localhost")
    ? "https://devinquire.com"
    : baseSite;
  const slug = blog.slug || slugifyText(blog.title || `post-${blog.id || Date.now()}`);
  const articleUrl = `${cleanSite}/blog/${slug}`;

  const rawTags =
    typeof blog.tags === "string"
      ? (() => {
          try {
            return JSON.parse(blog.tags);
          } catch {
            return [];
          }
        })()
      : Array.isArray(blog.tags)
      ? blog.tags
      : [];

  const hashtags = Array.isArray(overrides.hashtags)
    ? overrides.hashtags.map(normalizeHashtag).filter(Boolean)
    : buildHashtags(rawTags, blog.category, socialCfg.defaultHashtags);

  const hashtagLine = hashtags.map((h) => `#${h}`).join(" ");
  const plainBody = stripMarkdown(blog.content || "");
  const excerpt = String(blog.excerpt || "").trim();
  const cta = String(
    socialCfg.ctaTemplate || "Read the full engineering breakdown:"
  ).trim();

  let generatedCaption = "";
  const isReel = isReelPlatform(platform);

  if (isReel) {
    const insights = extractReelInsights(blog);
    const reelHashtags = Array.from(
      new Set([
        ...hashtags,
        isInstagramFamily(platform) ? "InstagramReels" : "FacebookReels",
        "TechShorts",
      ])
    ).slice(0, 12);
    const reelTagLine = reelHashtags.map((h) => `#${h}`).join(" ");
    generatedCaption = [
      `🎬 ${blog.title}`,
      `\n⚡ ${insights.insight1}`,
      `\n💡 ${insights.insight2}`,
      `\n🔗 ${cta} ${articleUrl}`,
      reelTagLine ? `\n${reelTagLine}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } else if (platform === "threads") {
    // Threads enforces a 500-character limit per post
    const threadTags = hashtags
      .slice(0, 3)
      .map((h) => `#${h}`)
      .join(" ");
    const lead = (excerpt || plainBody).replace(/\s+/g, " ").trim().slice(0, 210);
    const parts = [
      `🧵 ${String(blog.title || "").trim()}`,
      lead ? `\n${lead}${lead.length >= 210 ? "…" : ""}` : "",
      `\n🔗 ${articleUrl}`,
      threadTags ? `\n${threadTags}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    generatedCaption = parts.length > 480 ? `${parts.slice(0, 477)}…` : parts;
  } else if (platform === "instagram") {
    const bodySnippet =
      plainBody && plainBody !== excerpt
        ? plainBody.slice(0, 520) + (plainBody.length > 520 ? "…" : "")
        : "";
    generatedCaption = [
      `🚀 ${blog.title}`,
      excerpt ? `\n${excerpt}` : "",
      bodySnippet ? `\n${bodySnippet}` : "",
      `\n🔗 ${cta} ${articleUrl}`,
      hashtagLine ? `\n${hashtagLine}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } else {
    const bodySnippet =
      plainBody && plainBody !== excerpt
        ? plainBody.slice(0, 850) + (plainBody.length > 850 ? "…" : "")
        : "";
    generatedCaption = [
      `${blog.title}`,
      excerpt ? `\n${excerpt}` : "",
      bodySnippet ? `\n${bodySnippet}` : "",
      `\n${cta}\n${articleUrl}`,
      hashtagLine ? `\n${hashtagLine}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  const finalCaption =
    overrides.caption && String(overrides.caption).trim()
      ? String(overrides.caption).trim()
      : generatedCaption;

  const imageUrl =
    overrides.imageUrl !== undefined
      ? overrides.imageUrl
      : blog.featured_image || "";

  const reelKey = getReelSafeKeyFromBlog(blog);
  const defaultVideoUrl = isReel ? `/api/public/reels/blog-${reelKey}.mp4` : undefined;
  const defaultPosterUrl = isReel ? `/api/public/reels/blog-${reelKey}.jpg` : undefined;

  return {
    platform,
    mediaType: isReel ? "reel" : "image",
    blogId: blog.id ? String(blog.id) : null,
    blogSlug: slug,
    title: String(blog.title || "").trim(),
    excerpt: excerpt || plainBody.slice(0, 200),
    caption: finalCaption,
    hashtags,
    imageUrl: imageUrl || "",
    videoUrl: overrides.videoUrl || defaultVideoUrl,
    posterUrl: overrides.posterUrl || defaultPosterUrl,
    durationSec: isReel ? 14 : undefined,
    articleUrl,
    category: blog.category || "Engineering",
    authorName:
      blog.author_name || blogCfg?.defaultAuthor || "DevInquire Editorial",
    accountHandle: isInstagramFamily(platform)
      ? socialCfg.instagramHandle || "@devinquire"
      : isThreadsFamily(platform)
      ? socialCfg.threadsHandle || socialCfg.instagramHandle || "@devinquire"
      : socialCfg.facebookPageName || "DevInquire",
    customEdited: Boolean(overrides.customEdited),
  };
}

async function dispatchToExternalSocial(socialPost, socialCfg, options = {}) {
  const results = {
    dispatched: false,
    notConfigured: false,
    alreadyPublished: false,
    rateLimited: false,
    deferredToQueue: false,
    queueNote: null,
    deliveryChannel: "studio_feed",
    externalPostId: socialPost.externalPostId || null,
    externalUrl: socialPost.externalUrl || null,
    publishedAt: new Date().toISOString(),
    error: null,
  };

  const dedupeSlug = slugifyText(
    socialPost.blogSlug || socialPost.title || `post-${socialPost.id || "item"}`
  );
  const publishLockKey = `social_dispatch:${socialPost.platform}:${dedupeSlug}`;

  const gotPublishLock = await acquireDistributedLock(publishLockKey, 180 * 1000);
  if (!gotPublishLock) {
    results.error = "This post is already being published right now — duplicate dispatch skipped.";
    return results;
  }

  try {
    // Prevent duplicate external publishing (both same-format and cross-format Post vs Reel on the same account)
    if (!options.forceRepublish && dedupeSlug) {
      try {
        const siblingPlatform = getSiblingFormatPlatform(socialPost.platform);
        const checkRes = await db.query(
          "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE platform = $1",
          [socialPost.platform]
        );
        const siblingRes = siblingPlatform
          ? await db.query(
              "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE platform = $1",
              [siblingPlatform]
            )
          : { rows: [] };

        const matchesSameArticle = (p) =>
          p.status === "published" &&
          Boolean(p.externalPostId) &&
          ((socialPost.blogId && String(p.blogId) === String(socialPost.blogId)) ||
            slugifyText(p.title) === dedupeSlug);

        const alreadyLiveSame = (checkRes.rows || [])
          .map(parseSocialRow)
          .find(matchesSameArticle);
        if (alreadyLiveSame) {
          results.dispatched = true;
          results.alreadyPublished = true;
          results.deliveryChannel = alreadyLiveSame.deliveryChannel || "meta_graph_api";
          results.externalPostId = alreadyLiveSame.externalPostId;
          results.externalUrl = alreadyLiveSame.externalUrl || null;
          results.publishedAt = alreadyLiveSame.publishedAt || results.publishedAt;
          return results;
        }

        const alreadyLiveSibling = (siblingRes.rows || [])
          .map(parseSocialRow)
          .find(matchesSameArticle);
        if (alreadyLiveSibling) {
          results.dispatched = false;
          results.crossFormatDuplicate = true;
          results.error = `Skipped — this blog article is already published as a ${formatPlatformLabel(
            siblingPlatform
          )} on this account. Blog Posts and Reels always use different articles.`;
          return results;
        }
      } catch {
        // continue
      }
    }

  const hasWebhook = Boolean(socialCfg.webhookUrl && String(socialCfg.webhookUrl).trim());
  const hasFbCreds = Boolean(socialCfg.facebookPageId && socialCfg.facebookAccessToken);
  const hasIgCreds = Boolean(socialCfg.instagramAccountId && socialCfg.instagramAccessToken);
  const hasThreadsCreds = Boolean(socialCfg.threadsUserId && socialCfg.threadsAccessToken);
  const isIgPlatform = isInstagramFamily(socialPost.platform);
  const isThreadsPlatform = isThreadsFamily(socialPost.platform);
  const isReel = isReelPlatform(socialPost.platform);

  if (isThreadsPlatform && !hasThreadsCreds && !hasWebhook) {
    results.notConfigured = true;
    results.error =
      "Threads account is not connected yet. Click 'Connect IG, FB & Threads' and add your Threads User ID & Access Token (or Webhook URL).";
    return results;
  }

  if (!isIgPlatform && !isThreadsPlatform && !hasFbCreds && !hasWebhook) {
    results.notConfigured = true;
    results.error =
      "Facebook Page is not connected yet. Click 'Connect IG, FB & Threads' to connect your Facebook Page.";
    return results;
  }

  if (isIgPlatform && !hasIgCreds && !hasWebhook) {
    results.notConfigured = true;
    results.error = hasFbCreds
      ? "Facebook Page is connected, but no Instagram Business account is linked to this Page. In Facebook Page → Settings → Linked Accounts, link your Instagram Professional account, then reconnect."
      : "Instagram Business account is not connected yet. Click 'Connect IG, FB & Threads' to connect.";
    return results;
  }

  // Daily Admin Approval Gate: pause automated publishing until Admin approves today's batch
  if (!options.manualPublish && !isDailyPublishApproved(socialCfg)) {
    results.deferredToQueue = true;
    results.awaitingApproval = true;
    results.queueNote =
      "Awaiting daily admin approval — click 'Approve & Publish All' in your daily approval email or Editorial Studio.";
    return results;
  }

  // Anti-Spam Cooldown & Burst Rate-Limit Pacing Guard for Meta Graph API
  const cooldownField = isIgPlatform
    ? "instagramCooldownUntil"
    : isThreadsPlatform
    ? "threadsCooldownUntil"
    : "facebookCooldownUntil";
  const lastPubField = isIgPlatform
    ? "lastInstagramPublishedAt"
    : isThreadsPlatform
    ? "lastThreadsPublishedAt"
    : "lastFacebookPublishedAt";
  const usingMetaApi =
    (isIgPlatform && hasIgCreds) ||
    (isThreadsPlatform && hasThreadsCreds) ||
    (!isIgPlatform && !isThreadsPlatform && hasFbCreds);

  if (usingMetaApi) {
    const cooldownMs = socialCfg[cooldownField]
      ? new Date(socialCfg[cooldownField]).getTime()
      : 0;
    if (cooldownMs > Date.now()) {
      const minsLeft = Math.max(1, Math.ceil((cooldownMs - Date.now()) / 60000));
      results.rateLimited = true;
      results.deferredToQueue = true;
      results.queueNote = `Queued — Meta anti-spam cooldown active (${minsLeft}m left). Will auto-publish 1 post every ${
        Number(socialCfg.socialMinIntervalMinutes) || 120
      }m once cooldown clears.`;
      return results;
    }

    if (!options.manualPublish) {
      const dailyLimit = Math.max(1, Number(socialCfg.maxDailySocialPosts) || 10);
      const familyKey = isIgPlatform
        ? "instagram"
        : isThreadsPlatform
        ? "threads"
        : "facebook";
      const publishedToday = await countPublishedSocialToday(familyKey);
      if (publishedToday >= dailyLimit) {
        results.deferredToQueue = true;
        results.dailyLimitReached = true;
        results.queueNote = `Daily limit reached (${publishedToday}/${dailyLimit} published today on ${
          isIgPlatform ? "Instagram" : isThreadsPlatform ? "Threads" : "Facebook"
        }). Queued automatically for tomorrow.`;
        return results;
      }

      const minGapMins = Math.max(10, Number(socialCfg.socialMinIntervalMinutes) || 120);
      const lastPubMs = socialCfg[lastPubField]
        ? new Date(socialCfg[lastPubField]).getTime()
        : 0;
      if (lastPubMs && Date.now() - lastPubMs < minGapMins * 60 * 1000) {
        results.deferredToQueue = true;
        results.queueNote = `Queued in Anti-Spam Drip Scheduler (spaced ${minGapMins}m apart, max ${dailyLimit}/day).`;
        return results;
      }
    }
  }

  // 1. Direct Meta Graph API Publishing (Supports both Image Posts & 9:16 Short Videos / Reels)
  try {
    if (socialPost.platform === "facebook_reel" && hasFbCreds) {
      const pageId = encodeURIComponent(socialCfg.facebookPageId);
      const reelAsset = await ensureReelBufferForSocialPost(socialPost);
      let fbReelId = null;
      let fbReelErr = null;

      // Primary: Official Facebook Page Reels 3-Phase Resumable Binary Upload API
      try {
        const startRes = await fetch(
          `https://graph.facebook.com/v21.0/${pageId}/video_reels`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              upload_phase: "start",
              access_token: socialCfg.facebookAccessToken,
            }),
            signal: AbortSignal.timeout(15000),
          }
        );
        const startJson = await startRes.json().catch(() => ({}));
        if (startRes.ok && startJson.video_id && startJson.upload_url) {
          const uploadRes = await fetch(startJson.upload_url, {
            method: "POST",
            headers: {
              Authorization: `OAuth ${socialCfg.facebookAccessToken}`,
              offset: "0",
              file_size: String(reelAsset.buffer.length),
              "Content-Type": "application/octet-stream",
            },
            body: reelAsset.buffer,
            signal: AbortSignal.timeout(45000),
          });
          const uploadJson = await uploadRes.json().catch(() => ({}));
          if (uploadRes.ok && uploadJson.success !== false) {
            const finishRes = await fetch(
              `https://graph.facebook.com/v21.0/${pageId}/video_reels`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  video_id: startJson.video_id,
                  upload_phase: "finish",
                  video_state: "PUBLISHED",
                  description: socialPost.caption,
                  access_token: socialCfg.facebookAccessToken,
                }),
                signal: AbortSignal.timeout(25000),
              }
            );
            const finishJson = await finishRes.json().catch(() => ({}));
            if (finishRes.ok && (finishJson.success || finishJson.post_id)) {
              fbReelId = finishJson.post_id || startJson.video_id;
            } else {
              fbReelErr = finishJson?.error?.message;
            }
          } else {
            fbReelErr = uploadJson?.error?.message || uploadJson?.debug_info?.message;
          }
        } else {
          fbReelErr = startJson?.error?.message;
        }
      } catch (e) {
        fbReelErr = e.message;
      }

      // Fallback 1 (Production HTTPS): Hosted video URL via graph-video /{pageId}/videos
      const fbPublicBase = String(
        process.env.DASHBOARD_PUBLIC_URL || "https://dashboard.devinquire.com"
      ).replace(/\/$/, "");
      const fbPublicVideoUrl =
        socialPost.videoUrl && /^https:\/\//i.test(socialPost.videoUrl)
          ? socialPost.videoUrl.split("?")[0]
          : `${fbPublicBase}/api/public/reels/${reelAsset.mp4Filename}`;

      if (!fbReelId && /^https:\/\//i.test(fbPublicVideoUrl) && !fbPublicVideoUrl.includes("localhost")) {
        try {
          const hostedFbRes = await fetch(
            `https://graph-video.facebook.com/v21.0/${pageId}/videos`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                file_url: fbPublicVideoUrl,
                description: socialPost.caption,
                published: true,
                access_token: socialCfg.facebookAccessToken,
              }),
              signal: AbortSignal.timeout(45000),
            }
          );
          const hostedFbJson = await hostedFbRes.json().catch(() => ({}));
          if (hostedFbRes.ok && hostedFbJson.id) {
            fbReelId = hostedFbJson.id;
          } else if (hostedFbJson?.error?.message) {
            fbReelErr = hostedFbJson.error.message;
          }
        } catch (e) {
          fbReelErr = e.message;
        }
      }

      // Fallback 2: Upload 9:16 vertical MP4 via /{pageId}/videos multipart API
      if (!fbReelId) {
        const form = new FormData();
        form.append("access_token", socialCfg.facebookAccessToken);
        form.append("description", socialPost.caption);
        form.append(
          "source",
          new Blob([reelAsset.buffer], { type: "video/mp4" }),
          reelAsset.mp4Filename
        );
        const vidRes = await fetch(
          `https://graph-video.facebook.com/v21.0/${pageId}/videos`,
          {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(45000),
          }
        );
        const vidJson = await vidRes.json().catch(() => ({}));
        if (vidRes.ok && vidJson.id) {
          fbReelId = vidJson.id;
        } else {
          fbReelErr =
            vidJson?.error?.message ||
            fbReelErr ||
            `Facebook Reels API HTTP ${vidRes.status}`;
        }
      }

      if (fbReelId) {
        results.dispatched = true;
        results.deliveryChannel = "meta_graph_api";
        results.externalPostId = fbReelId;
        results.externalUrl = `https://www.facebook.com/reel/${fbReelId}`;
        results.error = null;
      } else {
        results.error = fbReelErr || "Facebook Reels Graph API rejected the video.";
      }
    } else if (socialPost.platform === "instagram_reel" && hasIgCreds) {
      const reelAsset = await ensureReelBufferForSocialPost(socialPost);
      const igBase = `https://graph.facebook.com/v21.0/${encodeURIComponent(
        socialCfg.instagramAccountId
      )}`;
      const publicBase = String(
        process.env.DASHBOARD_PUBLIC_URL || "https://dashboard.devinquire.com"
      ).replace(/\/$/, "");
      const publicVideoUrl =
        socialPost.videoUrl && /^https:\/\//i.test(socialPost.videoUrl)
          ? socialPost.videoUrl.split("?")[0]
          : `${publicBase}/api/public/reels/${reelAsset.mp4Filename}`;
      const isHostedHttpsReady =
        /^https:\/\//i.test(publicVideoUrl) && !publicVideoUrl.includes("localhost");

      let creationId = null;
      let igInitErr = null;

      // On production HTTPS, standard video_url container creation is universally supported by all IG Business tokens
      if (isHostedHttpsReady) {
        try {
          const urlContainerRes = await fetch(`${igBase}/media`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              media_type: "REELS",
              video_url: publicVideoUrl,
              caption: socialPost.caption,
              share_to_feed: true,
              access_token: socialCfg.instagramAccessToken,
            }),
            signal: AbortSignal.timeout(20000),
          });
          const urlContainerJson = await urlContainerRes.json().catch(() => ({}));
          if (urlContainerRes.ok && urlContainerJson.id) {
            creationId = urlContainerJson.id;
          } else {
            igInitErr = urlContainerJson?.error?.message;
          }
        } catch (e) {
          igInitErr = e.message;
        }
      }

      // Resumable Direct Binary Upload (Primary on localhost, Fallback on production)
      if (!creationId) {
        try {
          const resumableInit = await fetch(`${igBase}/media`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              media_type: "REELS",
              upload_type: "resumable",
              caption: socialPost.caption,
              share_to_feed: true,
              access_token: socialCfg.instagramAccessToken,
            }),
            signal: AbortSignal.timeout(15000),
          });
          const resumableJson = await resumableInit.json().catch(() => ({}));
          if (resumableInit.ok && resumableJson.id && resumableJson.uri) {
            const upRes = await fetch(resumableJson.uri, {
              method: "POST",
              headers: {
                Authorization: `OAuth ${socialCfg.instagramAccessToken}`,
                offset: "0",
                file_size: String(reelAsset.buffer.length),
                "Content-Type": "application/octet-stream",
              },
              body: reelAsset.buffer,
              signal: AbortSignal.timeout(45000),
            });
            const upJson = await upRes.json().catch(() => ({}));
            if (upRes.ok && upJson.success !== false) {
              creationId = resumableJson.id;
            } else {
              igInitErr = upJson?.error?.message || upJson?.debug_info?.message || igInitErr;
            }
          } else {
            igInitErr = resumableJson?.error?.message || igInitErr;
          }
        } catch (e) {
          igInitErr = e.message || igInitErr;
        }
      }

      if (creationId) {
        let containerFailed = null;
        // Poll Instagram video processing status up to 90s (Reels transcode takes ~12-50s)
        for (let attempt = 0; attempt < 30; attempt++) {
          await sleep(3000);
          try {
            const stRes = await fetch(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(
                creationId
              )}?fields=status_code,status&access_token=${encodeURIComponent(
                socialCfg.instagramAccessToken
              )}`,
              { signal: AbortSignal.timeout(8000) }
            );
            const stJson = await stRes.json().catch(() => ({}));
            const code = String(stJson.status_code || "").toUpperCase();
            if (!code || code === "FINISHED") {
              break;
            }
            if (code === "ERROR" || code === "EXPIRED") {
              containerFailed =
                stJson.status || `Instagram Reel processing failed (${code}).`;
              break;
            }
          } catch {
            // keep polling
          }
        }

        if (containerFailed) {
          results.error = containerFailed;
        } else {
          let pubRes = await fetch(`${igBase}/media_publish`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              creation_id: creationId,
              access_token: socialCfg.instagramAccessToken,
            }),
            signal: AbortSignal.timeout(15000),
          });
          let pubJson = await pubRes.json().catch(() => ({}));
          if (!pubRes.ok && pubJson?.error?.code === 9007) {
            await sleep(5000);
            pubRes = await fetch(`${igBase}/media_publish`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                creation_id: creationId,
                access_token: socialCfg.instagramAccessToken,
              }),
              signal: AbortSignal.timeout(15000),
            });
            pubJson = await pubRes.json().catch(() => ({}));
          }
          if (pubRes.ok && pubJson.id) {
            results.dispatched = true;
            results.deliveryChannel = "meta_graph_api";
            results.externalPostId = pubJson.id;
            results.error = null;
            try {
              const permRes = await fetch(
                `https://graph.facebook.com/v21.0/${encodeURIComponent(
                  pubJson.id
                )}?fields=permalink&access_token=${encodeURIComponent(
                  socialCfg.instagramAccessToken
                )}`,
                { signal: AbortSignal.timeout(6000) }
              );
              const permJson = await permRes.json().catch(() => ({}));
              if (permJson.permalink) results.externalUrl = permJson.permalink;
            } catch {
              // permalink optional
            }
          } else {
            results.error =
              pubJson?.error?.message ||
              `Instagram Reels Publish HTTP ${pubRes.status}`;
          }
        }
      } else {
        results.error = igInitErr || "Failed to initialize Instagram Reel container.";
      }
    } else if (socialPost.platform === "facebook" && hasFbCreds) {
      const pageId = encodeURIComponent(socialCfg.facebookPageId);
      let fbSuccessId = null;
      let fbErr = null;
      let fbFatal = false;
      const isFatalMetaErr = (errObj) =>
        Boolean(errObj) &&
        (isMetaRateLimitError(errObj.message, errObj.code) ||
          [10, 102, 190, 200, 210].includes(Number(errObj.code)));

      // Try photo post first if a valid public HTTPS image URL was provided
      if (
        socialPost.imageUrl &&
        /^https:\/\//i.test(socialPost.imageUrl) &&
        !socialPost.imageUrl.includes("localhost")
      ) {
        const photoRes = await fetch(
          `https://graph.facebook.com/v21.0/${pageId}/photos`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              url: socialPost.imageUrl,
              caption: socialPost.caption,
              published: true,
              access_token: socialCfg.facebookAccessToken,
            }),
            signal: AbortSignal.timeout(15000),
          }
        );
        const photoJson = await photoRes.json().catch(() => ({}));
        if (photoRes.ok && (photoJson.post_id || photoJson.id)) {
          fbSuccessId = photoJson.post_id || photoJson.id;
        } else {
          fbErr = photoJson?.error?.message || `Facebook Photos API HTTP ${photoRes.status}`;
          // Stop immediately on rate-limit / auth / permission errors instead of burning more Meta calls
          fbFatal = isFatalMetaErr(photoJson?.error);
        }
      }

      // Feed post (or fallback if photo URL couldn't be fetched by Meta)
      if (!fbSuccessId && !fbFatal) {
        const feedEndpoint = `https://graph.facebook.com/v21.0/${pageId}/feed`;
        const feedRes = await fetch(feedEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: socialPost.caption,
            link: socialPost.articleUrl || undefined,
            access_token: socialCfg.facebookAccessToken,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const feedJson = await feedRes.json().catch(() => ({}));
        if (feedRes.ok && feedJson.id) {
          fbSuccessId = feedJson.id;
        } else if (isFatalMetaErr(feedJson?.error) || !socialPost.articleUrl) {
          fbErr = feedJson?.error?.message || fbErr || `Facebook Graph API HTTP ${feedRes.status}`;
        } else {
          // Final fallback: post message without link attachment if link scrape failed
          const msgOnlyRes = await fetch(feedEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              message: socialPost.caption,
              access_token: socialCfg.facebookAccessToken,
            }),
            signal: AbortSignal.timeout(15000),
          });
          const msgOnlyJson = await msgOnlyRes.json().catch(() => ({}));
          if (msgOnlyRes.ok && msgOnlyJson.id) {
            fbSuccessId = msgOnlyJson.id;
          } else {
            fbErr =
              msgOnlyJson?.error?.message ||
              feedJson?.error?.message ||
              fbErr ||
              `Facebook Graph API HTTP ${feedRes.status}`;
          }
        }
      }

      if (fbSuccessId) {
        results.dispatched = true;
        results.deliveryChannel = "meta_graph_api";
        results.externalPostId = fbSuccessId;
        results.externalUrl = `https://www.facebook.com/${fbSuccessId}`;
        results.error = null;
      } else {
        results.error = fbErr || "Facebook Graph API rejected the post.";
      }
    } else if (socialPost.platform === "instagram" && hasIgCreds) {
      const resolvedImageUrl =
        socialPost.imageUrl && /^https:\/\//i.test(socialPost.imageUrl)
          ? socialPost.imageUrl
          : socialCfg.defaultSocialImageUrl ||
            "https://images.unsplash.com/photo-1555066931-4365d14bab8c?auto=format&fit=crop&w=1080&q=80";

      const igBase = `https://graph.facebook.com/v21.0/${encodeURIComponent(
        socialCfg.instagramAccountId
      )}`;

      const containerRes = await fetch(`${igBase}/media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_url: resolvedImageUrl,
          caption: socialPost.caption,
          access_token: socialCfg.instagramAccessToken,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const containerJson = await containerRes.json().catch(() => ({}));

      if (containerRes.ok && containerJson.id) {
        const creationId = containerJson.id;
        let containerFailed = null;

        // Poll Instagram container status until FINISHED (avoids error 9007 "Media ID is not available")
        for (let attempt = 0; attempt < 8; attempt++) {
          await sleep(2000);
          try {
            const stRes = await fetch(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(
                creationId
              )}?fields=status_code,status&access_token=${encodeURIComponent(
                socialCfg.instagramAccessToken
              )}`,
              { signal: AbortSignal.timeout(8000) }
            );
            const stJson = await stRes.json().catch(() => ({}));
            const code = String(stJson.status_code || "").toUpperCase();
            if (!code || code === "FINISHED") {
              break;
            }
            if (code === "ERROR" || code === "EXPIRED") {
              containerFailed =
                stJson.status ||
                `Instagram media processing failed (${code}). Ensure image URL is a public JPEG/PNG.`;
              break;
            }
          } catch {
            break;
          }
        }

        if (containerFailed) {
          results.error = containerFailed;
        } else {
          let publishRes = await fetch(`${igBase}/media_publish`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              creation_id: creationId,
              access_token: socialCfg.instagramAccessToken,
            }),
            signal: AbortSignal.timeout(15000),
          });
          let publishJson = await publishRes.json().catch(() => ({}));

          // One extra retry if IG container needed a couple more seconds
          if (!publishRes.ok && publishJson?.error?.code === 9007) {
            await sleep(3000);
            publishRes = await fetch(`${igBase}/media_publish`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                creation_id: creationId,
                access_token: socialCfg.instagramAccessToken,
              }),
              signal: AbortSignal.timeout(15000),
            });
            publishJson = await publishRes.json().catch(() => ({}));
          }

          if (publishRes.ok && publishJson.id) {
            results.dispatched = true;
            results.deliveryChannel = "meta_graph_api";
            results.externalPostId = publishJson.id;
            results.error = null;
            try {
              const permRes = await fetch(
                `https://graph.facebook.com/v21.0/${encodeURIComponent(
                  publishJson.id
                )}?fields=permalink&access_token=${encodeURIComponent(
                  socialCfg.instagramAccessToken
                )}`,
                { signal: AbortSignal.timeout(6000) }
              );
              const permJson = await permRes.json().catch(() => ({}));
              if (permJson.permalink) results.externalUrl = permJson.permalink;
            } catch {
              // permalink optional
            }
          } else {
            results.error =
              publishJson?.error?.message ||
              `Instagram Publish API HTTP ${publishRes.status}`;
          }
        }
      } else {
        results.error =
          containerJson?.error?.message ||
          `Instagram Media API HTTP ${containerRes.status}`;
      }
    } else if (socialPost.platform === "threads" && hasThreadsCreds) {
      // Official Meta Threads Graph API v1.0 (IMAGE post with automatic TEXT fallback)
      const thUserId = encodeURIComponent(socialCfg.threadsUserId);
      const thBase = `https://graph.threads.net/v1.0/${thUserId}`;
      const rawText = String(socialPost.caption || socialPost.title || "").trim();
      const threadsText = rawText.length > 495 ? `${rawText.slice(0, 492)}…` : rawText;

      let creationId = null;
      let thErr = null;
      const hasPublicImage =
        socialPost.imageUrl &&
        /^https:\/\//i.test(socialPost.imageUrl) &&
        !socialPost.imageUrl.includes("localhost");

      if (hasPublicImage) {
        const imgRes = await fetch(`${thBase}/threads`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            media_type: "IMAGE",
            image_url: socialPost.imageUrl,
            text: threadsText,
            access_token: socialCfg.threadsAccessToken,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const imgJson = await imgRes.json().catch(() => ({}));
        if (imgRes.ok && imgJson.id) {
          creationId = imgJson.id;
        } else {
          thErr = imgJson?.error?.message;
        }
      }

      if (!creationId && (!thErr || !isMetaRateLimitError(thErr))) {
        const txtRes = await fetch(`${thBase}/threads`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            media_type: "TEXT",
            text: threadsText,
            access_token: socialCfg.threadsAccessToken,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const txtJson = await txtRes.json().catch(() => ({}));
        if (txtRes.ok && txtJson.id) {
          creationId = txtJson.id;
        } else {
          thErr = txtJson?.error?.message || thErr || `Threads API HTTP ${txtRes.status}`;
        }
      }

      if (creationId) {
        await sleep(2000);
        const pubRes = await fetch(`${thBase}/threads_publish`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            creation_id: creationId,
            access_token: socialCfg.threadsAccessToken,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const pubJson = await pubRes.json().catch(() => ({}));
        if (pubRes.ok && pubJson.id) {
          results.dispatched = true;
          results.deliveryChannel = "meta_graph_api";
          results.externalPostId = pubJson.id;
          results.error = null;
          try {
            const permRes = await fetch(
              `https://graph.threads.net/v1.0/${encodeURIComponent(
                pubJson.id
              )}?fields=permalink&access_token=${encodeURIComponent(
                socialCfg.threadsAccessToken
              )}`,
              { signal: AbortSignal.timeout(6000) }
            );
            const permJson = await permRes.json().catch(() => ({}));
            if (permJson.permalink) results.externalUrl = permJson.permalink;
          } catch {
            // permalink optional
          }
        } else {
          results.error =
            pubJson?.error?.message || `Threads Publish API HTTP ${pubRes.status}`;
        }
      } else {
        results.error = thErr || "Threads Graph API rejected the post.";
      }
    }
  } catch (err) {
    results.error = err.message || "Meta Graph API request failed";
  }

  // 2. Omnichannel Webhook Automation (Make / Zapier / n8n / Custom)
  if (hasWebhook) {
    try {
      const whRes = await fetch(String(socialCfg.webhookUrl).trim(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "DevInquire-OmnichannelStudio/1.0",
        },
        body: JSON.stringify({
          event: "editorial.social.publish",
          platform: socialPost.platform,
          post: socialPost,
          timestamp: results.publishedAt,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (whRes.ok) {
        results.dispatched = true;
        results.error = null;
        results.deliveryChannel =
          results.deliveryChannel === "meta_graph_api"
            ? "meta_graph_api+webhook"
            : "webhook_automation";
      } else if (!results.dispatched && !results.error) {
        results.error = `Automation Webhook HTTP ${whRes.status}`;
      }
    } catch (err) {
      if (!results.dispatched && !results.error) {
        results.error = `Webhook error: ${err.message}`;
      }
    }
  }

  // Record pacing timestamp on Meta success, or trigger 60m anti-spam cooldown if Meta rate-limited
  const lastKindField = isIgPlatform ? "lastInstagramKind" : "lastFacebookKind";
  if (results.dispatched && results.deliveryChannel.includes("meta_graph_api") && !results.alreadyPublished) {
    await saveSocialConfig({
      [lastPubField]: results.publishedAt,
      [lastKindField]: isReel ? "reel" : "image",
      [cooldownField]: null,
      lastDispatchError: null,
    }).catch(() => {});
  } else if (results.error && isMetaRateLimitError(results.error)) {
    const cooldownIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await saveSocialConfig({
      [cooldownField]: cooldownIso,
      lastDispatchError: null,
    }).catch(() => {});
    results.rateLimited = true;
    results.deferredToQueue = true;
    results.queueNote =
      "Meta rate limit ('User is performing too many actions') triggered — paused live API calls for 60m and queued this post for automatic paced publishing.";
    results.error = null;
  }

  return results;
  } finally {
    await releaseDistributedLock(publishLockKey);
  }
}

async function upsertSocialPostForBlog(blog, platform, options = {}) {
  await ensureSocialPostsTable();
  const blogCfg = db.getSettings("blog_config") || {};
  const socialCfg = await loadSocialConfig();

  const existingRes = blog.id
    ? await db.query(
        "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE blog_id = $1 AND platform = $2 LIMIT 1",
        [blog.id, platform]
      )
    : { rows: [] };
  const existingRow = existingRes.rows && existingRes.rows[0];
  const existingParsed = existingRow ? parseSocialRow(existingRow) : null;

  const hasExplicitOverride = Boolean(
    options.caption && String(options.caption).trim()
  );

  // Preserve custom user edits on automatic blog updates unless forceOverwrite is set
  const preserveCaption =
    existingParsed &&
    existingParsed.customEdited &&
    !options.forceOverwrite &&
    !hasExplicitOverride
      ? existingParsed.caption
      : options.caption;

  const built = buildSocialPayloadFromBlog(blog, platform, socialCfg, blogCfg, {
    caption: preserveCaption,
    hashtags: options.hashtags,
    imageUrl:
      options.imageUrl !== undefined && options.imageUrl !== ""
        ? options.imageUrl
        : existingParsed?.imageUrl || blog.featured_image || "",
    customEdited:
      hasExplicitOverride ||
      Boolean(existingParsed?.customEdited && !options.forceOverwrite),
  });

  const shouldAttemptExternalPublish =
    !options.skipExternalPublish &&
    !options.queueOnly &&
    (options.forcePublish ||
      (blog.status === "published" && socialCfg.autoPublishOnBlogPublish !== false));

  // Pre-render the 9:16 MP4 Reel synchronously only when publishing immediately or explicitly requested;
  // otherwise render asynchronously in the background worker so HTTP requests stay fast
  if (
    isReelPlatform(platform) &&
    !options.lazyVideo &&
    (shouldAttemptExternalPublish || options.eagerVideo)
  ) {
    try {
      const rendered = await generateBlogReelVideo(blog, {
        handle: socialCfg.instagramHandle || "@devinquire",
        imageUrl: built.imageUrl,
        forceRegenerate: Boolean(options.forceRegenerateVideo),
      });
      built.videoUrl = `/api/public/reels/${rendered.mp4Filename}`;
      built.posterUrl = `/api/public/reels/${rendered.posterFilename}`;
      built.durationSec = rendered.durationSec;
    } catch (reelErr) {
      console.warn("[REEL-GEN] Pre-render warning:", reelErr.message);
    }
  }

  let nextStatus =
    existingParsed?.status === "published"
      ? "published"
      : options.queueOnly
      ? "queued"
      : existingParsed?.status === "queued"
      ? "queued"
      : "draft";

  let dispatchInfo = {
    dispatched: Boolean(existingParsed?.externalPostId),
    deliveryChannel: existingParsed?.deliveryChannel || "studio_feed",
    externalPostId: existingParsed?.externalPostId || null,
    externalUrl: existingParsed?.externalUrl || null,
    publishedAt: existingParsed?.publishedAt || null,
    queuedReason: options.queueOnly
      ? `Queued in Anti-Spam Drip Scheduler (publishes 1 post every ${
          Number(socialCfg.socialMinIntervalMinutes) || 30
        }m).`
      : existingParsed?.queuedReason || null,
    lastDispatchError: existingParsed?.lastDispatchError || null,
  };

  // Avoid duplicate re-posting to Meta if already externally published unless forceRepublish is true
  const alreadyExternallyPublished = Boolean(
    existingParsed?.externalPostId && existingParsed?.status === "published"
  );

  if (
    shouldAttemptExternalPublish &&
    (!alreadyExternallyPublished || options.forceRepublish)
  ) {
    const dispatched = await dispatchToExternalSocial(built, socialCfg, {
      forceRepublish: Boolean(options.forceRepublish),
      manualPublish: Boolean(options.manualPublish),
    });
    if (dispatched.dispatched) {
      nextStatus = "published";
      dispatchInfo = {
        dispatched: true,
        deliveryChannel: dispatched.deliveryChannel,
        externalPostId: dispatched.externalPostId,
        externalUrl: dispatched.externalUrl,
        publishedAt: dispatched.publishedAt,
        queuedReason: null,
        lastDispatchError: null,
      };
    } else if (dispatched.deferredToQueue) {
      nextStatus = "queued";
      dispatchInfo = {
        dispatched: false,
        deliveryChannel: "drip_queue",
        externalPostId: existingParsed?.externalPostId || null,
        externalUrl: existingParsed?.externalUrl || null,
        publishedAt: existingParsed?.publishedAt || null,
        queuedReason: dispatched.queueNote || "Queued for paced publishing.",
        lastDispatchError: null,
      };
    } else {
      nextStatus = "draft";
      dispatchInfo = {
        dispatched: false,
        deliveryChannel: "studio_feed",
        externalPostId: existingParsed?.externalPostId || null,
        externalUrl: existingParsed?.externalUrl || null,
        publishedAt: existingParsed?.publishedAt || null,
        queuedReason: null,
        lastDispatchError: dispatched.error,
      };
      if (dispatched.error && !dispatched.notConfigured) {
        await saveSocialConfig({ lastDispatchError: dispatched.error });
      }
    }
  }

  const payloadObj = {
    ...(existingParsed || {}),
    ...built,
    status: nextStatus,
    ...dispatchInfo,
    updatedAt: new Date().toISOString(),
  };
  const payloadStr = JSON.stringify(payloadObj);

  let savedId;
  if (existingRow) {
    savedId = existingRow.id;
    await db.query(
      "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
      [built.title, built.caption, nextStatus, payloadStr, savedId]
    );
  } else {
    const ins = await db.query(
      "INSERT INTO social_posts (blog_id, platform, title, caption, status, payload) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [blog.id || null, platform, built.title, built.caption, nextStatus, payloadStr]
    );
    savedId = ins.rows?.[0]?.id;
  }

  return {
    ...payloadObj,
    id: String(savedId || existingRow?.id || Date.now()),
  };
}

async function syncBlogToSocialChannels(blog, socialOptions = {}) {
  const socialCfg = await loadSocialConfig();
  const mode = String(socialCfg.socialPublishFormat || "images_and_reels").toLowerCase();

  const formatAllowsImages = mode !== "reels_only";
  const formatAllowsAutoReels = mode === "images_and_reels" || mode === "reels_only";

  // In combined "images_and_reels" mode, alternate blogs so Blog/Image Posts and 9:16 Reels
  // ALWAYS use different articles (never publishing the same blog twice on IG or FB).
  const assignReelForBlog = mode === "images_and_reels" ? shouldBlogBeReel(blog) : mode === "reels_only";
  const allowDistinctImage = mode === "images_and_reels" ? !assignReelForBlog : formatAllowsImages;
  const allowDistinctReel = mode === "images_and_reels" ? assignReelForBlog : formatAllowsAutoReels;

  const doInstagram =
    socialOptions.enableInstagram !== undefined
      ? Boolean(socialOptions.enableInstagram)
      : Boolean(socialCfg.autoPopulateInstagram) && allowDistinctImage;
  const doFacebook =
    socialOptions.enableFacebook !== undefined
      ? Boolean(socialOptions.enableFacebook)
      : Boolean(socialCfg.autoPopulateFacebook) && allowDistinctImage;

  const doInstagramReel =
    socialOptions.enableInstagramReel !== undefined
      ? Boolean(socialOptions.enableInstagramReel)
      : Boolean(socialCfg.autoPopulateInstagramReels !== false) && allowDistinctReel;
  const doFacebookReel =
    socialOptions.enableFacebookReel !== undefined
      ? Boolean(socialOptions.enableFacebookReel)
      : Boolean(socialCfg.autoPopulateFacebookReels !== false) && allowDistinctReel;
  const doThreads =
    socialOptions.enableThreads !== undefined
      ? Boolean(socialOptions.enableThreads)
      : Boolean(socialCfg.autoPopulateThreads !== false);

  const sharedOpts = {
    imageUrl: socialOptions.imageUrl ?? blog.featured_image,
    forceOverwrite: Boolean(socialOptions.forceOverwrite),
    forcePublish: Boolean(socialOptions.forcePublish),
    forceRepublish: Boolean(socialOptions.forceRepublish),
    forceRegenerateVideo: Boolean(socialOptions.forceRegenerateVideo),
    lazyVideo: Boolean(socialOptions.lazyVideo),
    manualPublish: Boolean(socialOptions.manualPublish),
    skipExternalPublish: Boolean(socialOptions.skipExternalPublish),
    queueOnly: Boolean(socialOptions.queueOnly),
  };

  // Kick off non-blocking background MP4 rendering when Reels are enabled
  if ((doInstagramReel || doFacebookReel) && !sharedOpts.lazyVideo) {
    setImmediate(() => {
      triggerBackgroundReelWorker();
    });
  }

  const synced = [];
  const runChannel = async (plt, opts) => {
    try {
      const item = await upsertSocialPostForBlog(blog, plt, opts);
      synced.push(item);
    } catch (chErr) {
      // One failing channel must never block the others (e.g. Facebook after Instagram)
      console.warn(`[SOCIAL-SYNC] ${plt} upsert failed for blog ${blog.id}:`, chErr.message);
    }
  };
  if (doInstagram) {
    await runChannel("instagram", {
      ...sharedOpts,
      caption: socialOptions.instagramCaption,
    });
  }
  if (doFacebook) {
    await runChannel("facebook", {
      ...sharedOpts,
      caption: socialOptions.facebookCaption,
    });
  }
  if (doInstagramReel) {
    await runChannel("instagram_reel", {
      ...sharedOpts,
      // When publishing both Image + Reel simultaneously, queue the Reel for 30m anti-spam spacing unless reels_only
      queueOnly: Boolean(socialOptions.queueOnly) || (doInstagram && !sharedOpts.skipExternalPublish && blog.status === "published"),
      caption: socialOptions.instagramReelCaption || socialOptions.instagramCaption,
    });
  }
  if (doFacebookReel) {
    await runChannel("facebook_reel", {
      ...sharedOpts,
      queueOnly: Boolean(socialOptions.queueOnly) || (doFacebook && !sharedOpts.skipExternalPublish && blog.status === "published"),
      caption: socialOptions.facebookReelCaption || socialOptions.facebookCaption,
    });
  }
  if (doThreads) {
    await runChannel("threads", {
      ...sharedOpts,
      caption: socialOptions.threadsCaption,
    });
  }

  if (synced.length > 0) {
    await saveSocialConfig({
      lastSyncAt: new Date().toISOString(),
      lastSyncedCount: synced.length,
    });
  }

  return synced;
}

function mapDailyDevCategory(tags = [], title = "", availableCategories = []) {
  const cats = Array.isArray(availableCategories) && availableCategories.length > 0
    ? availableCategories
    : ["Engineering", "Architecture", "AI & Systems", "Cloud & DevOps", "Product Strategy", "Security"];

  const pick = (preferred) => {
    const found = cats.find((c) => c.toLowerCase() === preferred.toLowerCase());
    return found || null;
  };

  const haystack = `${(tags || []).join(" ")} ${title}`.toLowerCase();

  if (/\b(ai|ml|llm|gpt|claude|gemini|openai|anthropic|agent|neural|machine-learning|deep-learning|prompt|rag|copilot)\b/.test(haystack)) {
    return pick("AI & Systems") || cats[0];
  }
  if (/\b(security|cyber|auth|oauth|jwt|xss|cve|vulnerability|encryption|zero-trust|privacy|infosec)\b/.test(haystack)) {
    return pick("Security") || cats[0];
  }
  if (/\b(cloud|devops|kubernetes|k8s|docker|aws|gcp|azure|terraform|ci-cd|linux|serverless|nginx|hosting)\b/.test(haystack)) {
    return pick("Cloud & DevOps") || cats[0];
  }
  if (/\b(architecture|system-design|distributed|microservices|database|postgres|mysql|redis|kafka|scalability|observability|tracing)\b/.test(haystack)) {
    return pick("Architecture") || cats[0];
  }
  if (/\b(product|startup|saas|ux|ui|design|business|growth|marketing|seo|management|leadership)\b/.test(haystack)) {
    return pick("Product Strategy") || cats[0];
  }
  return pick("Engineering") || cats[0];
}

/**
 * Rewrites a trending engineering topic into an original, SEO-safe DevInquire
 * engineering breakdown (600-850 words, structured H2 sections, 145-158 char meta excerpt)
 * to satisfy Google's Helpful Content guidelines and avoid thin/duplicate content penalties.
 */
async function enrichArticleForSeo({
  title,
  summary,
  sourceName,
  sourceUrl,
  category,
  tags = [],
}) {
  const cleanSummary = String(summary || "").trim();
  const tagList = Array.isArray(tags) ? tags.slice(0, 6) : [];
  const topicLine = tagList.length > 0 ? tagList.map((t) => `#${t}`).join(" ") : "#SoftwareEngineering #DevInquire";
  const attributionLine = sourceUrl
    ? `*Inspired by industry coverage from [${sourceName}](${sourceUrl}). Analysis and architecture guidance written by DevInquire Editorial.*`
    : `*Analysis and architecture guidance written by DevInquire Editorial.*`;

  const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
  if (apiKey) {
    try {
      const prompt = `You are a Principal Software Engineer & Technical SEO Editor at DevInquire (https://devinquire.com).
Write an ORIGINAL, authoritative 650-850 word engineering analysis blog post inspired by the trending topic below.
DO NOT copy or paraphrase the source verbatim — provide independent architectural context, real-world production trade-offs, and actionable engineering advice so the article delivers genuine original value for Google Search readers.

Topic: ${title}
Category: ${category}
Brief Context: ${cleanSummary}
Keywords: ${tagList.join(", ") || category}

Return ONLY valid JSON with these keys:
- "excerpt": A compelling SEO meta description (135-155 characters, no quotes).
- "content": Complete Markdown article using clear H2 sections (## Executive Summary, ## Technical Deep-Dive, ## Production Trade-Offs & Architecture, ## Practical Implementation Checklist, ## Key Takeaways) with bullet points and concrete engineering insight. Do not repeat the H1 title.`;

      const model = "gemini-2.5-flash";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
          apiKey
        )}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.65,
            },
          }),
          signal: AbortSignal.timeout(18000),
        }
      );

      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        let rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const fenced = rawText.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
        if (fenced) rawText = fenced[1];
        const parsed = JSON.parse(rawText.trim());
        if (parsed?.content && String(parsed.content).trim().length >= 600) {
          const seoExcerpt = String(parsed.excerpt || cleanSummary)
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 158);
          const fullContent = [
            String(parsed.content).trim(),
            "",
            "---",
            `Need help implementing **${category}** solutions in production? [Talk to DevInquire Engineering](https://devinquire.com/contact).`,
            "",
            attributionLine,
            `**Topics:** ${topicLine}`,
          ].join("\n");
          const wordCount = fullContent.split(/\s+/).filter(Boolean).length;
          return {
            excerpt: seoExcerpt,
            content: fullContent,
            readTime: Math.max(4, Math.min(12, Math.ceil(wordCount / 200))),
            seoEnriched: true,
          };
        }
      }
    } catch (aiErr) {
      console.warn("[SEO-ENRICH] Gemini fallback used:", aiErr.message);
    }
  }

  // Structured original DevInquire engineering fallback (avoids thin 3-line scraped posts)
  const seoExcerpt = (
    cleanSummary ||
    `DevInquire engineering analysis of ${title}: architecture trade-offs, production readiness, and implementation guidance.`
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 158);

  const fallbackContent = [
    `## Executive Summary`,
    ``,
    cleanSummary || `${title} highlights an important shift in modern ${category.toLowerCase()} workflows.`,
    ``,
    `For engineering teams building production systems, evaluating developments like **${title}** goes beyond surface-level benchmarks. Understanding operational overhead, reliability boundaries, and long-term maintainability determines whether an adoption accelerates delivery or introduces hidden complexity.`,
    ``,
    `## Why This Matters for Engineering Teams`,
    ``,
    `- **Architectural Clarity:** Adopting new patterns in **${category}** requires clear service boundaries, predictable failure modes, and observable metrics from day one.`,
    `- **Performance vs. Operational Cost:** Always measure tail latency, memory footprint, and team onboarding overhead before rolling changes across critical production paths.`,
    `- **Security & Governance:** Enforce least-privilege access, automated CI/CD verification, and dependency auditing whenever introducing new tooling or runtimes.`,
    ``,
    `## Practical Evaluation Checklist`,
    ``,
    `1. **Start with a Scoped Pilot:** Validate the approach on a non-critical service with clear before-and-after latency, error-rate, and cost baselines.`,
    `2. **Verify Observability:** Ensure structured logging, distributed tracing, and alerting work seamlessly before production cutover.`,
    `3. **Plan Rollback Paths:** Keep feature flags or canary routing in place so teams can revert safely with zero downtime.`,
    ``,
    `## Key Takeaways`,
    ``,
    `Staying ahead in **${category}** means balancing innovation with disciplined engineering execution. Teams that pair structured evaluation with strong observability consistently ship faster and more reliably.`,
    ``,
    `---`,
    `Building scalable **${category}** systems? [Connect with DevInquire Engineering](https://devinquire.com/contact) for architecture reviews and delivery support.`,
    ``,
    attributionLine,
    `**Topics:** ${topicLine}`,
  ].join("\n");

  const wordCount = fallbackContent.split(/\s+/).filter(Boolean).length;
  return {
    excerpt: seoExcerpt,
    content: fallbackContent,
    readTime: Math.max(3, Math.min(8, Math.ceil(wordCount / 200))),
    seoEnriched: false,
  };
}

async function runDailyDevAutomation({
  maxPerRun = 10,
  autoPublish = true,
  categoryOverride = "Auto",
  autoPopulateSocial = true,
  authorId = 1,
} = {}) {
  // Distributed lock prevents 2 Hostinger workers or duplicate clicks from ever importing twice
  const gotLock = await acquireDistributedLock("daily_dev_automation", 8 * 60 * 1000);
  if (!gotLock) {
    const currentAuto = await loadAutomationConfig();
    return {
      alreadyRunning: true,
      importedCount: 0,
      skippedCount: 0,
      socialGeneratedCount: 0,
      posts: [],
      automation: currentAuto,
    };
  }

  try {
  const blogConfig = db.getSettings("blog_config") || {};
  const socialCfg = await loadSocialConfig();
  const availableCategories = Array.isArray(blogConfig.categories) && blogConfig.categories.length > 0
    ? blogConfig.categories
    : ["Engineering", "Architecture", "AI & Systems", "Cloud & DevOps", "Product Strategy", "Security"];

  const currentAuto = await loadAutomationConfig();
  const dailyBlogCap = Math.max(1, Number(currentAuto.maxDailyBlogs) || 10);
  const blogsToday = await countBlogsCreatedToday();
  const remainingBlogsToday = Math.max(0, dailyBlogCap - blogsToday);
  if (remainingBlogsToday <= 0) {
    return {
      dailyLimitReached: true,
      importedCount: 0,
      skippedCount: 0,
      socialGeneratedCount: 0,
      posts: [],
      automation: currentAuto,
    };
  }

  const maxToImport = Math.min(Math.max(Number(maxPerRun) || 10, 1), remainingBlogsToday);
  const count = Math.min(25, Math.max(maxToImport * 2, 12));

  const gqlQuery = {
    query: `query AnonymousFeed($first: Int) {
      page: anonymousFeed(first: $first, ranking: TIME) {
        edges {
          node {
            id
            title
            url
            summary
            image
            createdAt
            tags
            source {
              name
            }
          }
        }
      }
    }`,
    variables: { first: count },
  };

  const response = await fetch("https://api.daily.dev/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "DevInquire-BlogAutomation/1.0",
    },
    body: JSON.stringify(gqlQuery),
  });

  if (!response.ok) {
    throw new Error(`daily.dev API returned HTTP ${response.status}`);
  }

  const json = await response.json();
  const edges = json?.data?.page?.edges || [];
  if (!Array.isArray(edges)) {
    throw new Error("Unexpected response format from daily.dev");
  }

  const existingRes = await db.query("SELECT id, title, slug FROM blog_posts");
  const existingRows = existingRes.rows || [];
  const existingSlugs = new Set(existingRows.map((r) => String(r.slug || "").toLowerCase()));
  const existingTitles = new Set(existingRows.map((r) => String(r.title || "").trim().toLowerCase()));

  const importedPosts = [];
  let skippedCount = 0;
  let socialGeneratedCount = 0;

  const shouldSyncSocial =
    autoPopulateSocial !== false && socialCfg.autoPopulateDailyDev !== false;

  for (const edge of edges) {
    if (importedPosts.length >= maxToImport) break;
    const node = edge?.node;
    if (!node || !node.title) continue;

    const cleanTitle = String(node.title).trim();
    const slug = slugifyText(cleanTitle) || `daily-dev-${node.id || Date.now()}`;
    if (existingSlugs.has(slug) || existingTitles.has(cleanTitle.toLowerCase())) {
      skippedCount += 1;
      continue;
    }

    // Re-check live SQL immediately before INSERT to eliminate any cross-process race
    const liveDupRes = await db.query(
      "SELECT id FROM blog_posts WHERE LOWER(slug) = LOWER($1) OR LOWER(title) = LOWER($2) LIMIT 1",
      [slug, cleanTitle]
    );
    if (liveDupRes.rows && liveDupRes.rows.length > 0) {
      existingSlugs.add(slug);
      existingTitles.add(cleanTitle.toLowerCase());
      skippedCount += 1;
      continue;
    }

    const tags = Array.isArray(node.tags) ? node.tags.slice(0, 6) : [];
    const resolvedCategory =
      categoryOverride && categoryOverride !== "Auto"
        ? categoryOverride
        : mapDailyDevCategory(tags, cleanTitle, availableCategories);

    const sourceName = node.source?.name || "daily.dev";
    const summary = String(node.summary || "").trim() || `Latest engineering coverage from ${sourceName}.`;
    const enriched = await enrichArticleForSeo({
      title: cleanTitle,
      summary,
      sourceName,
      sourceUrl: node.url || "",
      category: resolvedCategory,
      tags,
    });
    const excerpt = enriched.excerpt;
    const content = enriched.content;

    // Respect Daily Admin Approval Gate: hold new automated blogs as draft until today's batch is approved
    const canPublishLiveToday = autoPublish && isDailyPublishApproved(socialCfg);
    const status = canPublishLiveToday ? "published" : "draft";
    const authorName = "DevInquire Editorial";
    const tagsJson = JSON.stringify(tags);
    const readTime = enriched.readTime;

    let postId = null;
    try {
      const insertRes = await db.query(
        `INSERT INTO blog_posts (title, excerpt, content, author_id, category, tags, slug, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'draft')
         RETURNING id`,
        [
          cleanTitle,
          excerpt,
          content,
          authorId,
          resolvedCategory,
          tagsJson,
          slug,
          {
            slug,
            author_name: authorName,
            status,
            featured_image: node.image || null,
            read_time: readTime,
            is_featured: false,
          },
        ]
      );
      postId = insertRes.rows?.[0]?.id;
    } catch (insErr) {
      // Unique index caught a concurrent insert — skip cleanly without posting to social
      skippedCount += 1;
      existingSlugs.add(slug);
      existingTitles.add(cleanTitle.toLowerCase());
      continue;
    }

    if (postId) {
      await db
        .query(
          "UPDATE blog_posts SET slug = $1, author_name = $2, status = $3, featured_image = $4, read_time = $5, is_featured = $6 WHERE id = $7",
          [slug, authorName, status, node.image || null, readTime, 0, postId]
        )
        .catch(() => {});

      if (shouldSyncSocial) {
        // Publish at most the 1st imported story immediately; queue the rest for 30m anti-spam drip delivery
        const socialItems = await syncBlogToSocialChannels(
          {
            id: postId,
            title: cleanTitle,
            slug,
            excerpt,
            content,
            category: resolvedCategory,
            tags,
            status,
            author_name: authorName,
            featured_image: node.image || null,
          },
          {
            queueOnly: status === "published" && importedPosts.length >= 1,
          }
        );
        socialGeneratedCount += socialItems.length;
      }
    }

    existingSlugs.add(slug);
    existingTitles.add(cleanTitle.toLowerCase());
    importedPosts.push({
      id: String(postId || slug),
      title: cleanTitle,
      slug,
      category: resolvedCategory,
      status,
    });
  }

  const nowIso = new Date().toISOString();
  const updatedAuto = await saveAutomationConfig({
    lastRunAt: nowIso,
    lastImportedCount: importedPosts.length,
    lastSkippedCount: skippedCount,
    lastSocialCount: socialGeneratedCount,
    lastError: null,
  });

  if (importedPosts.length > 0) {
    await triggerMainSiteSync().catch(() => {});
    await createNotification(
      null,
      "info",
      "Omnichannel Content Synced",
      `Imported ${importedPosts.length} blog article${importedPosts.length === 1 ? "" : "s"} and populated ${socialGeneratedCount} Instagram & Facebook post${socialGeneratedCount === 1 ? "" : "s"}.`,
      "/blogs"
    ).catch(() => {});
  }

  // Ensure any existing published blogs also have their IG & FB Reels populated and queued
  if (shouldSyncSocial) {
    await autoBackfillAndQueueReels().catch(() => {});
    triggerBackgroundReelWorker();
  }

  return {
    importedCount: importedPosts.length,
    skippedCount,
    socialGeneratedCount,
    posts: importedPosts,
    automation: updatedAuto,
  };
  } finally {
    await releaseDistributedLock("daily_dev_automation");
  }
}

let automationTimer = null;

async function scheduleAutomationTimer() {
  if (automationTimer) {
    clearInterval(automationTimer);
    automationTimer = null;
  }
  const cfg = await loadAutomationConfig();
  if (cfg.enabled) {
    // Poll every 60s and check SQL lastRunAt so multiple Hostinger workers never double-fire
    automationTimer = setInterval(async () => {
      try {
        const latestCfg = await loadAutomationConfig();
        if (!latestCfg.enabled) return;
        const mins = Math.max(15, Number(latestCfg.intervalMinutes) || 360);
        const lastRunMs = latestCfg.lastRunAt ? new Date(latestCfg.lastRunAt).getTime() : 0;
        if (lastRunMs && Date.now() - lastRunMs < mins * 60 * 1000) {
          return;
        }
        await runDailyDevAutomation({
          maxPerRun: latestCfg.maxPerRun,
          autoPublish: latestCfg.autoPublish,
          categoryOverride: latestCfg.categoryOverride,
          autoPopulateSocial: latestCfg.autoPopulateSocial !== false,
        });
      } catch (err) {
        console.error("Scheduled daily.dev automation error:", err.message);
        await saveAutomationConfig({ lastError: err.message }).catch(() => {});
      }
    }, 60 * 1000);
  }
}

async function healRateLimitedSocialPosts() {
  await ensureSocialPostsTable();
  const res = await db.query(
    "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts ORDER BY id DESC"
  );
  const rows = res.rows || [];
  let healedCount = 0;
  let fbRateLimitedSeen = false;
  let igRateLimitedSeen = false;
  let queuedIg = 0;
  let queuedFb = 0;

  for (const row of rows) {
    const parsed = parseSocialRow(row);
    if (parsed.lastDispatchError && isMetaRateLimitError(parsed.lastDispatchError)) {
      const isIg = parsed.platform === "instagram";
      if (isIg) igRateLimitedSeen = true;
      else fbRateLimitedSeen = true;

      // Queue only the newest 3 posts per platform for paced auto-delivery; keep older backfill items as clean drafts
      const shouldQueue = isIg ? queuedIg < 3 : queuedFb < 3;
      if (shouldQueue) {
        if (isIg) queuedIg += 1;
        else queuedFb += 1;
      }

      const nextStatus = shouldQueue ? "queued" : "draft";
      const nextPayload = {
        ...parsed,
        status: nextStatus,
        lastDispatchError: null,
        queuedReason: shouldQueue
          ? "Queued for paced auto-publishing after Meta anti-spam cooldown clears (1 post every 30m)."
          : null,
        updatedAt: new Date().toISOString(),
      };
      await db
        .query(
          "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
          [nextPayload.title, nextPayload.caption, nextStatus, JSON.stringify(nextPayload), row.id]
        )
        .catch(() => {});
      healedCount += 1;
    }
  }

  if (fbRateLimitedSeen || igRateLimitedSeen) {
    const cfg = await loadSocialConfig();
    const cooldownTarget = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await saveSocialConfig({
      facebookCooldownUntil:
        fbRateLimitedSeen &&
        (!cfg.facebookCooldownUntil ||
          new Date(cfg.facebookCooldownUntil).getTime() < Date.now())
          ? cooldownTarget
          : cfg.facebookCooldownUntil,
      instagramCooldownUntil:
        igRateLimitedSeen &&
        (!cfg.instagramCooldownUntil ||
          new Date(cfg.instagramCooldownUntil).getTime() < Date.now())
          ? cooldownTarget
          : cfg.instagramCooldownUntil,
      lastDispatchError: null,
    });
  }

  return healedCount;
}

async function autoBackfillAndQueueReels() {
  const gotLock = await acquireDistributedLock("auto_backfill_reels", 90 * 1000);
  if (!gotLock) return 0;

  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();
    const mode = String(socialCfg.socialPublishFormat || "images_and_reels").toLowerCase();
    const formatAllowsImages = mode !== "reels_only";
    const formatAllowsReels = mode === "images_and_reels" || mode === "reels_only";

    const wantIg = formatAllowsImages && socialCfg.autoPopulateInstagram !== false;
    const wantFb = formatAllowsImages && socialCfg.autoPopulateFacebook !== false;
    const wantIgReels = formatAllowsReels && socialCfg.autoPopulateInstagramReels !== false;
    const wantFbReels = formatAllowsReels && socialCfg.autoPopulateFacebookReels !== false;
    const wantThreads = socialCfg.autoPopulateThreads !== false;
    if (!wantIg && !wantFb && !wantIgReels && !wantFbReels && !wantThreads) return 0;

    const blogsRes = await db.query(
      `SELECT b.*, COALESCE(b.author_name, u.name, 'DevInquire Editorial') as author_name
       FROM blog_posts b
       LEFT JOIN users u ON b.author_id = u.id
       ORDER BY b.id DESC`
    );
    const blogs = blogsRes.rows || [];
    if (blogs.length === 0) return 0;

    const existingSocRes = await db.query(
      "SELECT id, blog_id, platform, status FROM social_posts"
    );
    const existingRows = existingSocRes.rows || [];
    const existingKeys = new Set(
      existingRows
        .filter((r) => r.blog_id !== null && r.blog_id !== undefined)
        .map((r) => `${r.platform}:${r.blog_id}`)
    );

    let queuedIgReelsCount = existingRows.filter(
      (r) => r.platform === "instagram_reel" && r.status === "queued"
    ).length;
    let queuedFbReelsCount = existingRows.filter(
      (r) => r.platform === "facebook_reel" && r.status === "queued"
    ).length;
    let queuedThreadsCount = existingRows.filter(
      (r) => r.platform === "threads" && r.status === "queued"
    ).length;

    const autoPubEnabled = socialCfg.autoPublishOnBlogPublish !== false;
    let createdCount = 0;

    for (const blog of blogs) {
      let parsedTags = blog.tags;
      if (typeof parsedTags === "string") {
        try {
          parsedTags = JSON.parse(parsedTags);
        } catch {
          parsedTags = [];
        }
      }
      const cleanBlog = {
        ...blog,
        tags: Array.isArray(parsedTags) ? parsedTags : [],
      };
      const isPubBlog =
        String(blog.status || "").toLowerCase() === "published" ||
        String(blog.status || "").toLowerCase() === "synced";
      const assignReelForBlog = mode === "images_and_reels" ? shouldBlogBeReel(cleanBlog) : mode === "reels_only";
      const blogWantsImage = mode === "images_and_reels" ? !assignReelForBlog : true;
      const blogWantsReel = mode === "images_and_reels" ? assignReelForBlog : true;

      if (wantIg && blogWantsImage && !existingKeys.has(`instagram:${blog.id}`) && !existingKeys.has(`instagram_reel:${blog.id}`)) {
        try {
          await upsertSocialPostForBlog(cleanBlog, "instagram", { skipExternalPublish: true });
          createdCount += 1;
        } catch (e) {
          console.warn("[SOCIAL-BACKFILL] instagram:", blog.id, e.message);
        }
      }

      if (wantFb && blogWantsImage && !existingKeys.has(`facebook:${blog.id}`) && !existingKeys.has(`facebook_reel:${blog.id}`)) {
        try {
          await upsertSocialPostForBlog(cleanBlog, "facebook", { skipExternalPublish: true });
          createdCount += 1;
        } catch (e) {
          console.warn("[SOCIAL-BACKFILL] facebook:", blog.id, e.message);
        }
      }

      if (wantIgReels && blogWantsReel && !existingKeys.has(`instagram_reel:${blog.id}`) && !existingKeys.has(`instagram:${blog.id}`)) {
        const shouldAutoQueue = autoPubEnabled && isPubBlog && queuedIgReelsCount < 5;
        try {
          await upsertSocialPostForBlog(cleanBlog, "instagram_reel", {
            lazyVideo: true,
            queueOnly: shouldAutoQueue,
            skipExternalPublish: !shouldAutoQueue,
          });
          if (shouldAutoQueue) queuedIgReelsCount += 1;
          createdCount += 1;
        } catch (e) {
          console.warn("[SOCIAL-BACKFILL] instagram_reel:", blog.id, e.message);
        }
      }

      if (wantFbReels && blogWantsReel && !existingKeys.has(`facebook_reel:${blog.id}`) && !existingKeys.has(`facebook:${blog.id}`)) {
        const shouldAutoQueue = autoPubEnabled && isPubBlog && queuedFbReelsCount < 5;
        try {
          await upsertSocialPostForBlog(cleanBlog, "facebook_reel", {
            lazyVideo: true,
            queueOnly: shouldAutoQueue,
            skipExternalPublish: !shouldAutoQueue,
          });
          if (shouldAutoQueue) queuedFbReelsCount += 1;
          createdCount += 1;
        } catch (e) {
          console.warn("[SOCIAL-BACKFILL] facebook_reel:", blog.id, e.message);
        }
      }

      if (wantThreads && !existingKeys.has(`threads:${blog.id}`)) {
        const shouldAutoQueue = autoPubEnabled && isPubBlog && queuedThreadsCount < 10;
        try {
          await upsertSocialPostForBlog(cleanBlog, "threads", {
            queueOnly: shouldAutoQueue,
            skipExternalPublish: !shouldAutoQueue,
          });
          if (shouldAutoQueue) queuedThreadsCount += 1;
          createdCount += 1;
        } catch (e) {
          console.warn("[SOCIAL-BACKFILL] threads:", blog.id, e.message);
        }
      }
    }

    return createdCount;
  } catch (err) {
    console.warn("[REEL-BACKFILL] Warning:", err.message);
    return 0;
  } finally {
    await releaseDistributedLock("auto_backfill_reels");
  }
}

let isReelRenderWorkerRunning = false;

async function processBackgroundReelRenders() {
  if (isReelRenderWorkerRunning) return;
  isReelRenderWorkerRunning = true;
  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();
    const socRes = await db.query(
      "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts ORDER BY id DESC LIMIT 40"
    );
    const reelRows = (socRes.rows || [])
      .map((r) => ({ raw: r, parsed: parseSocialRow(r) }))
      .filter((item) => isReelPlatform(item.parsed.platform));

    // Prioritize 'queued' Reels first so auto-publishing always has pre-rendered MP4 files ready
    reelRows.sort((a, b) => {
      const aQ = a.parsed.status === "queued" ? 0 : 1;
      const bQ = b.parsed.status === "queued" ? 0 : 1;
      if (aQ !== bQ) return aQ - bQ;
      return Number(b.raw.id) - Number(a.raw.id);
    });

    const seenKeys = new Set();
    let renderedInPass = 0;

    for (const item of reelRows) {
      if (renderedInPass >= 6) break;
      const key = item.parsed.blogId || item.parsed.id;
      if (seenKeys.has(String(key))) continue;
      seenKeys.add(String(key));

      const fname = item.parsed.videoUrl
        ? path.basename(item.parsed.videoUrl.split("?")[0])
        : `blog-${String(key).toLowerCase().replace(/[^a-z0-9-_]/g, "-")}.mp4`;
      const diskPath = path.join(REELS_DIR, fname);
      if (fs.existsSync(diskPath) && fs.statSync(diskPath).size > 10000) {
        continue;
      }

      let blogRow = null;
      if (item.parsed.blogId) {
        const bRes = await db
          .query("SELECT * FROM blog_posts WHERE id = $1 LIMIT 1", [item.parsed.blogId])
          .catch(() => ({ rows: [] }));
        blogRow = bRes.rows?.[0] || null;
      }

      try {
        await generateBlogReelVideo(
          blogRow || {
            id: key,
            title: item.parsed.title,
            excerpt: item.parsed.excerpt || item.parsed.caption,
            content: item.parsed.caption,
            category: item.parsed.category || "Engineering",
            tags: item.parsed.hashtags || [],
            featured_image: item.parsed.imageUrl || "",
          },
          { handle: socialCfg.instagramHandle || "@devinquire" }
        );
        renderedInPass += 1;
      } catch (err) {
        console.warn("[REEL-WORKER] Render error for", key, ":", err.message);
      }
    }
  } catch (err) {
    console.warn("[REEL-WORKER] Loop warning:", err.message);
  } finally {
    isReelRenderWorkerRunning = false;
  }
}

function triggerBackgroundReelWorker() {
  processBackgroundReelRenders().catch(() => {});
}

async function processSocialDripQueue() {
  const gotLock = await acquireDistributedLock("social_drip_queue", 4 * 60 * 1000);
  if (!gotLock) return;

  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();
    if (!isDailyPublishApproved(socialCfg)) {
      return;
    }
    const minGapMins = Math.max(10, Number(socialCfg.socialMinIntervalMinutes) || 120);
    const maxDailyPerPlatform = Math.max(1, Number(socialCfg.maxDailySocialPosts) || 10);
    const todayKey = getIstDayKey();

    for (const plt of ["facebook", "instagram", "threads"]) {
      const hasCreds =
        plt === "instagram"
          ? Boolean(socialCfg.instagramAccountId && socialCfg.instagramAccessToken)
          : plt === "threads"
          ? Boolean(socialCfg.threadsUserId && socialCfg.threadsAccessToken)
          : Boolean(socialCfg.facebookPageId && socialCfg.facebookAccessToken);
      const hasWebhook = Boolean(socialCfg.webhookUrl && String(socialCfg.webhookUrl).trim());
      if (!hasCreds && !hasWebhook) continue;

      const cooldownField =
        plt === "instagram"
          ? "instagramCooldownUntil"
          : plt === "threads"
          ? "threadsCooldownUntil"
          : "facebookCooldownUntil";
      const lastPubField =
        plt === "instagram"
          ? "lastInstagramPublishedAt"
          : plt === "threads"
          ? "lastThreadsPublishedAt"
          : "lastFacebookPublishedAt";
      const lastKindField = plt === "instagram" ? "lastInstagramKind" : "lastFacebookKind";

      const cooldownMs = socialCfg[cooldownField]
        ? new Date(socialCfg[cooldownField]).getTime()
        : 0;
      if (cooldownMs > Date.now()) continue;

      const lastPubMs = socialCfg[lastPubField]
        ? new Date(socialCfg[lastPubField]).getTime()
        : 0;
      if (lastPubMs && Date.now() - lastPubMs < minGapMins * 60 * 1000) continue;

      // Order newest first so fresh articles & Reels publish promptly, and alternate Image <-> Reel
      // while guaranteeing Blog Posts and Reels NEVER publish the same blog article on the same account.
      const allSocRes = await db.query(
        "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts ORDER BY id DESC"
      );
      const familyRows = (allSocRes.rows || []).filter((r) =>
        plt === "instagram"
          ? isInstagramFamily(r.platform)
          : plt === "threads"
          ? isThreadsFamily(r.platform)
          : isFacebookFamily(r.platform)
      );

      const publishedBlogIds = new Set();
      const publishedTitleSlugs = new Set();
      let publishedTodayCount = 0;
      for (const r of familyRows) {
        if (r.status === "published") {
          if (r.blog_id !== null && r.blog_id !== undefined) {
            publishedBlogIds.add(String(r.blog_id));
          }
          const tSlug = slugifyText(r.title || "");
          if (tSlug) publishedTitleSlugs.add(tSlug);
          const parsedPub = parseSocialRow(r);
          const pubTs = parsedPub.publishedAt || r.updated_at || parsedPub.updatedAt;
          if (pubTs && getIstDayKey(pubTs) === todayKey) {
            publishedTodayCount += 1;
          }
        }
      }

      // Enforce hard daily cap (default 10 posts/reels per day per platform)
      if (publishedTodayCount >= maxDailyPerPlatform) {
        continue;
      }

      const rawQueued = familyRows.filter((r) => r.status === "queued");
      const candidates = [];
      for (const r of rawQueued) {
        const bKey = r.blog_id !== null && r.blog_id !== undefined ? String(r.blog_id) : null;
        const tSlug = slugifyText(r.title || "");
        const alreadyPublishedInFamily =
          (bKey && publishedBlogIds.has(bKey)) || (tSlug && publishedTitleSlugs.has(tSlug));

        if (alreadyPublishedInFamily) {
          // Auto-demote duplicate queued format so the same blog is never posted twice (Post + Reel)
          const parsedDup = parseSocialRow(r);
          const demotedPayload = {
            ...parsedDup,
            status: "draft",
            queuedReason: null,
            lastDispatchError: null,
            updatedAt: new Date().toISOString(),
          };
          await db
            .query(
              "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
              [demotedPayload.title, demotedPayload.caption, "draft", JSON.stringify(demotedPayload), r.id]
            )
            .catch(() => {});
          continue;
        }
        candidates.push(r);
      }
      if (candidates.length === 0) continue;

      const preferReel = socialCfg[lastKindField] !== "reel";
      const preferredCandidate = candidates.find((r) =>
        preferReel ? isReelPlatform(r.platform) : !isReelPlatform(r.platform)
      );
      const nextQueuedRow = preferredCandidate || candidates[0];

      const parsed = parseSocialRow(nextQueuedRow);
      const dispatched = await dispatchToExternalSocial(parsed, socialCfg, {
        fromDripQueue: true,
      });

      if (dispatched.dispatched) {
        const nextPayload = {
          ...parsed,
          status: "published",
          dispatched: true,
          deliveryChannel: dispatched.deliveryChannel,
          externalPostId: dispatched.externalPostId,
          externalUrl: dispatched.externalUrl,
          publishedAt: dispatched.publishedAt,
          queuedReason: null,
          lastDispatchError: null,
          retryCount: 0,
          updatedAt: new Date().toISOString(),
        };
        await db.query(
          "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
          [
            nextPayload.title,
            nextPayload.caption,
            "published",
            JSON.stringify(nextPayload),
            nextQueuedRow.id,
          ]
        );

        // Immediately remove sibling format (Post <-> Reel) for this same blog from the queue
        const siblingPlt = getSiblingFormatPlatform(parsed.platform);
        if (siblingPlt && parsed.blogId) {
          const sibRow = familyRows.find(
            (r) =>
              r.platform === siblingPlt &&
              r.status === "queued" &&
              String(r.blog_id) === String(parsed.blogId)
          );
          if (sibRow) {
            const sibParsed = parseSocialRow(sibRow);
            const sibDemoted = {
              ...sibParsed,
              status: "draft",
              queuedReason: null,
              updatedAt: new Date().toISOString(),
            };
            await db
              .query(
                "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
                [sibDemoted.title, sibDemoted.caption, "draft", JSON.stringify(sibDemoted), sibRow.id]
              )
              .catch(() => {});
          }
        }
      } else if (dispatched.crossFormatDuplicate) {
        const demotedPayload = {
          ...parsed,
          status: "draft",
          queuedReason: null,
          lastDispatchError: null,
          updatedAt: new Date().toISOString(),
        };
        await db
          .query(
            "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
            [demotedPayload.title, demotedPayload.caption, "draft", JSON.stringify(demotedPayload), nextQueuedRow.id]
          )
          .catch(() => {});
      } else if (!dispatched.deferredToQueue) {
        // Prevent any permanently failing post/image from blocking subsequent Reels in the drip queue
        const attempts = Number(parsed.retryCount || 0) + 1;
        const moveOutOfQueue = attempts >= 2 || Boolean(dispatched.notConfigured);
        const nextStatus = moveOutOfQueue ? "draft" : "queued";
        const failPayload = {
          ...parsed,
          status: nextStatus,
          retryCount: attempts,
          queuedReason: moveOutOfQueue
            ? null
            : `Retrying automatically on next drip cycle (attempt ${attempts}/2).`,
          lastDispatchError:
            dispatched.error || "Automated Meta publish failed — moved to Drafts.",
          updatedAt: new Date().toISOString(),
        };
        await db.query(
          "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
          [
            failPayload.title,
            failPayload.caption,
            nextStatus,
            JSON.stringify(failPayload),
            nextQueuedRow.id,
          ]
        );
      }
    }
  } catch (err) {
    console.warn("[DRIP-QUEUE] Social drip check warning:", err.message);
  } finally {
    await releaseDistributedLock("social_drip_queue");
  }
}

let dripQueueTimer = null;
let reelWorkerTimer = null;

function startDripQueueScheduler() {
  if (dripQueueTimer) clearInterval(dripQueueTimer);
  if (reelWorkerTimer) clearInterval(reelWorkerTimer);

  // Run background MP4 pre-renderer every 45s and drip publisher every 90s
  reelWorkerTimer = setInterval(() => {
    triggerBackgroundReelWorker();
  }, 45 * 1000);

  dripQueueTimer = setInterval(() => {
    processSocialDripQueue().catch(() => {});
  }, 90 * 1000);

  setTimeout(() => {
    processSocialDripQueue().catch(() => {});
  }, 12 * 1000);
}

async function reconcileCrossFormatQueue() {
  try {
    await ensureSocialPostsTable();
    const res = await db.query(
      "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts ORDER BY id DESC"
    );
    const rows = res.rows || [];
    let demoted = 0;

    for (const family of ["facebook", "instagram"]) {
      const famRows = rows.filter((r) =>
        family === "instagram" ? isInstagramFamily(r.platform) : isFacebookFamily(r.platform)
      );
      const publishedBlogs = new Set();
      for (const r of famRows) {
        if (r.status === "published" && r.blog_id !== null && r.blog_id !== undefined) {
          publishedBlogs.add(String(r.blog_id));
        }
      }

      // Group queued rows by blog_id within this platform family
      const queuedByBlog = new Map();
      for (const r of famRows) {
        if (r.status !== "queued" || r.blog_id === null || r.blog_id === undefined) continue;
        const bKey = String(r.blog_id);
        const list = queuedByBlog.get(bKey) || [];
        list.push(r);
        queuedByBlog.set(bKey, list);
      }

      for (const [bKey, qList] of queuedByBlog.entries()) {
        // 1. If already published in either Post or Reel format, demote all queued siblings to draft
        if (publishedBlogs.has(bKey)) {
          for (const r of qList) {
            const p = parseSocialRow(r);
            const next = { ...p, status: "draft", queuedReason: null, updatedAt: new Date().toISOString() };
            await db
              .query(
                "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
                [next.title, next.caption, "draft", JSON.stringify(next), r.id]
              )
              .catch(() => {});
            demoted += 1;
          }
          continue;
        }

        // 2. If queued in BOTH Post and Reel for the same blog, keep only the assigned format (even=Post, odd=Reel)
        if (qList.length > 1) {
          const wantReel = shouldBlogBeReel({ id: Number(bKey) });
          for (const r of qList) {
            const rowIsReel = isReelPlatform(r.platform);
            if (rowIsReel !== wantReel) {
              const p = parseSocialRow(r);
              const next = { ...p, status: "draft", queuedReason: null, updatedAt: new Date().toISOString() };
              await db
                .query(
                  "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
                  [next.title, next.caption, "draft", JSON.stringify(next), r.id]
                )
                .catch(() => {});
              demoted += 1;
            }
          }
        }
      }
    }
    return demoted;
  } catch (err) {
    console.warn("[CROSS-FORMAT-RECONCILE] Warning:", err.message);
    return 0;
  }
}

setTimeout(async () => {
  try {
    // One-time migration on live DB to apply 10/day caps per platform (Blog, IG, FB)
    const curAuto = await loadAutomationConfig();
    if (!curAuto.dailyQuota10Applied) {
      await saveAutomationConfig({
        intervalMinutes: 1440,
        maxPerRun: 10,
        maxDailyBlogs: 10,
        dailyQuota10Applied: true,
      }).catch(() => {});
    }
    const curSoc = await loadSocialConfig();
    if (!curSoc.dailyQuota10Applied) {
      await saveSocialConfig({
        maxDailySocialPosts: 10,
        socialMinIntervalMinutes: 120,
        dailyQuota10Applied: true,
      }).catch(() => {});
    }
    if (!curSoc.approvalWorkflow1Applied) {
      await saveSocialConfig({
        autoPopulateThreads: true,
        threadsHandle: curSoc.threadsHandle || curSoc.instagramHandle || "@devinquire",
        requireDailyApproval: true,
        approvalEmail: curSoc.approvalEmail || process.env.ADMIN_ALERT_EMAIL || "admin@devinquire.com",
        dailyApprovalSendHourIst: 9,
        approvalWorkflow1Applied: true,
      }).catch(() => {});
    }

    const gotCleanupLock = await acquireDistributedLock("startup_deduplicate", 60 * 1000);
    if (gotCleanupLock) {
      try {
        const cleaned = await deduplicateEditorialTables();
        const healed = await healRateLimitedSocialPosts();
        const demoted = await reconcileCrossFormatQueue();
        if (cleaned.removedBlogs > 0 || cleaned.removedSocial > 0 || healed > 0 || demoted > 0) {
          console.log(
            `[DEDUP] Cleaned ${cleaned.removedBlogs} dup blogs, ${cleaned.removedSocial} dup social posts, healed ${healed} rate-limited posts, deduplicated ${demoted} cross-format queued items.`
          );
        }
      } finally {
        await releaseDistributedLock("startup_deduplicate");
      }
    }
    const backfilledReels = await autoBackfillAndQueueReels();
    if (backfilledReels > 0) {
      console.log(`[REEL-BACKFILL] Auto-populated ${backfilledReels} IG & FB Reels from existing blogs.`);
    }
    triggerBackgroundReelWorker();
    startDripQueueScheduler();
    startDailyApprovalEmailScheduler();
    await scheduleAutomationTimer();
  } catch {
    // ignore on startup
  }
}, 4000);

// Get Blog Configuration API
router.get(configPaths, requireAuth, async (req, res) => {
  try {
    const config = db.getSettings("blog_config");
    return sendJsonResponse(res, "success", "Blog configuration retrieved.", config);
  } catch (err) {
    console.error("Blog Config Get Error:", err);
    return sendJsonResponse(res, "error", "Failed to load blog configuration.", null, 500);
  }
});

// Update Blog Configuration API (Admin Only)
router.post(configPaths, requireMutatingAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.categories === "string") {
      body.categories = body.categories
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
    }
    const updated = db.updateSettings("blog_config", body);
    return sendJsonResponse(res, "success", "Blog configuration saved.", updated);
  } catch (err) {
    console.error("Blog Config Save Error:", err);
    return sendJsonResponse(res, "error", "Failed to save blog configuration.", null, 500);
  }
});

// List Blog Posts API
router.get(listPaths, requireAuth, async (req, res) => {
  try {
    const query = `
            SELECT b.*, COALESCE(b.author_name, u.name, 'DevInquire Editorial') as author_name 
            FROM blog_posts b 
            LEFT JOIN users u ON b.author_id = u.id 
            ORDER BY b.created_at DESC
        `;
    const result = await db.query(query);
    const posts = result.rows || [];

    for (let post of posts) {
      if (typeof post.tags === "string") {
        try {
          post.tags = JSON.parse(post.tags);
        } catch {
          post.tags = [];
        }
      } else if (!post.tags) {
        post.tags = [];
      }
      if (!post.slug && post.title) {
        post.slug = String(post.title)
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "");
      }
    }

    return sendJsonResponse(res, "success", "Blog posts retrieved.", posts);
  } catch (err) {
    console.error("Blog List API Error:", err);
    return sendJsonResponse(
      res,
      "error",
      "Failed to retrieve blog posts.",
      null,
      500
    );
  }
});

// Create Blog Post API (also auto-populates Instagram & Facebook)
router.post(createPaths, requireMutatingAuth, async (req, res) => {
  const {
    title,
    excerpt,
    content,
    category,
    tags,
    status,
    slug,
    author_name,
    featured_image,
    read_time,
    is_featured,
    socialOptions,
  } = req.body || {};

  const blogConfig = db.getSettings("blog_config");
  const authorId = req.session?.user_id || 1;
  const postCategory =
    category ||
    (Array.isArray(blogConfig.categories) && blogConfig.categories[0]) ||
    "Engineering";
  const postTags = Array.isArray(tags) ? tags : [];
  const initialStatus = status || blogConfig.defaultStatus || "draft";

  if (!title) {
    return sendJsonResponse(res, "error", "Title required for blog post.");
  }

  const cleanTitle = String(title).trim();
  const resolvedSlug =
    slugifyText(slug || cleanTitle) || `post-${Date.now()}`;
  const createLockKey = `blog_create:${resolvedSlug}`;

  const gotCreateLock = await acquireDistributedLock(createLockKey, 60 * 1000);
  if (!gotCreateLock) {
    return sendJsonResponse(
      res,
      "error",
      "This article is already being saved/published — duplicate submission prevented.",
      null,
      409
    );
  }

  try {
    const tagsJson = JSON.stringify(postTags);
    const resolvedAuthor =
      author_name || blogConfig.defaultAuthor || "DevInquire Editorial";

    // Prevent duplicate blog_posts row if same slug or title already exists
    const existingBlogRes = await db.query(
      "SELECT id FROM blog_posts WHERE LOWER(slug) = LOWER($1) OR LOWER(title) = LOWER($2) LIMIT 1",
      [resolvedSlug, cleanTitle]
    );
    let postId = existingBlogRes.rows?.[0]?.id || null;

    if (!postId) {
      const query = `
            INSERT INTO blog_posts (title, excerpt, content, author_id, category, tags, slug, status) 
            VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'draft') 
            RETURNING id
        `;
      const result = await db.query(query, [
        cleanTitle,
        excerpt || null,
        content || null,
        authorId,
        postCategory,
        tagsJson,
        resolvedSlug,
        {
          slug: resolvedSlug,
          author_name: resolvedAuthor,
          status: initialStatus,
          featured_image: featured_image || null,
          read_time: read_time || 5,
          is_featured: Boolean(is_featured),
        },
      ]);
      postId = result.rows?.[0]?.id;
    } else {
      await db
        .query(
          "UPDATE blog_posts SET title = $1, excerpt = $2, content = $3, category = $4, tags = $5::jsonb WHERE id = $6",
          [cleanTitle, excerpt || null, content || null, postCategory, tagsJson, postId]
        )
        .catch(() => {});
    }

    if (postId) {
      await db
        .query(
          "UPDATE blog_posts SET slug = $1, author_name = $2, status = $3, featured_image = $4, read_time = $5, is_featured = $6 WHERE id = $7",
          [
            resolvedSlug,
            resolvedAuthor,
            initialStatus,
            featured_image || null,
            read_time || 5,
            Boolean(is_featured) ? 1 : 0,
            postId,
          ]
        )
        .catch(() => {});
    }

    const socialPosts = await syncBlogToSocialChannels(
      {
        id: postId,
        title: cleanTitle,
        slug: resolvedSlug,
        excerpt: excerpt || "",
        content: content || "",
        category: postCategory,
        tags: postTags,
        status: initialStatus,
        author_name: resolvedAuthor,
        featured_image: featured_image || null,
      },
      socialOptions || {}
    );

    if (initialStatus === "published") {
      await triggerMainSiteSync();
    }

    const liveDispatched = socialPosts.filter((sp) => sp.status === "published" && sp.dispatched);
    const queuedSocial = socialPosts.filter((sp) => sp.status === "queued");
    const socialErrors = socialPosts
      .filter((sp) => sp.lastDispatchError)
      .map((sp) => `${formatPlatformLabel(sp.platform)}: ${sp.lastDispatchError}`);

    const createMsg =
      initialStatus === "published"
        ? liveDispatched.length > 0 && socialErrors.length === 0
          ? `Published to Website Blog + Live on ${liveDispatched
              .map((s) => formatPlatformLabel(s.platform))
              .join(" & ")}!`
          : queuedSocial.length > 0 && socialErrors.length === 0
          ? `Published to Website Blog + queued for paced auto-publish on ${queuedSocial
              .map((s) => formatPlatformLabel(s.platform))
              .join(" & ")}.`
          : socialErrors.length > 0
          ? `Blog published live. Social status: ${socialErrors.join(" | ")}`
          : "Blog published and social drafts populated."
        : "Blog draft saved and social posts populated.";

    return sendJsonResponse(res, "success", createMsg, {
      id: postId,
      slug: resolvedSlug,
      socialPosts,
      socialWarnings: socialErrors,
    });
  } catch (err) {
    console.error("Blog Create API Error:", err);
    return sendJsonResponse(
      res,
      "error",
      "Failed to save blog post.",
      null,
      500
    );
  } finally {
    await releaseDistributedLock(createLockKey);
  }
});

async function triggerMainSiteSync() {
  const blogConfig = db.getSettings("blog_config");
  if (blogConfig.autoSyncOnPublish === false) {
    return false;
  }
  const baseSite = (blogConfig.siteUrl || "https://devinquire.com").replace(/\/$/, "");
  const token = process.env.SYNC_WEBHOOK_SECRET || "devinquire-secret-token-123";
  const webhookUrl =
    process.env.MAINSITE_SYNC_WEBHOOK_URL ||
    process.env.FRONTEND_WEBHOOK_URL ||
    `${baseSite}/api/sync-posts?token=${encodeURIComponent(token)}`;

  try {
    const response = await fetch(webhookUrl, {
      method: "GET",
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Sync Blog Post API (Publish + Website Webhook + Instagram & Facebook Sync)
router.post(syncPaths, requireMutatingAuth, async (req, res) => {
  const { id } = req.body;

  if (!id) {
    return sendJsonResponse(res, "error", "Post ID required for sync.");
  }

  try {
    await db.query("UPDATE blog_posts SET status = 'published' WHERE id = $1", [id]);

    // Fetch updated blog row to sync & publish to Instagram and Facebook
    const postRes = await db.query("SELECT * FROM blog_posts WHERE id = $1 LIMIT 1", [id]);
    const blogRow = postRes.rows?.[0];
    let socialSynced = [];
    if (blogRow) {
      socialSynced = await syncBlogToSocialChannels(
        { ...blogRow, status: "published" },
        { forcePublish: true }
      );
    }

    const syncedOk = await triggerMainSiteSync();
    const liveSocial = socialSynced.filter((sp) => sp.status === "published" && sp.dispatched);
    const queuedSocial = socialSynced.filter((sp) => sp.status === "queued");
    const socialErrors = socialSynced
      .filter((sp) => sp.lastDispatchError)
      .map((sp) => `${formatPlatformLabel(sp.platform)}: ${sp.lastDispatchError}`);

    let syncMsg = syncedOk
      ? "Article published to live website"
      : "Article published on Editorial Ledger";

    if (liveSocial.length > 0) {
      syncMsg += ` + published live on ${liveSocial
        .map((s) => formatPlatformLabel(s.platform))
        .join(" & ")}!`;
    } else if (queuedSocial.length > 0) {
      syncMsg += ` + queued for paced auto-publish on ${queuedSocial
        .map((s) => formatPlatformLabel(s.platform))
        .join(" & ")}.`;
    }
    if (socialErrors.length > 0) {
      syncMsg += ` (Social note: ${socialErrors.join(" | ")})`;
    }

    return sendJsonResponse(res, "success", syncMsg, {
      socialPosts: socialSynced,
      socialWarnings: socialErrors,
    });
  } catch (err) {
    console.error("Blog Sync API Error:", err);
    return sendJsonResponse(res, "error", "Failed to sync article.", null, 500);
  }
});

// Update Blog Post API
router.post(updatePaths, requireMutatingAuth, async (req, res) => {
  const {
    id,
    title,
    excerpt,
    content,
    category,
    tags,
    status,
    slug,
    author_name,
    featured_image,
    read_time,
    is_featured,
    socialOptions,
  } = req.body || {};

  if (!id) {
    return sendJsonResponse(res, "error", "Post ID required for update.");
  }

  try {
    const updates = [];
    const params = [];
    let paramCount = 1;

    if (title !== undefined) {
      updates.push(`title = $${paramCount++}`);
      params.push(title);
    }
    if (excerpt !== undefined) {
      updates.push(`excerpt = $${paramCount++}`);
      params.push(excerpt);
    }
    if (content !== undefined) {
      updates.push(`content = $${paramCount++}`);
      params.push(content);
    }
    if (category !== undefined) {
      updates.push(`category = $${paramCount++}`);
      params.push(category);
    }
    if (tags !== undefined) {
      updates.push(`tags = $${paramCount++}::jsonb`);
      params.push(JSON.stringify(Array.isArray(tags) ? tags : []));
    }
    if (status !== undefined) {
      updates.push(`status = $${paramCount++}`);
      params.push(status);
    }
    if (slug !== undefined) {
      updates.push(`slug = $${paramCount++}`);
      params.push(slug);
    }
    if (author_name !== undefined) {
      updates.push(`author_name = $${paramCount++}`);
      params.push(author_name);
    }
    if (featured_image !== undefined) {
      updates.push(`featured_image = $${paramCount++}`);
      params.push(featured_image);
    }
    if (read_time !== undefined) {
      updates.push(`read_time = $${paramCount++}`);
      params.push(read_time);
    }
    if (is_featured !== undefined) {
      updates.push(`is_featured = $${paramCount++}`);
      params.push(Boolean(is_featured));
    }

    if (updates.length === 0) {
      return sendJsonResponse(res, "error", "No update parameters provided.");
    }
    params.push(id);

    const query = `UPDATE blog_posts SET ${updates.join(", ")} WHERE id = $${paramCount}`;
    await db.query(query, params);

    const socialCfg = await loadSocialConfig();

    let socialPosts = [];
    if (socialCfg.autoSyncOnBlogUpdate !== false || socialOptions) {
      const updatedRes = await db.query("SELECT * FROM blog_posts WHERE id = $1 LIMIT 1", [id]);
      const updatedBlog = updatedRes.rows?.[0];
      if (updatedBlog) {
        socialPosts = await syncBlogToSocialChannels(updatedBlog, socialOptions || {});
      }
    }

    await triggerMainSiteSync();

    return sendJsonResponse(res, "success", "Blog post updated successfully.", {
      socialPosts,
    });
  } catch (err) {
    console.error("Blog Update API Error:", err);
    return sendJsonResponse(
      res,
      "error",
      "Failed to update blog post.",
      null,
      500
    );
  }
});

// Delete Blog Post API
router.post(deletePaths, requireMutatingAuth, async (req, res) => {
  const { id } = req.body;

  if (!id) {
    return sendJsonResponse(res, "error", "Post ID required for deletion.");
  }

  try {
    await ensureSocialPostsTable();
    await db.query("DELETE FROM blog_posts WHERE id = $1", [id]);
    await db.query("DELETE FROM social_posts WHERE blog_id = $1", [id]).catch(() => {});
    await triggerMainSiteSync();
    return sendJsonResponse(res, "success", "Blog post and linked social posts deleted.");
  } catch (err) {
    console.error("Blog Delete API Error:", err);
    return sendJsonResponse(
      res,
      "error",
      "Failed to delete blog post.",
      null,
      500
    );
  }
});

// Deduplicate Existing Blog & Social Posts on Demand
router.post(deduplicatePaths, requireMutatingAuth, async (req, res) => {
  try {
    const cleaned = await deduplicateEditorialTables();
    return sendJsonResponse(
      res,
      "success",
      cleaned.removedBlogs > 0 || cleaned.removedSocial > 0
        ? `Removed ${cleaned.removedBlogs} duplicate blog post${cleaned.removedBlogs === 1 ? "" : "s"} and ${cleaned.removedSocial} duplicate social post${cleaned.removedSocial === 1 ? "" : "s"}.`
        : "No duplicate blog or social posts found — all channels are clean.",
      cleaned
    );
  } catch (err) {
    console.error("Blog Deduplicate Error:", err);
    return sendJsonResponse(res, "error", "Failed to deduplicate posts.", null, 500);
  }
});

// Get Daily.dev Blog Automation Status
router.get(automationStatusPaths, requireAuth, async (req, res) => {
  try {
    const cfg = await loadAutomationConfig();
    return sendJsonResponse(res, "success", "Blog automation status retrieved.", cfg);
  } catch (err) {
    console.error("Blog Automation Status Error:", err);
    return sendJsonResponse(res, "error", "Failed to load automation status.", null, 500);
  }
});

// Save Daily.dev Blog Automation Workflow Config (Admin Only)
router.post(automationConfigPaths, requireMutatingAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const current = await loadAutomationConfig();
    const nextCfg = {
      ...current,
      enabled: Boolean(body.enabled),
      intervalMinutes: Math.max(15, Number(body.intervalMinutes) || 1440),
      autoPublish: body.autoPublish !== undefined ? Boolean(body.autoPublish) : current.autoPublish,
      maxPerRun: Math.min(25, Math.max(1, Number(body.maxPerRun) || current.maxPerRun || 10)),
      maxDailyBlogs: Math.min(50, Math.max(1, Number(body.maxDailyBlogs) || current.maxDailyBlogs || 10)),
      dailyQuota10Applied: true,
      categoryOverride: body.categoryOverride || current.categoryOverride || "Auto",
      autoPopulateSocial:
        body.autoPopulateSocial !== undefined
          ? Boolean(body.autoPopulateSocial)
          : current.autoPopulateSocial !== false,
    };
    const updated = await saveAutomationConfig(nextCfg);
    await scheduleAutomationTimer();
    return sendJsonResponse(res, "success", "Omnichannel automation workflow saved.", updated);
  } catch (err) {
    console.error("Blog Automation Config Error:", err);
    return sendJsonResponse(res, "error", "Failed to save automation workflow.", null, 500);
  }
});

// Trigger Daily.dev Tech News Sync Immediately (Blog + Instagram + Facebook)
router.post(automationRunPaths, requireMutatingAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const saved = await loadAutomationConfig();
    const result = await runDailyDevAutomation({
      maxPerRun: body.maxPerRun || saved.maxPerRun || 10,
      autoPublish: body.autoPublish !== undefined ? Boolean(body.autoPublish) : saved.autoPublish,
      categoryOverride: body.categoryOverride || saved.categoryOverride || "Auto",
      autoPopulateSocial:
        body.autoPopulateSocial !== undefined
          ? Boolean(body.autoPopulateSocial)
          : saved.autoPopulateSocial !== false,
      authorId: req.session?.user_id || 1,
    });
    if (result.dailyLimitReached) {
      return sendJsonResponse(
        res,
        "success",
        `Daily blog limit reached (${saved.maxDailyBlogs || 10}/${saved.maxDailyBlogs || 10} published today). Next automated pull runs tomorrow.`,
        result
      );
    }
    if (result.alreadyRunning) {
      return sendJsonResponse(
        res,
        "success",
        "Automation sync is already running in progress — duplicate run prevented.",
        result
      );
    }
    return sendJsonResponse(
      res,
      "success",
      `Imported ${result.importedCount} article${result.importedCount === 1 ? "" : "s"} & populated ${result.socialGeneratedCount} Instagram/Facebook post${result.socialGeneratedCount === 1 ? "" : "s"} (${result.skippedCount} duplicates skipped).`,
      result
    );
  } catch (err) {
    console.error("Blog Automation Run Error:", err);
    await saveAutomationConfig({
      lastError: err.message || "Sync failed",
    }).catch(() => {});
    return sendJsonResponse(
      res,
      "error",
      `Failed to pull from daily.dev: ${err.message}`,
      null,
      500
    );
  }
});

/* ============================================================
 *  Instagram & Facebook Omnichannel Studio Endpoints
 * ============================================================ */

// List Social Posts (Instagram & Facebook)
router.get(socialListPaths, requireAuth, async (req, res) => {
  try {
    await ensureSocialPostsTable();
    const platform = req.query?.platform
      ? String(req.query.platform).trim().toLowerCase()
      : null;

    const result = platform
      ? await db.query(
          "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE platform = $1 ORDER BY id DESC LIMIT 120",
          [platform]
        )
      : await db.query(
          "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts ORDER BY id DESC LIMIT 400"
        );

    const items = (result.rows || []).map(parseSocialRow);
    return sendJsonResponse(res, "success", "Social posts retrieved.", items);
  } catch (err) {
    console.error("Social List API Error:", err);
    return sendJsonResponse(res, "error", "Failed to retrieve social posts.", null, 500);
  }
});

// Create or Update Social Post (or Cross-Post to Instagram + Facebook)
router.post(socialSavePaths, requireMutatingAuth, async (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const caption = String(body.caption || "").trim();

  if (!title && !caption) {
    return sendJsonResponse(res, "error", "Title or caption is required.", null, 400);
  }

  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();
    const blogCfg = db.getSettings("blog_config") || {};
    const targetPlatforms = Array.isArray(body.platforms) && body.platforms.length > 0
      ? body.platforms.map((p) => String(p).toLowerCase())
      : [String(body.platform || "instagram").toLowerCase()];

    const savedPosts = [];
    const dispatchErrors = [];

    for (const plt of targetPlatforms) {
      if (!VALID_SOCIAL_PLATFORMS.has(plt)) continue;

      const hashtags = Array.isArray(body.hashtags)
        ? body.hashtags.map(normalizeHashtag).filter(Boolean)
        : typeof body.hashtags === "string"
        ? body.hashtags
            .split(/[\s,]+/)
            .map(normalizeHashtag)
            .filter(Boolean)
        : buildHashtags([], body.category || "Engineering", socialCfg.defaultHashtags);

      let finalStatus = body.status === "published" && !body.publishNow ? "published" : "draft";
      const existingId = targetPlatforms.length === 1 && body.id ? body.id : null;

      let existingParsed = {};
      if (existingId) {
        const existingRes = await db.query(
          "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE id = $1 LIMIT 1",
          [existingId]
        );
        if (existingRes.rows?.[0]) {
          existingParsed = parseSocialRow(existingRes.rows[0]);
        }
      }

      const resolvedTitle = title || caption.split("\n")[0].slice(0, 120) || "Social Post";
      const baseSite = String(blogCfg.siteUrl || "https://devinquire.com").replace(/\/$/, "");
      const cleanSite = baseSite.includes("localhost") ? "https://devinquire.com" : baseSite;
      const isReel = isReelPlatform(plt);

      let reelVideoUrl = body.videoUrl || existingParsed.videoUrl || undefined;
      let reelPosterUrl = body.posterUrl || existingParsed.posterUrl || undefined;
      if (isReel && (!reelVideoUrl || body.forceRegenerateVideo)) {
        const customKey = body.blogId || existingId || `custom-${Date.now()}`;
        const rendered = await generateBlogReelVideo(
          {
            id: customKey,
            title: resolvedTitle,
            excerpt: caption || resolvedTitle,
            content: caption || resolvedTitle,
            category: body.category || existingParsed.category || "Engineering",
            tags: hashtags,
            featured_image: body.imageUrl || existingParsed.imageUrl || "",
          },
          {
            handle: socialCfg.instagramHandle || "@devinquire",
            forceRegenerate: true,
          }
        );
        reelVideoUrl = `/api/public/reels/${rendered.mp4Filename}`;
        reelPosterUrl = `/api/public/reels/${rendered.posterFilename}`;
      }

      const payloadObj = {
        ...existingParsed,
        platform: plt,
        mediaType: isReel ? "reel" : "image",
        blogId: body.blogId || existingParsed.blogId || null,
        title: resolvedTitle,
        caption: caption || resolvedTitle,
        hashtags,
        imageUrl: body.imageUrl !== undefined ? body.imageUrl : existingParsed.imageUrl || "",
        videoUrl: reelVideoUrl,
        posterUrl: reelPosterUrl,
        durationSec: isReel ? 14 : undefined,
        articleUrl:
          body.articleUrl !== undefined
            ? body.articleUrl
            : existingParsed.articleUrl || cleanSite,
        category: body.category || existingParsed.category || "Engineering",
        authorName:
          body.authorName ||
          existingParsed.authorName ||
          blogCfg.defaultAuthor ||
          "DevInquire Editorial",
        accountHandle: isInstagramFamily(plt)
          ? socialCfg.instagramHandle || "@devinquire"
          : socialCfg.facebookPageName || "DevInquire",
        status: finalStatus,
        customEdited: true,
        updatedAt: new Date().toISOString(),
      };

      if (body.publishNow) {
        const freshCfg = await loadSocialConfig();
        const dispatched = await dispatchToExternalSocial(payloadObj, freshCfg, {
          manualPublish: true,
        });
        if (dispatched.dispatched) {
          finalStatus = "published";
          payloadObj.status = "published";
          payloadObj.dispatched = true;
          payloadObj.deliveryChannel = dispatched.deliveryChannel;
          payloadObj.externalPostId = dispatched.externalPostId;
          payloadObj.externalUrl = dispatched.externalUrl;
          payloadObj.publishedAt = dispatched.publishedAt;
          payloadObj.queuedReason = null;
          payloadObj.lastDispatchError = null;
        } else if (dispatched.deferredToQueue) {
          finalStatus = "queued";
          payloadObj.status = "queued";
          payloadObj.queuedReason =
            dispatched.queueNote ||
            "Queued in Anti-Spam Drip Scheduler — will auto-publish once Meta cooldown clears.";
          payloadObj.lastDispatchError = null;
        } else {
          finalStatus = "draft";
          payloadObj.status = "draft";
          payloadObj.lastDispatchError = dispatched.error;
          dispatchErrors.push(
            `${formatPlatformLabel(plt)}: ${
              dispatched.error || "Publish failed"
            }`
          );
        }
      }

      const payloadStr = JSON.stringify(payloadObj);

      let recordId = existingId;
      if (existingId) {
        await db.query(
          "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
          [resolvedTitle, payloadObj.caption, finalStatus, payloadStr, existingId]
        );
      } else {
        const ins = await db.query(
          "INSERT INTO social_posts (blog_id, platform, title, caption, status, payload) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
          [
            payloadObj.blogId ? Number(payloadObj.blogId) : null,
            plt,
            resolvedTitle,
            payloadObj.caption,
            finalStatus,
            payloadStr,
          ]
        );
        recordId = ins.rows?.[0]?.id;
      }

      savedPosts.push({
        ...payloadObj,
        id: String(recordId || Date.now()),
      });
    }

    if (body.publishNow && dispatchErrors.length > 0) {
      return sendJsonResponse(
        res,
        "error",
        `Saved draft, but live publish failed — ${dispatchErrors.join(" | ")}`,
        { posts: savedPosts, errors: dispatchErrors },
        400
      );
    }

    const queuedSaved = savedPosts.filter((p) => p.status === "queued");
    return sendJsonResponse(
      res,
      "success",
      body.publishNow
        ? queuedSaved.length > 0
          ? queuedSaved[0].queuedReason ||
            `Queued for paced auto-publish on ${queuedSaved
              .map((p) => formatPlatformLabel(p.platform))
              .join(" & ")}.`
          : `Published live to ${savedPosts
              .map((p) => formatPlatformLabel(p.platform))
              .join(" & ")}!`
        : "Social post saved.",
      {
        posts: savedPosts,
      }
    );
  } catch (err) {
    console.error("Social Save API Error:", err);
    return sendJsonResponse(res, "error", "Failed to save social post.", null, 500);
  }
});

// Publish / Dispatch Social Post Immediately
router.post(socialPublishPaths, requireMutatingAuth, async (req, res) => {
  const { id } = req.body || {};
  if (!id) {
    return sendJsonResponse(res, "error", "Social post ID required.", null, 400);
  }

  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();
    const foundRes = await db.query(
      "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE id = $1 LIMIT 1",
      [id]
    );
    const row = foundRes.rows?.[0];
    if (!row) {
      return sendJsonResponse(res, "error", "Social post not found.", null, 404);
    }

    const parsed = parseSocialRow(row);
    const dispatched = await dispatchToExternalSocial(parsed, socialCfg, {
      manualPublish: true,
    });
    const platformLabel = formatPlatformLabel(parsed.platform);

    if (dispatched.deferredToQueue) {
      const queuedPayload = {
        ...parsed,
        status: "queued",
        queuedReason:
          dispatched.queueNote ||
          `Queued for automatic paced publishing on ${platformLabel}.`,
        lastDispatchError: null,
        updatedAt: new Date().toISOString(),
      };
      await db.query(
        "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
        [queuedPayload.title, queuedPayload.caption, "queued", JSON.stringify(queuedPayload), row.id]
      );
      return sendJsonResponse(
        res,
        "success",
        queuedPayload.queuedReason,
        queuedPayload
      );
    }

    if (!dispatched.dispatched) {
      const failedPayload = {
        ...parsed,
        status: "draft",
        lastDispatchError: dispatched.error || `Could not publish to ${platformLabel}.`,
        updatedAt: new Date().toISOString(),
      };
      await db.query(
        "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
        [failedPayload.title, failedPayload.caption, "draft", JSON.stringify(failedPayload), row.id]
      );
      return sendJsonResponse(
        res,
        "error",
        dispatched.error || `Failed to publish to ${platformLabel}.`,
        failedPayload,
        400
      );
    }

    const nextPayload = {
      ...parsed,
      status: "published",
      dispatched: true,
      deliveryChannel: dispatched.deliveryChannel,
      externalPostId: dispatched.externalPostId,
      externalUrl: dispatched.externalUrl,
      publishedAt: dispatched.publishedAt,
      lastDispatchError: null,
      updatedAt: new Date().toISOString(),
    };

    await db.query(
      "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
      [nextPayload.title, nextPayload.caption, "published", JSON.stringify(nextPayload), row.id]
    );

    const msg =
      dispatched.deliveryChannel === "meta_graph_api"
        ? `${platformLabel} post published live on ${platformLabel}!`
        : `${platformLabel} post published via automation webhook!`;

    return sendJsonResponse(res, "success", msg, nextPayload);
  } catch (err) {
    console.error("Social Publish API Error:", err);
    return sendJsonResponse(res, "error", "Failed to publish social post.", null, 500);
  }
});

// Delete Social Post
router.post(socialDeletePaths, requireMutatingAuth, async (req, res) => {
  const { id } = req.body || {};
  if (!id) {
    return sendJsonResponse(res, "error", "Social post ID required.", null, 400);
  }

  try {
    await ensureSocialPostsTable();
    await db.query("DELETE FROM social_posts WHERE id = $1", [id]);
    return sendJsonResponse(res, "success", "Social post deleted.");
  } catch (err) {
    console.error("Social Delete API Error:", err);
    return sendJsonResponse(res, "error", "Failed to delete social post.", null, 500);
  }
});

// Populate / Sync All Existing Blogs to Instagram & Facebook (Images + Short Video Reels)
router.post(socialPopulateAllPaths, requireMutatingAuth, async (req, res) => {
  const {
    forceOverwrite = false,
    includeReels = true,
    reelsOnly = false,
    autoQueuePublish = true,
  } = req.body || {};
  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();
    const shouldQueueNewReels =
      autoQueuePublish !== false && socialCfg.autoPublishOnBlogPublish !== false;

    const blogsRes = await db.query(
      `SELECT b.*, COALESCE(b.author_name, u.name, 'DevInquire Editorial') as author_name
       FROM blog_posts b
       LEFT JOIN users u ON b.author_id = u.id
       ORDER BY b.id DESC`
    );
    const blogs = blogsRes.rows || [];
    let totalSynced = 0;

    for (let idx = 0; idx < blogs.length; idx++) {
      const blog = blogs[idx];
      let parsedTags = blog.tags;
      if (typeof parsedTags === "string") {
        try {
          parsedTags = JSON.parse(parsedTags);
        } catch {
          parsedTags = [];
        }
      }
      const isPub =
        String(blog.status || "").toLowerCase() === "published" ||
        String(blog.status || "").toLowerCase() === "synced";
      const queueThisBlog = shouldQueueNewReels && isPub && idx < 5;

      // Render MP4s asynchronously in the background worker so HTTP response returns in <1s
      // When populating both Posts + Reels, split blogs (even = Post, odd = Reel) so both formats use different articles
      const splitFormats = !reelsOnly && Boolean(includeReels);
      const assignReel = splitFormats ? shouldBlogBeReel(blog) : Boolean(reelsOnly);
      let synced = [];
      try {
        synced = await syncBlogToSocialChannels(
        {
          ...blog,
          tags: Array.isArray(parsedTags) ? parsedTags : [],
        },
        {
          enableInstagram: splitFormats ? !assignReel : !reelsOnly,
          enableFacebook: splitFormats ? !assignReel : !reelsOnly,
          enableInstagramReel: splitFormats ? assignReel : Boolean(includeReels || reelsOnly),
          enableFacebookReel: splitFormats ? assignReel : Boolean(includeReels || reelsOnly),
          enableThreads: !reelsOnly,
          lazyVideo: true,
          forceOverwrite: Boolean(forceOverwrite),
          queueOnly: queueThisBlog,
          skipExternalPublish: !queueThisBlog,
        }
      );
      } catch (blogSyncErr) {
        console.warn("[POPULATE-ALL] Blog", blog.id, "failed:", blogSyncErr.message);
      }
      totalSynced += synced.length;
    }

    await saveSocialConfig({
      lastSyncAt: new Date().toISOString(),
      lastSyncedCount: totalSynced,
    });

    triggerBackgroundReelWorker();
    setTimeout(() => {
      processSocialDripQueue().catch(() => {});
    }, 3000);

    return sendJsonResponse(
      res,
      "success",
      blogs.length > 0
        ? `Generated & queued ${totalSynced} Instagram & Facebook ${
            reelsOnly ? "short video Reel" : "post & Reel"
          }${totalSynced === 1 ? "" : "s"} from ${blogs.length} blog article${
            blogs.length === 1 ? "" : "s"
          } for automatic paced publishing!`
        : "No blog articles found yet — create an article or run daily.dev pull to auto-populate all channels.",
      { blogCount: blogs.length, socialCount: totalSynced }
    );
  } catch (err) {
    console.error("Social Populate All Error:", err);
    return sendJsonResponse(res, "error", "Failed to populate social channels from blogs.", null, 500);
  }
});

// Generate or Regenerate 9:16 Short Video Reels (IG Reels + FB Reels) from a Blog Post
router.post(reelsGeneratePaths, requireMutatingAuth, async (req, res) => {
  const {
    blogId,
    socialPostId,
    platforms = ["instagram_reel", "facebook_reel"],
    forceRegenerate = false,
    publishNow,
  } = req.body || {};

  try {
    await ensureSocialPostsTable();
    const socialCfg = await loadSocialConfig();

    // Case A: Regenerate MP4 for an existing social_posts Reel item
    if (socialPostId && !blogId) {
      const sRes = await db.query(
        "SELECT id, blog_id, platform, title, caption, status, payload, created_at, updated_at FROM social_posts WHERE id = $1 LIMIT 1",
        [socialPostId]
      );
      const sRow = sRes.rows?.[0];
      if (!sRow) {
        return sendJsonResponse(res, "error", "Reel post not found.", null, 404);
      }
      const parsed = parseSocialRow(sRow);
      let sourceBlog = null;
      if (parsed.blogId) {
        const bRes = await db.query("SELECT * FROM blog_posts WHERE id = $1 LIMIT 1", [
          parsed.blogId,
        ]);
        sourceBlog = bRes.rows?.[0] || null;
      }
      const rendered = await generateBlogReelVideo(
        sourceBlog || {
          id: parsed.blogId || parsed.id,
          title: parsed.title,
          excerpt: parsed.excerpt || parsed.caption,
          content: parsed.caption,
          category: parsed.category || "Engineering",
          tags: parsed.hashtags || [],
          featured_image: parsed.imageUrl || "",
        },
        {
          handle: socialCfg.instagramHandle || "@devinquire",
          forceRegenerate: true,
        }
      );
      const cacheBust = `?v=${Date.now()}`;
      const updatedPayload = {
        ...parsed,
        mediaType: "reel",
        videoUrl: `/api/public/reels/${rendered.mp4Filename}${cacheBust}`,
        posterUrl: `/api/public/reels/${rendered.posterFilename}${cacheBust}`,
        durationSec: rendered.durationSec,
        updatedAt: new Date().toISOString(),
      };
      await db.query(
        "UPDATE social_posts SET title = $1, caption = $2, status = $3, payload = $4, updated_at = CURRENT_TIMESTAMP WHERE id = $5",
        [
          updatedPayload.title,
          updatedPayload.caption,
          updatedPayload.status || "draft",
          JSON.stringify(updatedPayload),
          sRow.id,
        ]
      );
      return sendJsonResponse(res, "success", "9:16 Short Video Reel regenerated!", {
        reels: [updatedPayload],
        videoUrl: updatedPayload.videoUrl,
      });
    }

    // Case B: Generate IG Reel + FB Reel from a Blog article
    if (!blogId) {
      return sendJsonResponse(res, "error", "blogId or socialPostId is required.", null, 400);
    }

    const blogRes = await db.query("SELECT * FROM blog_posts WHERE id = $1 LIMIT 1", [blogId]);
    const blog = blogRes.rows?.[0];
    if (!blog) {
      return sendJsonResponse(res, "error", "Blog article not found.", null, 404);
    }

    const targetSet = new Set(
      (Array.isArray(platforms) ? platforms : ["instagram_reel", "facebook_reel"]).map((p) =>
        String(p).toLowerCase()
      )
    );

    const rendered = await generateBlogReelVideo(blog, {
      handle: socialCfg.instagramHandle || "@devinquire",
      forceRegenerate: Boolean(forceRegenerate),
    });

    const isBlogPublished =
      String(blog.status || "").toLowerCase() === "published" ||
      String(blog.status || "").toLowerCase() === "synced";
    const shouldAutoQueue =
      publishNow === undefined
        ? isBlogPublished && socialCfg.autoPublishOnBlogPublish !== false
        : false;
    const explicitImmediatePublish = publishNow === true;

    const syncedReels = await syncBlogToSocialChannels(blog, {
      enableInstagram: false,
      enableFacebook: false,
      enableInstagramReel: targetSet.has("instagram_reel"),
      enableFacebookReel: targetSet.has("facebook_reel"),
      forceRegenerateVideo: false,
      queueOnly: shouldAutoQueue,
      forcePublish: explicitImmediatePublish,
      manualPublish: explicitImmediatePublish,
      skipExternalPublish: !explicitImmediatePublish && !shouldAutoQueue,
    });

    if (shouldAutoQueue) {
      setTimeout(() => {
        processSocialDripQueue().catch(() => {});
      }, 1500);
    }

    return sendJsonResponse(
      res,
      "success",
      explicitImmediatePublish
        ? `Generated 9:16 Reel MP4 & published to ${syncedReels
            .map((r) => formatPlatformLabel(r.platform))
            .join(" & ")}!`
        : shouldAutoQueue
        ? `Generated 9:16 Short Video Reel (${rendered.durationSec}s MP4) & queued for automatic publishing on Instagram Reels & Facebook Reels!`
        : `Generated 9:16 Short Video Reel (${rendered.durationSec}s MP4) for Instagram Reels & Facebook Reels!`,
      {
        reels: syncedReels,
        videoUrl: `/api/public/reels/${rendered.mp4Filename}`,
        posterUrl: `/api/public/reels/${rendered.posterFilename}`,
      }
    );
  } catch (err) {
    console.error("Reel Generate API Error:", err);
    return sendJsonResponse(
      res,
      "error",
      `Failed to generate short video Reel: ${err.message}`,
      null,
      500
    );
  }
});

// Get Social & Omnichannel Automation Config (masks Meta tokens for non-Admin roles)
router.get(socialConfigPaths, requireAuth, async (req, res) => {
  try {
    const cfg = await loadSocialConfig();
    if (normalizeRole(req.session?.user_role) !== "Admin") {
      return sendJsonResponse(res, "success", "Social configuration retrieved.", {
        ...cfg,
        metaAppId: "",
        metaAppSecret: "",
        instagramAccessToken: cfg.instagramAccessToken ? "connected" : "",
        facebookAccessToken: cfg.facebookAccessToken ? "connected" : "",
        threadsAccessToken: cfg.threadsAccessToken ? "connected" : "",
        webhookUrl: cfg.webhookUrl ? "configured" : "",
      });
    }
    return sendJsonResponse(res, "success", "Social configuration retrieved.", cfg);
  } catch (err) {
    console.error("Social Config Get Error:", err);
    return sendJsonResponse(res, "error", "Failed to load social configuration.", null, 500);
  }
});

// Save Social & Omnichannel Automation Config (Admin Only)
router.post(socialConfigPaths, requireMutatingAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const current = await loadSocialConfig();

    let hashtags = current.defaultHashtags;
    if (Array.isArray(body.defaultHashtags)) {
      hashtags = body.defaultHashtags.map(normalizeHashtag).filter(Boolean);
    } else if (typeof body.defaultHashtags === "string") {
      hashtags = body.defaultHashtags
        .split(/[\s,]+/)
        .map(normalizeHashtag)
        .filter(Boolean);
    }

    // Never wipe out already-connected Meta tokens if client state was stale (use /social/disconnect to clear)
    const preserveIfBlank = (incoming, existing) =>
      incoming !== undefined && String(incoming).trim() !== ""
        ? String(incoming).trim()
        : existing || "";

    const updated = await saveSocialConfig({
      ...current,
      ...body,
      socialMinIntervalMinutes: Math.max(
        10,
        Number(body.socialMinIntervalMinutes) || current.socialMinIntervalMinutes || 120
      ),
      maxDailySocialPosts: Math.min(
        50,
        Math.max(1, Number(body.maxDailySocialPosts) || current.maxDailySocialPosts || 10)
      ),
      dailyQuota10Applied: true,
      facebookCooldownUntil: body.clearCooldown ? null : current.facebookCooldownUntil || null,
      instagramCooldownUntil: body.clearCooldown ? null : current.instagramCooldownUntil || null,
      lastFacebookPublishedAt: current.lastFacebookPublishedAt || null,
      lastInstagramPublishedAt: current.lastInstagramPublishedAt || null,
      metaAppId: preserveIfBlank(body.metaAppId, current.metaAppId),
      metaAppSecret: preserveIfBlank(body.metaAppSecret, current.metaAppSecret),
      facebookPageId: preserveIfBlank(body.facebookPageId, current.facebookPageId),
      facebookAccessToken: preserveIfBlank(body.facebookAccessToken, current.facebookAccessToken),
      instagramAccountId: preserveIfBlank(body.instagramAccountId, current.instagramAccountId),
      instagramAccessToken: preserveIfBlank(
        body.instagramAccessToken,
        current.instagramAccessToken
      ),
      threadsUserId: preserveIfBlank(body.threadsUserId, current.threadsUserId),
      threadsAccessToken: preserveIfBlank(body.threadsAccessToken, current.threadsAccessToken),
      threadsHandle:
        body.threadsHandle !== undefined && String(body.threadsHandle).trim() !== ""
          ? String(body.threadsHandle).trim()
          : current.threadsHandle || "@devinquire",
      autoPopulateThreads:
        body.autoPopulateThreads !== undefined
          ? Boolean(body.autoPopulateThreads)
          : current.autoPopulateThreads !== false,
      requireDailyApproval:
        body.requireDailyApproval !== undefined
          ? Boolean(body.requireDailyApproval)
          : current.requireDailyApproval !== false,
      approvalEmail:
        body.approvalEmail && String(body.approvalEmail).trim()
          ? String(body.approvalEmail).trim().toLowerCase()
          : current.approvalEmail || "admin@devinquire.com",
      dailyApprovalSendHourIst: Math.min(
        23,
        Math.max(0, Number(body.dailyApprovalSendHourIst ?? current.dailyApprovalSendHourIst ?? 9))
      ),
      approvalWorkflow1Applied: true,
      connectedPages:
        Array.isArray(body.connectedPages) && body.connectedPages.length > 0
          ? body.connectedPages
          : current.connectedPages || [],
      defaultHashtags: hashtags,
    });
    return sendJsonResponse(
      res,
      "success",
      "Instagram & Facebook automation settings saved.",
      updated
    );
  } catch (err) {
    console.error("Social Config Save Error:", err);
    return sendJsonResponse(res, "error", "Failed to save social configuration.", null, 500);
  }
});

/* ============================================================
 *  Meta (Facebook Page + Instagram Business) Connect & OAuth
 * ============================================================ */

async function discoverMetaAccounts(rawToken, appId = "", appSecret = "") {
  let tokenToUse = String(rawToken || "").trim();
  if (!tokenToUse) {
    throw new Error("Meta Access Token is required.");
  }

  // Exchange for 60-day long-lived user token when App ID & Secret are provided
  if (appId && appSecret) {
    try {
      const exchangeUrl = new URL("https://graph.facebook.com/v21.0/oauth/access_token");
      exchangeUrl.searchParams.set("grant_type", "fb_exchange_token");
      exchangeUrl.searchParams.set("client_id", appId);
      exchangeUrl.searchParams.set("client_secret", appSecret);
      exchangeUrl.searchParams.set("fb_exchange_token", tokenToUse);

      const exRes = await fetch(exchangeUrl.toString(), {
        signal: AbortSignal.timeout(10000),
      });
      const exJson = await exRes.json().catch(() => ({}));
      if (exRes.ok && exJson.access_token) {
        tokenToUse = exJson.access_token;
      }
    } catch {
      // keep original token if exchange not applicable (e.g. already a Page token)
    }
  }

  const fields =
    "id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url}";
  const accountsUrl = `https://graph.facebook.com/v21.0/me/accounts?fields=${encodeURIComponent(
    fields
  )}&access_token=${encodeURIComponent(tokenToUse)}`;

  const accRes = await fetch(accountsUrl, {
    signal: AbortSignal.timeout(10000),
  });
  const accJson = await accRes.json().catch(() => ({}));

  let rawPages = [];
  if (accRes.ok && Array.isArray(accJson.data) && accJson.data.length > 0) {
    rawPages = accJson.data;
  } else {
    // Fallback: user may have pasted a Page Access Token directly instead of a User token
    const mePageUrl = `https://graph.facebook.com/v21.0/me?fields=${encodeURIComponent(
      "id,name,picture{url},instagram_business_account{id,username,name,profile_picture_url}"
    )}&access_token=${encodeURIComponent(tokenToUse)}`;
    const meRes = await fetch(mePageUrl, {
      signal: AbortSignal.timeout(10000),
    });
    const meJson = await meRes.json().catch(() => ({}));
    if (!meRes.ok || meJson.error) {
      throw new Error(
        accJson?.error?.message ||
          meJson?.error?.message ||
          "Meta Graph API rejected the token."
      );
    }
    if (meJson.id) {
      rawPages = [{ ...meJson, access_token: tokenToUse }];
    }
  }

  if (rawPages.length === 0) {
    throw new Error(
      "No Facebook Pages found on this Meta account. Make sure you granted pages_show_list and pages_manage_posts permissions."
    );
  }

  const connectedPages = rawPages.map((p) => ({
    pageId: String(p.id),
    pageName: p.name || "Facebook Page",
    pagePicture: p.picture?.data?.url || "",
    pageAccessToken: p.access_token || tokenToUse,
    instagramAccountId: p.instagram_business_account?.id
      ? String(p.instagram_business_account.id)
      : "",
    instagramUsername: p.instagram_business_account?.username
      ? `@${String(p.instagram_business_account.username).replace(/^@/, "")}`
      : "",
    instagramName: p.instagram_business_account?.name || "",
    instagramPicture: p.instagram_business_account?.profile_picture_url || "",
  }));

  return connectedPages;
}

function applySelectedPageToConfig(currentCfg, connectedPages, preferredPageId = null) {
  const chosen =
    (preferredPageId &&
      connectedPages.find((p) => String(p.pageId) === String(preferredPageId))) ||
    connectedPages.find((p) => Boolean(p.instagramAccountId)) ||
    connectedPages[0];

  const nowIso = new Date().toISOString();
  return {
    ...currentCfg,
    connectedPages,
    facebookPageId: chosen.pageId,
    facebookPageName: chosen.pageName || currentCfg.facebookPageName,
    facebookAccessToken: chosen.pageAccessToken,
    instagramAccountId: chosen.instagramAccountId || "",
    instagramAccessToken: chosen.instagramAccountId ? chosen.pageAccessToken : "",
    instagramHandle:
      chosen.instagramUsername || currentCfg.instagramHandle || "@devinquire",
    connectedAt: nowIso,
    lastVerifiedAt: nowIso,
    lastDispatchError: null,
  };
}

// 1. Generate Meta OAuth Login URL (Admin Only)
router.post(socialOAuthUrlPaths, requireMutatingAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const current = await loadSocialConfig();

    const metaAppId = String(
      body.metaAppId || current.metaAppId || process.env.META_APP_ID || ""
    ).trim();
    const metaAppSecret = String(
      body.metaAppSecret || current.metaAppSecret || process.env.META_APP_SECRET || ""
    ).trim();
    const metaConfigId = String(body.metaConfigId ?? current.metaConfigId ?? "").trim();
    const oauthScopeMode = body.oauthScopeMode || current.oauthScopeMode || "instagram_and_facebook";
    const includeBusinessManagement = Boolean(
      body.includeBusinessManagement ?? current.includeBusinessManagement
    );
    const mode = body.mode === "redirect" ? "redirect" : "popup";

    if (!metaAppId || !metaAppSecret) {
      return sendJsonResponse(
        res,
        "error",
        "Enter both your Meta App ID and Meta App Secret first (or paste a Graph Explorer Access Token in Instant Token Connect below).",
        null,
        400
      );
    }

    // Persist App ID & Secret to SQL immediately so any worker handling callback reads them
    await saveSocialConfig({
      metaAppId,
      metaAppSecret,
      metaConfigId,
      oauthScopeMode,
      includeBusinessManagement,
    });

    const origin = String(
      body.redirectOrigin || `${req.protocol}://${req.get("host")}`
    ).replace(/\/$/, "");
    const redirectUri = `${origin}/api/blog/social/oauth/callback`;

    const state = createOAuthState({
      redirectUri,
      returnOrigin: origin,
      mode,
    });

    const scopeList =
      oauthScopeMode === "facebook_only"
        ? ["pages_show_list", "pages_read_engagement", "pages_manage_posts"]
        : [
            "pages_show_list",
            "pages_read_engagement",
            "pages_manage_posts",
            "instagram_basic",
            "instagram_content_publish",
          ];
    if (includeBusinessManagement) {
      scopeList.push("business_management");
    }

    const authUrl = new URL("https://www.facebook.com/v21.0/dialog/oauth");
    authUrl.searchParams.set("client_id", metaAppId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("auth_type", "rerequest");
    if (metaConfigId) {
      authUrl.searchParams.set("config_id", metaConfigId);
    } else {
      authUrl.searchParams.set("scope", scopeList.join(","));
    }

    return sendJsonResponse(res, "success", "Meta OAuth URL generated.", {
      authUrl: authUrl.toString(),
      redirectUri,
    });
  } catch (err) {
    console.error("Meta OAuth URL Error:", err);
    return sendJsonResponse(res, "error", "Failed to build Meta OAuth URL.", null, 500);
  }
});

// 2. Meta OAuth Callback (Stateless Multi-Worker + BroadcastChannel + Redirect Support)
router.get(socialOAuthCallbackPaths, async (req, res) => {
  const { code, state, error, error_description } = req.query || {};
  const stateEntry = verifyOAuthState(String(state || ""));

  const finishOAuth = (ok, message) => {
    const returnOrigin = stateEntry?.returnOrigin || `${req.protocol}://${req.get("host")}`;
    if (stateEntry?.mode === "redirect") {
      const target = `${returnOrigin}/?meta_oauth=${
        ok ? "success" : "error"
      }&meta_msg=${encodeURIComponent(String(message || ""))}#/blogs`;
      return res.redirect(302, target);
    }

    const safeMsg = String(message || "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const payloadJson = JSON.stringify({
      type: "DI_META_OAUTH_RESULT",
      status: ok ? "success" : "error",
      message: String(message || ""),
      ts: Date.now(),
    });
    const dashboardLink = `${returnOrigin}/#/blogs`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>DevInquire — Meta Connection</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #0f1117; color: #fff; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; padding: 24px; }
    .card { max-width: 440px; background: #1c1e26; border: 1px solid rgba(255,255,255,0.1); border-radius: 20px; padding: 28px; }
    .badge { display: inline-block; padding: 6px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; background: ${ok ? "rgba(40,205,65,0.15)" : "rgba(255,59,48,0.15)"}; color: ${ok ? "#30D158" : "#FF453A"}; margin-bottom: 12px; }
    h2 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 18px; font-size: 13px; color: #a0a6b5; line-height: 1.5; }
    .btn { display: inline-block; background: #4e45e1; color: #fff; text-decoration: none; border: 0; border-radius: 10px; padding: 10px 20px; font-size: 13px; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? "Connected" : "Connection Failed"}</div>
    <h2>${ok ? "Facebook & Instagram Linked" : "Could Not Complete OAuth"}</h2>
    <p>${safeMsg}</p>
    <button class="btn" onclick="closeOrReturn()">Return to Dashboard</button>
  </div>
  <script>
    const payload = ${payloadJson};
    try {
      if (typeof BroadcastChannel !== "undefined") {
        const bc = new BroadcastChannel("di_meta_oauth");
        bc.postMessage(payload);
      }
    } catch (e) {}
    try {
      localStorage.setItem("di_meta_oauth_event", JSON.stringify(payload));
    } catch (e) {}
    try {
      if (window.opener) {
        window.opener.postMessage(payload, "*");
      }
    } catch (e) {}
    function closeOrReturn() {
      window.close();
      setTimeout(function() { window.location.href = ${JSON.stringify(dashboardLink)}; }, 300);
    }
    ${ok ? "setTimeout(function() { window.close(); }, 1200);" : ""}
  </script>
</body>
</html>`);
  };

  if (error) {
    return finishOAuth(false, error_description || String(error));
  }
  if (!code || !stateEntry) {
    return finishOAuth(false, "Invalid or expired OAuth state. Please click Connect again.");
  }

  try {
    const current = await loadSocialConfig();
    const appId = current.metaAppId || process.env.META_APP_ID;
    const appSecret = current.metaAppSecret || process.env.META_APP_SECRET;

    const tokenUrl = new URL("https://graph.facebook.com/v21.0/oauth/access_token");
    tokenUrl.searchParams.set("client_id", appId);
    tokenUrl.searchParams.set("redirect_uri", stateEntry.redirectUri);
    tokenUrl.searchParams.set("client_secret", appSecret);
    tokenUrl.searchParams.set("code", String(code));

    const tokenRes = await fetch(tokenUrl.toString(), {
      signal: AbortSignal.timeout(12000),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      return finishOAuth(
        false,
        tokenJson?.error?.message || "Failed to exchange authorization code with Meta."
      );
    }

    const pages = await discoverMetaAccounts(tokenJson.access_token, appId, appSecret);
    const nextCfg = applySelectedPageToConfig(current, pages);
    await saveSocialConfig(nextCfg);

    const igNote = nextCfg.instagramAccountId
      ? ` and Instagram (${nextCfg.instagramHandle})`
      : " (no linked Instagram Business account detected on this Page — link IG in Facebook Page Settings to enable IG)";
    return finishOAuth(
      true,
      `Connected Facebook Page "${nextCfg.facebookPageName}"${igNote}.`
    );
  } catch (err) {
    return finishOAuth(false, err.message || "Meta account discovery failed.");
  }
});

// 3. Auto-Discover Facebook Pages & Linked Instagram Account from Access Token (Admin Only)
router.post(socialDiscoverPaths, requireMutatingAdmin, async (req, res) => {
  const { accessToken, metaAppId, metaAppSecret } = req.body || {};
  if (!accessToken || !String(accessToken).trim()) {
    return sendJsonResponse(res, "error", "Paste a Meta User or Page Access Token first.", null, 400);
  }

  try {
    const current = await loadSocialConfig();
    const resolvedAppId = String(metaAppId || current.metaAppId || "").trim();
    const resolvedSecret = String(metaAppSecret || current.metaAppSecret || "").trim();

    const pages = await discoverMetaAccounts(accessToken, resolvedAppId, resolvedSecret);
    const nextCfg = applySelectedPageToConfig(
      {
        ...current,
        metaAppId: resolvedAppId,
        metaAppSecret: resolvedSecret,
      },
      pages
    );
    const saved = await saveSocialConfig(nextCfg);

    const igPart = saved.instagramAccountId
      ? ` + Instagram ${saved.instagramHandle}`
      : " (link an Instagram Business account to your Page to enable IG direct publishing)";

    return sendJsonResponse(
      res,
      "success",
      `Connected Facebook Page "${saved.facebookPageName}"${igPart}.`,
      saved
    );
  } catch (err) {
    console.error("Meta Auto-Discover Error:", err);
    return sendJsonResponse(
      res,
      "error",
      err.message || "Could not discover Facebook Page / Instagram account.",
      null,
      400
    );
  }
});

// 4. Switch Active Facebook Page + Linked Instagram Account
router.post(socialSelectPagePaths, requireMutatingAuth, async (req, res) => {
  const { pageId } = req.body || {};
  if (!pageId) {
    return sendJsonResponse(res, "error", "Page ID is required.", null, 400);
  }

  try {
    const current = await loadSocialConfig();
    const pages = Array.isArray(current.connectedPages) ? current.connectedPages : [];
    const found = pages.find((p) => String(p.pageId) === String(pageId));
    if (!found) {
      return sendJsonResponse(res, "error", "Selected page not found in connected accounts.", null, 404);
    }

    const nextCfg = applySelectedPageToConfig(current, pages, pageId);
    const saved = await saveSocialConfig(nextCfg);
    return sendJsonResponse(
      res,
      "success",
      `Switched active Page to "${saved.facebookPageName}".`,
      saved
    );
  } catch (err) {
    return sendJsonResponse(res, "error", "Failed to switch page.", null, 500);
  }
});

// 5. Verify / Test Live Facebook Page, Instagram Business & Webhook Connection
router.post(socialVerifyPaths, requireMutatingAuth, async (req, res) => {
  try {
    const savedCfg = await loadSocialConfig();
    const body = req.body || {};
    const current = {
      ...savedCfg,
      facebookPageId: body.facebookPageId || savedCfg.facebookPageId,
      facebookAccessToken: body.facebookAccessToken || savedCfg.facebookAccessToken,
      instagramAccountId: body.instagramAccountId || savedCfg.instagramAccountId,
      instagramAccessToken: body.instagramAccessToken || savedCfg.instagramAccessToken,
      threadsUserId: body.threadsUserId || savedCfg.threadsUserId,
      threadsAccessToken: body.threadsAccessToken || savedCfg.threadsAccessToken,
      webhookUrl: body.webhookUrl !== undefined ? body.webhookUrl : savedCfg.webhookUrl,
    };

    const status = {
      facebook: { connected: false, name: null, id: null, followers: null, error: null },
      instagram: { connected: false, username: null, id: null, followers: null, error: null },
      threads: { connected: false, username: null, id: null, error: null },
      webhook: { configured: Boolean(current.webhookUrl && String(current.webhookUrl).trim()) },
    };

    if (current.facebookPageId && current.facebookAccessToken) {
      try {
        const fbUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(
          current.facebookPageId
        )}?fields=id,name,followers_count,fan_count&access_token=${encodeURIComponent(
          current.facebookAccessToken
        )}`;
        const fbRes = await fetch(fbUrl, { signal: AbortSignal.timeout(8000) });
        const fbJson = await fbRes.json().catch(() => ({}));
        if (fbRes.ok && fbJson.id) {
          status.facebook = {
            connected: true,
            name: fbJson.name || current.facebookPageName,
            id: fbJson.id,
            followers: fbJson.followers_count ?? fbJson.fan_count ?? null,
            error: null,
          };
        } else {
          status.facebook.error = fbJson?.error?.message || `HTTP ${fbRes.status}`;
        }
      } catch (err) {
        status.facebook.error = err.message;
      }
    }

    if (current.instagramAccountId && current.instagramAccessToken) {
      try {
        const igUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(
          current.instagramAccountId
        )}?fields=id,username,name,followers_count&access_token=${encodeURIComponent(
          current.instagramAccessToken
        )}`;
        const igRes = await fetch(igUrl, { signal: AbortSignal.timeout(8000) });
        const igJson = await igRes.json().catch(() => ({}));
        if (igRes.ok && igJson.id) {
          status.instagram = {
            connected: true,
            username: igJson.username ? `@${igJson.username}` : current.instagramHandle,
            id: igJson.id,
            followers: igJson.followers_count ?? null,
            error: null,
          };
        } else {
          status.instagram.error = igJson?.error?.message || `HTTP ${igRes.status}`;
        }
      } catch (err) {
        status.instagram.error = err.message;
      }
    }

    if (current.threadsUserId && current.threadsAccessToken) {
      try {
        const thUrl = `https://graph.threads.net/v1.0/${encodeURIComponent(
          current.threadsUserId
        )}?fields=id,username,name&access_token=${encodeURIComponent(
          current.threadsAccessToken
        )}`;
        const thRes = await fetch(thUrl, { signal: AbortSignal.timeout(8000) });
        const thJson = await thRes.json().catch(() => ({}));
        if (thRes.ok && thJson.id) {
          status.threads = {
            connected: true,
            username: thJson.username ? `@${thJson.username}` : current.threadsHandle,
            id: thJson.id,
            error: null,
          };
        } else {
          status.threads.error = thJson?.error?.message || `HTTP ${thRes.status}`;
        }
      } catch (err) {
        status.threads.error = err.message;
      }
    }

    if (
      status.facebook.connected ||
      status.instagram.connected ||
      status.threads.connected ||
      status.webhook.configured
    ) {
      await saveSocialConfig({
        facebookPageName: status.facebook.name || current.facebookPageName,
        instagramHandle: status.instagram.username || current.instagramHandle,
        threadsHandle: status.threads.username || current.threadsHandle,
        lastVerifiedAt: new Date().toISOString(),
      });
    }

    const parts = [];
    if (status.facebook.connected) parts.push(`FB Page "${status.facebook.name}" verified`);
    if (status.instagram.connected) parts.push(`IG ${status.instagram.username} verified`);
    if (status.threads.connected) parts.push(`Threads ${status.threads.username} verified`);
    if (status.webhook.configured) parts.push("Webhook active");

    if (parts.length === 0) {
      const errDetail =
        status.facebook.error ||
        status.instagram.error ||
        "No valid Meta tokens or Webhook URL configured yet.";
      return sendJsonResponse(res, "error", `Connection check failed: ${errDetail}`, status, 400);
    }

    return sendJsonResponse(res, "success", parts.join(" • "), status);
  } catch (err) {
    console.error("Social Verify Error:", err);
    return sendJsonResponse(res, "error", "Failed to verify social connections.", null, 500);
  }
});

// 6. Disconnect Meta Accounts (Admin Only)
router.post(socialDisconnectPaths, requireMutatingAdmin, async (req, res) => {
  try {
    const current = await loadSocialConfig();
    const cleared = await saveSocialConfig({
      ...current,
      instagramAccountId: "",
      instagramAccessToken: "",
      facebookPageId: "",
      facebookAccessToken: "",
      threadsUserId: "",
      threadsAccessToken: "",
      connectedPages: [],
      connectedAt: null,
      lastVerifiedAt: null,
      lastDispatchError: null,
    });
    return sendJsonResponse(res, "success", "Disconnected Facebook Page and Instagram account.", cleared);
  } catch (err) {
    return sendJsonResponse(res, "error", "Failed to disconnect social accounts.", null, 500);
  }
});

/* ============================================================
 *  Daily Publishing Approval Workflow & Everyday Approval Email
 * ============================================================ */

async function buildDailyApprovalSummary() {
  await ensureSocialPostsTable();
  const socialCfg = await loadSocialConfig();
  const todayKey = getIstDayKey();
  const dailyLimit = Math.max(1, Number(socialCfg.maxDailySocialPosts) || 10);

  const socRes = await db.query(
    "SELECT id, blog_id, platform, title, status, payload, updated_at FROM social_posts ORDER BY id DESC LIMIT 400"
  );
  const rows = socRes.rows || [];
  const pendingCounts = {
    blogs: 0,
    instagram: 0,
    instagram_reel: 0,
    facebook: 0,
    facebook_reel: 0,
    threads: 0,
  };
  const publishedToday = {
    instagram: 0,
    facebook: 0,
    threads: 0,
  };
  const sampleTitles = [];
  const seenTitleKeys = new Set();

  for (const r of rows) {
    const plt = String(r.platform || "").toLowerCase();
    if (r.status === "queued") {
      if (plt in pendingCounts) pendingCounts[plt] += 1;
      const cleanT = String(r.title || "").trim();
      const key = cleanT.toLowerCase();
      if (cleanT && !seenTitleKeys.has(key) && sampleTitles.length < 10) {
        seenTitleKeys.add(key);
        sampleTitles.push(cleanT);
      }
    } else if (r.status === "published") {
      const parsed = parseSocialRow(r);
      const ts = parsed.publishedAt || r.updated_at || parsed.updatedAt;
      if (ts && getIstDayKey(ts) === todayKey) {
        if (isInstagramFamily(plt)) publishedToday.instagram += 1;
        else if (isThreadsFamily(plt)) publishedToday.threads += 1;
        else if (isFacebookFamily(plt)) publishedToday.facebook += 1;
      }
    }
  }

  try {
    const draftBlogsRes = await db.query(
      "SELECT id, title, status FROM blog_posts WHERE status = 'draft' ORDER BY id DESC LIMIT 20"
    );
    pendingCounts.blogs = (draftBlogsRes.rows || []).length;
    for (const b of draftBlogsRes.rows || []) {
      const t = String(b.title || "").trim();
      if (t && !seenTitleKeys.has(t.toLowerCase()) && sampleTitles.length < 10) {
        seenTitleKeys.add(t.toLowerCase());
        sampleTitles.push(t);
      }
    }
  } catch {
    // ignore
  }

  return {
    todayKey,
    dailyLimit,
    requireDailyApproval: socialCfg.requireDailyApproval !== false,
    isApprovedToday: isDailyPublishApproved(socialCfg),
    approvedDayKey: socialCfg.approvedDayKey || null,
    approvedAt: socialCfg.approvedAt || null,
    approvedBy: socialCfg.approvedBy || null,
    approvalEmail: socialCfg.approvalEmail || "admin@devinquire.com",
    dailyApprovalSendHourIst: Number(socialCfg.dailyApprovalSendHourIst ?? 9),
    lastApprovalEmailDayKey: socialCfg.lastApprovalEmailDayKey || null,
    lastApprovalEmailSentAt: socialCfg.lastApprovalEmailSentAt || null,
    lastApprovalEmailError: socialCfg.lastApprovalEmailError || null,
    pendingCounts,
    publishedToday,
    sampleTitles,
  };
}

async function approveTodayPublishingBatch(approvedBy = "Admin") {
  const todayKey = getIstDayKey();
  const nowIso = new Date().toISOString();

  await saveSocialConfig({
    approvedDayKey: todayKey,
    approvedAt: nowIso,
    approvedBy: String(approvedBy || "Admin"),
  });

  // Publish any pending draft blogs (up to daily cap) and sync main website
  let publishedBlogsCount = 0;
  try {
    const autoCfg = await loadAutomationConfig();
    const dailyBlogCap = Math.max(1, Number(autoCfg.maxDailyBlogs) || 10);
    const draftRes = await db.query(
      "SELECT id FROM blog_posts WHERE status = 'draft' ORDER BY id DESC LIMIT 10"
    );
    for (const row of (draftRes.rows || []).slice(0, dailyBlogCap)) {
      await db.query("UPDATE blog_posts SET status = 'published' WHERE id = $1", [row.id]).catch(() => {});
      publishedBlogsCount += 1;
    }
    if (publishedBlogsCount > 0) {
      await triggerMainSiteSync().catch(() => {});
    }
  } catch {
    // ignore
  }

  // Trigger drip-queue publishing immediately across Facebook, Instagram, and Threads
  setImmediate(() => {
    processSocialDripQueue().catch(() => {});
  });

  await createNotification(
    null,
    "success",
    "Daily Publishing Approved",
    `Approved by ${approvedBy} for ${todayKey}. Publishing active across Blog, Instagram, Facebook & Threads (up to 10/day each).`,
    "/blogs"
  ).catch(() => {});

  const summary = await buildDailyApprovalSummary();
  return { ...summary, publishedBlogsCount };
}

async function triggerDailyApprovalEmail({ force = false, origin = null } = {}) {
  const summary = await buildDailyApprovalSummary();
  if (!force && summary.isApprovedToday) {
    return { sent: false, skipped: true, reason: "Already approved today." };
  }
  if (!force && summary.lastApprovalEmailDayKey === summary.todayKey) {
    return { sent: false, skipped: true, reason: "Daily approval email already sent today." };
  }

  const baseUrl = String(
    origin || process.env.DASHBOARD_PUBLIC_URL || "https://dashboard.devinquire.com"
  ).replace(/\/$/, "");
  const token = createDailyApprovalToken(summary.todayKey);
  const approveUrl = `${baseUrl}/api/blog/social/approval/approve?day=${encodeURIComponent(
    summary.todayKey
  )}&token=${encodeURIComponent(token)}`;

  const result = await sendDailyPublishingApprovalEmail({
    recipientEmail: summary.approvalEmail,
    dayKey: summary.todayKey,
    approveUrl,
    dashboardUrl: baseUrl,
    counts: summary.pendingCounts,
    sampleTitles: summary.sampleTitles,
    dailyLimit: summary.dailyLimit,
  });

  if (result.sent) {
    await saveSocialConfig({
      lastApprovalEmailDayKey: summary.todayKey,
      lastApprovalEmailSentAt: new Date().toISOString(),
      lastApprovalEmailError: null,
    });
  } else {
    await saveSocialConfig({
      lastApprovalEmailError: result.error || "Email dispatch failed.",
    });
  }

  return { ...result, dayKey: summary.todayKey, approveUrl };
}

let dailyApprovalEmailTimer = null;

function startDailyApprovalEmailScheduler() {
  if (dailyApprovalEmailTimer) clearInterval(dailyApprovalEmailTimer);

  const checkDailyEmail = async () => {
    const gotLock = await acquireDistributedLock("daily_approval_email", 3 * 60 * 1000);
    if (!gotLock) return;
    try {
      const socialCfg = await loadSocialConfig();
      if (socialCfg.requireDailyApproval === false) return;
      const todayKey = getIstDayKey();
      if (socialCfg.approvedDayKey === todayKey) return;
      if (socialCfg.lastApprovalEmailDayKey === todayKey) return;

      const istNow = new Date(Date.now() + 330 * 60 * 1000);
      const istHour = istNow.getUTCHours();
      const targetHour = Number(socialCfg.dailyApprovalSendHourIst ?? 9);
      if (istHour < targetHour) return;

      await triggerDailyApprovalEmail({ force: false });
    } catch (err) {
      console.warn("[DAILY-APPROVAL-EMAIL] Scheduler warning:", err.message);
    } finally {
      await releaseDistributedLock("daily_approval_email");
    }
  };

  dailyApprovalEmailTimer = setInterval(checkDailyEmail, 10 * 60 * 1000);
  setTimeout(checkDailyEmail, 25 * 1000);
}

// Get Daily Approval Status
router.get(socialApprovalStatusPaths, requireAuth, async (req, res) => {
  try {
    const summary = await buildDailyApprovalSummary();
    return sendJsonResponse(res, "success", "Daily approval status retrieved.", summary);
  } catch (err) {
    console.error("Approval Status Error:", err);
    return sendJsonResponse(res, "error", "Failed to load approval status.", null, 500);
  }
});

// Approve & Publish Today's Batch (Dashboard Admin Button)
router.post(socialApprovalApprovePaths, requireMutatingAdmin, async (req, res) => {
  try {
    const approver = req.session?.user_email || req.user?.email || "Admin";
    const summary = await approveTodayPublishingBatch(approver);
    return sendJsonResponse(
      res,
      "success",
      `Approved for ${summary.todayKey}! Publishing started across Blog, Instagram, Facebook & Threads (up to ${summary.dailyLimit}/day per platform).`,
      summary
    );
  } catch (err) {
    console.error("Approval Approve Error:", err);
    return sendJsonResponse(res, "error", "Failed to approve publishing batch.", null, 500);
  }
});

// Send / Resend Daily Approval Email Immediately (Admin)
router.post(socialApprovalEmailPaths, requireMutatingAdmin, async (req, res) => {
  try {
    const origin = `${req.protocol}://${req.get("host")}`;
    const result = await triggerDailyApprovalEmail({ force: true, origin });
    if (!result.sent) {
      return sendJsonResponse(
        res,
        "error",
        result.error || "Could not send approval email — check SMTP settings in Access & Users.",
        result,
        400
      );
    }
    return sendJsonResponse(
      res,
      "success",
      `Daily approval email sent to ${result.recipient} (${result.channel})!`,
      result
    );
  } catch (err) {
    console.error("Send Approval Email Error:", err);
    return sendJsonResponse(res, "error", "Failed to send daily approval email.", null, 500);
  }
});

// 1-Click Approval Endpoint Opened From the Daily Email Button
router.get(socialApprovalApprovePaths, async (req, res) => {
  const day = String(req.query?.day || "").trim();
  const token = String(req.query?.token || "").trim();
  const todayKey = getIstDayKey();
  const dashboardBase = String(
    process.env.DASHBOARD_PUBLIC_URL || `${req.protocol}://${req.get("host")}`
  ).replace(/\/$/, "");
  const studioLink = `${dashboardBase}/#/blogs`;

  const renderHtml = (ok, heading, bodyText) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(ok ? 200 : 400).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DevInquire — Daily Publishing Approval</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #0f1117; color: #fff; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
    .card { max-width: 460px; background: #1c1e26; border: 1px solid rgba(255,255,255,0.1); border-radius: 20px; padding: 30px; text-align: center; }
    .badge { display: inline-block; padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 700; background: ${ok ? "rgba(40,205,65,0.16)" : "rgba(255,59,48,0.16)"}; color: ${ok ? "#30D158" : "#FF453A"}; margin-bottom: 14px; }
    h2 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0 0 22px; font-size: 14px; color: #b4bac8; line-height: 1.55; }
    .btn { display: inline-block; background: #4e45e1; color: #fff; text-decoration: none; border-radius: 12px; padding: 12px 24px; font-size: 14px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? "✓ Approved & Publishing" : "Link Invalid or Expired"}</div>
    <h2>${heading}</h2>
    <p>${bodyText}</p>
    <a class="btn" href="${studioLink}">Open Editorial Studio →</a>
  </div>
</body>
</html>`);
  };

  if (!day || !token || !verifyDailyApprovalToken(day, token)) {
    return renderHtml(
      false,
      "Approval Link Invalid",
      "This approval link is invalid or tampered. Open Editorial Studio to approve today's publishing batch."
    );
  }

  if (day !== todayKey) {
    return renderHtml(
      false,
      "Approval Link Expired",
      `This link was for ${day}, while today is ${todayKey}. Use today's approval email or approve directly in Editorial Studio.`
    );
  }

  try {
    const summary = await approveTodayPublishingBatch("Email 1-Click Approval");
    return renderHtml(
      true,
      `Today's Publishing Approved (${todayKey})`,
      `Publishing is now active across Website Blog, Instagram, Facebook & Threads (up to ${summary.dailyLimit}/day per platform, spaced smoothly with distinct Blog Posts & Reels).`
    );
  } catch (err) {
    return renderHtml(
      false,
      "Could Not Process Approval",
      err.message || "Unexpected server error."
    );
  }
});

export default router;
