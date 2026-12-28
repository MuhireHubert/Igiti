import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import admin from "firebase-admin";
import prisma from "./db.js";
import { z } from "zod";
import adminRoutes from "./adminRoutes.js";
import { createPesapalOrder, getPesapalTransaction, pesapalConfiguration } from "./pesapal.js";

const app = express();
const port = Number(process.env.PORT || 4000);
// Render terminates TLS and forwards the original address in X-Forwarded-For.
// Trust exactly the first proxy hop so rate limits remain per client.
app.set("trust proxy", 1);
const allowedOrigins = new Set(["http://localhost:5173", "https://play.igiti.africa", "https://staging.play.igiti.africa", "https://buy.igiti.africa", "https://igiti.africa", "https://www.igiti.africa", ...(process.env.WEB_ORIGIN || "").split(",")]
  .map((origin) => origin.trim()).filter(Boolean));
const bootstrapRoles = (() => {
  try {
    const value = JSON.parse(process.env.BOOTSTRAP_ROLE_EMAILS || "{}");
    return Object.fromEntries(Object.entries(value).map(([email, role]) => [email.trim().toLowerCase(), String(role).toUpperCase()]));
  } catch {
    console.warn("BOOTSTRAP_ROLE_EMAILS is not valid JSON; no account roles will be bootstrapped.");
    return {};
  }
})();
const allowedBootstrapRoles = new Set(["PLAYER", "SCHOOL", "TEACHER", "STUDENT"]);
const selfSelectableRoles = new Set(["PLAYER", "SCHOOL", "TEACHER", "STUDENT"]);
function emailsFrom(value) {
  return new Set((value || "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean));
}
const managedRoleEmails = {
  PLAYER: emailsFrom(process.env.PLAYER_EMAILS),
  SCHOOL: emailsFrom(process.env.SCHOOL_EMAILS),
  TEACHER: emailsFrom(process.env.TEACHER_EMAILS),
  STUDENT: emailsFrom(process.env.STUDENT_EMAILS),
};
const ownerEmails = new Set([process.env.ADMIN_EMAILS, process.env.OWNER_EMAILS, process.env.ROOT_OWNER_EMAILS]
  .flatMap((value) => (value || "").split(","))
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean));
const igitiAdminReportingToken = process.env.IGITI_ADMIN_REPORTING_TOKEN || "";

function reportingTokenIsValid(header) {
  const token = String(header || "").replace(/^Bearer\s+/i, "");
  if (!igitiAdminReportingToken || !token) return false;
  const received = Buffer.from(token);
  const expected = Buffer.from(igitiAdminReportingToken);
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

// These entries are deliberate account-role assignments, not client-side
// labels. Reapplying them on sign-in repairs profiles created before the role
// map was configured, while the owner controls all other accounts in Players.
function configuredRoleForEmail(email) {
  if (ownerEmails.has(email)) return "OWNER";
  for (const [role, emails] of Object.entries(managedRoleEmails)) {
    if (emails.has(email)) return role;
  }
  const configuredRole = bootstrapRoles[email];
  return allowedBootstrapRoles.has(configuredRole) ? configuredRole : null;
}

if (!admin.apps.length) {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (serviceAccountJson) {
    // Invalid JSON should fail clearly during boot instead of silently disabling auth.
    const serviceAccount = JSON.parse(serviceAccountJson);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || undefined,
    });
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || undefined,
    });
  } else {
    console.warn("Firebase Admin credentials are not configured; authenticated routes will return 503.");
  }
}

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS."));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Igiti-Device-Id"],
}));
app.use(express.json({ limit: "64kb" }));
app.use("/v1", rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please try again shortly." },
}));

const analyticsEventSchema = z.object({
  source: z.enum(["play", "buy", "web"]),
  path: z.string().trim().min(1).max(512).refine((value) => value.startsWith("/")),
  deviceType: z.enum(["mobile", "tablet", "desktop", "unknown"]),
});

// Anonymous, first-party analytics intake. Deliberately accept no user ID,
// account token, IP, or contact information.
app.post("/v1/analytics/events", async (req, res, next) => {
  const parsed = analyticsEventSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a valid anonymous analytics event." });
  try {
    await prisma.analyticsEvent.create({ data: parsed.data });
    return res.status(202).json({ data: { accepted: true } });
  } catch (error) { return next(error); }
});

app.get("/v1/integrations/igiti-admin/analytics", async (req, res, next) => {
  if (!reportingTokenIsValid(req.headers.authorization)) return res.status(401).json({ error: "Reporting access is not configured." });
  const source = ["play", "buy", "web", "all"].includes(String(req.query.source)) ? String(req.query.source) : "all";
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  const since = new Date(Date.now() - days * 86400000);
  const where = { createdAt: { gte: since }, ...(source === "all" ? {} : { source }) };
  try {
    const [total, pages, devices] = await Promise.all([
      prisma.analyticsEvent.count({ where }),
      prisma.analyticsEvent.groupBy({ by: ["path"], where, _count: { _all: true }, orderBy: { _count: { path: "desc" } }, take: 8 }),
      prisma.analyticsEvent.groupBy({ by: ["deviceType"], where, _count: { _all: true }, orderBy: { _count: { deviceType: "desc" } }, take: 8 }),
    ]);
    return res.json({ data: { total, pages: pages.map((row) => ({ requestPath: row.path, count: row._count._all })), devices: devices.map((row) => ({ deviceType: row.deviceType, count: row._count._all })), countries: [] } });
  } catch (error) { return next(error); }
});

// Render uses this endpoint to verify that the API and its database are reachable.
app.get("/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return res.json({
      status: "ok",
      service: "igiti-play-api",
      database: "ok",
      firebaseAuthConfigured: admin.apps.length > 0,
    });
  } catch (error) {
    console.error("Igiti Play health check failed", error);
    return res.status(503).json({ status: "degraded", service: "igiti-play-api", database: "unavailable" });
  }
});

app.use("/v1/admin", adminRoutes);

const AFRICAN_COUNTRY_CODES = new Set("DZ AO BJ BW BF BI CV CM CF TD KM CD CG CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW".split(" "));
const REGIONAL_PRICING_KEY = "commerce.regional-pricing";

function normalizedCountry(value) {
  const country = String(value || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(country) ? country : "";
}

function regionalAmount(offer, countryCode, value) {
  const tier = AFRICAN_COUNTRY_CODES.has(countryCode) ? "africa" : "international";
  const config = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const perOffer = config.offers && typeof config.offers === "object" ? config.offers[offer.key] : null;
  const override = perOffer?.[tier] || config?.[tier] || {};
  const amountMinor = Number.isInteger(override.amountMinor) && override.amountMinor > 0
    ? override.amountMinor
    : Math.max(1, Math.round(offer.amountMinor * (Number(override.multiplier) > 0 ? Number(override.multiplier) : tier === "africa" ? 0.5 : 1)));
  const currency = /^[A-Z]{3}$/.test(String(override.currency || "")) ? String(override.currency).toUpperCase() : offer.currency;
  return { ...offer, amountMinor, currency, pricingTier: tier, billingCountry: countryCode };
}

async function regionalOffer(offer, countryCode) {
  const setting = await prisma.appSetting.findUnique({ where: { key: REGIONAL_PRICING_KEY }, select: { value: true } });
  return regionalAmount(offer, countryCode, setting?.value);
}

app.get("/v1/offers", async (req, res, next) => {
  try {
    const offers = await prisma.accessOffer.findMany({
      // A-54 is sold only as the complete deck subscription. Historical
      // individual-mode offers stay in the admin ledger but cannot be bought.
      where: { isActive: true, interval: { in: ["MONTHLY", "YEARLY"] }, NOT: { resource: { startsWith: "card-mode:" } } }, orderBy: [{ kind: "asc" }, { amountMinor: "asc" }],
      select: { key: true, title: true, description: true, kind: true, resource: true, amountMinor: true, currency: true, interval: true, seatLimit: true },
    });
    const countryCode = normalizedCountry(req.query.country);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    res.json({ data: await Promise.all(offers.map((offer) => regionalOffer(offer, countryCode))) });
  } catch (error) { next(error); }
});

// Public policy only: it tells the client whether the catalogue is subscriber
// gated, without exposing credentials or treating the client as the authority.
app.get("/v1/access-policy", async (_req, res, next) => {
  try {
    const [plans, cardOffers] = await Promise.all([prisma.accessOffer.findMany({
      where: { resource: { in: ALL_ACCESS_RESOURCES }, isActive: true, amountMinor: { gt: 0 }, interval: { in: ["MONTHLY", "YEARLY"] } },
      select: { key: true, title: true, description: true, resource: true, amountMinor: true, currency: true, interval: true },
      orderBy: { amountMinor: "asc" },
    }), prisma.accessOffer.findMany({ where: { isActive: true, resource: "card:all", amountMinor: { gt: 0 }, interval: { in: ["MONTHLY", "YEARLY"] } }, select: { resource: true, amountMinor: true } })]);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
    res.json({ data: { catalogueRequiresSubscription: plans.length > 0, cardRequiresPayment: cardOffers.length > 0, freeCardResources: [], plans } });
  } catch (error) { next(error); }
});

app.get("/v1/country-assets", async (_req, res, next) => {
  try {
    const assets = await prisma.countryAsset.findMany({
      orderBy: { country: "asc" },
      select: { country: true, imageUrl: true, caption: true, updatedAt: true },
    });
    // The visual URLs contain a per-upload version. A short cache removes an
    // API round-trip on every card launch without leaving artwork stale long.
    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    res.json({ data: assets });
  } catch (error) { next(error); }
});

// This is intentionally safe to expose: it contains no provider credentials,
// only whether checkout can be started and the selected non-secret environment.
app.get("/v1/checkout/status", (_req, res) => res.json({ data: pesapalConfiguration() }));

// The separate Igiti Admin application consumes this read-only operational
// report. It intentionally returns no checkout address, phone, email, or
// provider credential; the report is for reconciliation, not fulfilment.
app.get("/v1/integrations/igiti-admin/play-payments", async (req, res, next) => {
  if (!reportingTokenIsValid(req.headers.authorization)) return res.status(401).json({ error: "Reporting access is not configured." });
  try {
    const orders = await prisma.paymentOrder.findMany({
      orderBy: { createdAt: "desc" },
      take: 150,
      select: {
        id: true, provider: true, providerOrderId: true, amountMinor: true, currency: true, status: true,
        createdAt: true, updatedAt: true, paidAt: true, metadata: true,
        player: { select: { displayName: true } },
        events: { orderBy: { receivedAt: "desc" }, take: 1, select: { eventType: true, verified: true, receivedAt: true } },
      },
    });
    const data = orders.map((order) => {
      const metadata = order.metadata && typeof order.metadata === "object" && !Array.isArray(order.metadata) ? order.metadata : {};
      return {
        id: order.id, provider: order.provider, providerOrderId: order.providerOrderId,
        amountMinor: order.amountMinor, currency: order.currency, status: order.status,
        createdAt: order.createdAt, updatedAt: order.updatedAt, paidAt: order.paidAt,
        player: order.player.displayName || "Player",
        offerKey: typeof metadata.offerKey === "string" ? metadata.offerKey : null,
        offerTitle: typeof metadata.title === "string" ? metadata.title : null,
        billingCountry: typeof metadata.billingCountry === "string" ? metadata.billingCountry : null,
        pricingTier: typeof metadata.pricingTier === "string" ? metadata.pricingTier : null,
        lastEvent: order.events[0] || null,
      };
    });
    res.set("Cache-Control", "private, no-store");
    res.json({ data });
  } catch (error) { next(error); }
});

const catalogueCache = new Map();
const CATALOGUE_TTL_MS = 60_000;
const CATALOGUE_STALE_MS = 10 * 60_000;

app.get("/v1/games", async (req, res, next) => {
  const includeDetail = String(req.query.detail || "") === "1";
  const cacheKey = includeDetail ? "detail" : "catalogue";
  const cached = catalogueCache.get(cacheKey);
  const now = Date.now();
  if (cached && now < cached.freshUntil) {
    res.set("Cache-Control", includeDetail ? "private, no-store" : "public, max-age=30, stale-while-revalidate=60");
    return res.json({ data: cached.data });
  }
  try {
    const games = await prisma.game.findMany({
      where: { status: "PUBLISHED" },
      orderBy: { publishedAt: "desc" },
      select: {
        id: true, slug: true, title: true, description: true, category: true,
        coverImage: true, thumbnailUrl: true, playImageUrl: true, publishedAt: true,
        puzzles: {
          where: { isActive: true },
          orderBy: { sortOrder: "asc" },
          select: { id: true, slug: true, title: true, imageUrl: true, thumbnailUrl: true, playImageUrl: true, pieceCount: true, difficulty: true, metadata: true },
        },
      },
    });
    const data = games.map((game) => ({
      ...game,
      puzzles: game.puzzles.map((puzzle) => {
        const metadata = puzzle.metadata && typeof puzzle.metadata === "object" && !Array.isArray(puzzle.metadata) ? puzzle.metadata : {};
        const { funFacts, ...catalogueMetadata } = metadata;
        return {
          ...puzzle,
          imageUrl: includeDetail
            ? (puzzle.playImageUrl || game.playImageUrl || puzzle.imageUrl)
            : (puzzle.thumbnailUrl || game.thumbnailUrl || puzzle.imageUrl),
          metadata: includeDetail ? metadata : catalogueMetadata,
          requiresPurchase: metadata?.pricing?.access !== "FREE" && (Number(metadata?.pricing?.monthlyAmountMinor ?? metadata?.pricing?.amountMinor ?? 0) > 0 || Number(metadata?.pricing?.yearlyAmountMinor ?? 0) > 0),
        };
      }),
    }));
    catalogueCache.set(cacheKey, {
      data,
      freshUntil: Date.now() + CATALOGUE_TTL_MS,
      staleUntil: Date.now() + CATALOGUE_TTL_MS + CATALOGUE_STALE_MS,
    });
    res.set("Cache-Control", includeDetail ? "private, no-store" : "public, max-age=30, stale-while-revalidate=60");
    return res.json({ data });
  } catch (error) {
    if (cached && Date.now() < cached.staleUntil) {
      console.warn("Serving stale game catalogue after database query failure.");
      res.set("Cache-Control", includeDetail ? "private, no-store" : "public, max-age=15, stale-while-revalidate=60");
      return res.json({ data: cached.data });
    }
    return next(error);
  }
});

const progressSchema = z.object({
  puzzleId: z.string().min(1).max(64),
  state: z.record(z.unknown()),
  elapsedSeconds: z.number().int().min(0).max(86400).optional(),
  completed: z.boolean().optional(),
});

function activeDeviceId(req) {
  const value = String(req.get("x-igiti-device-id") || "").trim();
  return /^[a-z0-9-]{16,80}$/i.test(value) ? value : null;
}

async function claimActiveDevice(req, player, decoded) {
  // Administrators and owners may work from several trusted devices. The
  // one-device rule protects customer, school, teacher, and student accounts.
  if (["ADMIN", "OWNER"].includes(player.role)) return { permitted: true, player };
  const deviceId = activeDeviceId(req);
  if (!deviceId) return { permitted: false, error: "This device could not be identified. Refresh Igiti Play and sign in again." };
  const authTime = Number(decoded.auth_time || 0);
  if (!Number.isSafeInteger(authTime) || authTime < 1) return { permitted: false, error: "Your sign-in session is incomplete. Please sign in again." };
  if (!player.activeDeviceId || player.activeDeviceId === deviceId || authTime > Number(player.activeAuthTime || 0)) {
    const updated = await prisma.playerProfile.update({
      where: { id: player.id },
      data: { activeDeviceId: deviceId, activeAuthTime: authTime, activeDeviceAt: new Date() },
    });
    return { permitted: true, player: updated };
  }
  return { permitted: false, error: "This account is active on another device. Signing in here will safely sign out the other device." };
}

async function requirePlayer(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Authentication required." });
  if (!admin.apps.length) return res.status(503).json({ error: "Firebase authentication is not configured on the API." });
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    const email = String(decoded.email || "").trim().toLowerCase();
    const configuredRole = configuredRoleForEmail(email);
    const player = await prisma.playerProfile.upsert({
      where: { firebaseUid: decoded.uid },
      update: {
        displayName: decoded.name || undefined,
        avatarUrl: decoded.picture || undefined,
        ...(configuredRole ? { role: configuredRole } : {}),
      },
      create: { firebaseUid: decoded.uid, displayName: decoded.name || null, avatarUrl: decoded.picture || null, role: configuredRole || "PLAYER" },
    });
    if (player.isDisabled) return res.status(403).json({ error: "This player account is unavailable." });
    const device = await claimActiveDevice(req, player, decoded);
    if (!device.permitted) return res.status(401).json({ error: device.error, code: "DEVICE_REPLACED" });
    req.player = { ...device.player, email };
    next();
  } catch {
    return res.status(401).json({ error: "The session could not be verified." });
  }
}

// A public signup may choose only a player-facing role.  Privileged roles are
// never self-service, and accounts explicitly managed by the owner cannot
// overwrite their assigned role here.
const selfRoleSchema = z.object({ role: z.enum(["PLAYER", "SCHOOL", "TEACHER", "STUDENT"]) });
const schoolNameSchema = z.object({ name: z.string().trim().min(2).max(160) });
const schoolMembershipSchema = z.object({ schoolId: z.string().trim().min(1).max(64) });
const schoolInviteSchema = z.object({ firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), email: z.string().trim().email().max(254), role: z.enum(["TEACHER", "STUDENT"]) });
app.put("/v1/me/role", requirePlayer, async (req, res, next) => {
  const parsed = selfRoleSchema.safeParse(req.body);
  if (!parsed.success || !selfSelectableRoles.has(parsed.data?.role)) {
    return res.status(400).json({ error: "Choose a valid account role." });
  }
  if (configuredRoleForEmail(req.player.email)) {
    return res.status(403).json({ error: "This account's role is managed by the platform owner." });
  }
  try {
    const player = await prisma.playerProfile.update({
      where: { id: req.player.id }, data: { role: parsed.data.role },
      select: { id: true, role: true },
    });
    res.json({ data: player });
  } catch (error) { next(error); }
});

app.get("/v1/schools", async (_req, res, next) => {
  try {
    const schools = await prisma.school.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
    res.json({ data: schools });
  } catch (error) { next(error); }
});

app.get("/v1/school-invites/:token", async (req, res, next) => {
  try {
    const invite = await prisma.schoolInvite.findFirst({ where: { token: String(req.params.token || ""), acceptedAt: null, expiresAt: { gt: new Date() } }, select: { firstName: true, role: true, school: { select: { name: true } } } });
    if (!invite) return res.status(404).json({ error: "This school invitation is invalid, expired, or has already been used." });
    res.json({ data: { firstName: invite.firstName, role: invite.role, schoolName: invite.school.name } });
  } catch (error) { next(error); }
});

app.get("/v1/me/school-demo", requirePlayer, async (req, res, next) => {
  try {
    const school = await prisma.school.findFirst({ where: { OR: [{ ownerId: req.player.id }, { memberships: { some: { playerId: req.player.id, approvedAt: { not: null } } } }] }, select: { id: true, name: true } });
    const demo = school ? await activeSchoolDemo(school.id) : null;
    res.json({ data: { school, demo: demo ? { title: demo.offer.title, expiresAt: demo.expiresAt, grantedAt: demo.grantedAt } : null } });
  } catch (error) { next(error); }
});

app.put("/v1/me/school", requirePlayer, async (req, res, next) => {
  const parsed = schoolNameSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a school name." });
  if (req.player.role !== "SCHOOL") return res.status(403).json({ error: "Only school accounts can create a school workspace." });
  try {
    const school = await prisma.school.upsert({ where: { ownerId: req.player.id }, update: { name: parsed.data.name }, create: { name: parsed.data.name, ownerId: req.player.id }, select: { id: true, name: true } });
    res.json({ data: school });
  } catch (error) { if (error?.code === "P2002") return res.status(409).json({ error: "That school name is already in use." }); next(error); }
});

async function schoolSeatAvailability(schoolId) {
  const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { ownerId: true, _count: { select: { memberships: true } } } });
  if (!school) return null;
  const now = new Date();
  const entitlement = await prisma.accessEntitlement.findFirst({
    where: { playerId: school.ownerId, resource: "plan:school:all", status: "ACTIVE", startsAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    orderBy: { updatedAt: "desc" }, select: { order: { select: { metadata: true } } },
  });
  const seatLimit = Number(entitlement?.order?.metadata?.seatLimit);
  if (Number.isInteger(seatLimit) && seatLimit > 0) return { school, seatLimit };
  const demo = await activeSchoolDemo(schoolId, now);
  return { school, seatLimit: Number(demo?.offer.seatLimit) > 0 ? Number(demo.offer.seatLimit) : null };
}

function activeEntitlementFilters(now = new Date()) {
  return {
    status: "ACTIVE",
    startsAt: { lte: now },
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}

function activeAccessWhere(resource, now = new Date()) {
  return { resource, ...activeEntitlementFilters(now) };
}

async function activeSchoolDemo(schoolId, now = new Date()) {
  if (!schoolId) return null;
  const setting = await prisma.appSetting.findUnique({ where: { key: "commerce.school-demo-plans" }, select: { value: true } });
  const entry = setting?.value && typeof setting.value === "object" && !Array.isArray(setting.value) ? setting.value[schoolId] : null;
  if (!entry || typeof entry !== "object" || typeof entry.offerKey !== "string") return null;
  if (entry.expiresAt && (Number.isNaN(+new Date(entry.expiresAt)) || new Date(entry.expiresAt) <= now)) return null;
  const offer = await prisma.accessOffer.findFirst({ where: { key: entry.offerKey, resource: "plan:school:all", isActive: true }, select: { key: true, title: true, seatLimit: true } });
  return offer ? { offer, grantedAt: entry.grantedAt || null, expiresAt: entry.expiresAt || null } : null;
}

// Student assignments are a delivery mechanism for a school's paid plan, not
// a permanent bypass. This keeps access in sync with a plan expiry, revocation,
// or upgrade without trusting anything held in the browser.
async function hasActiveSchoolPlan(schoolId) {
  if (!schoolId) return false;
  const school = await prisma.school.findFirst({
    where: { id: schoolId, owner: { entitlements: { some: activeAccessWhere("plan:school:all") } } },
    select: { id: true },
  });
  return Boolean(school) || Boolean(await activeSchoolDemo(schoolId));
}

// A school may subscribe to the full catalogue or to one puzzle/card mode.
// Assignments only work while the owner still holds the matching entitlement.
async function hasActiveSchoolResource(schoolId, resources) {
  if (!schoolId) return false;
  const allowedResources = [...new Set([...(resources || []), "plan:school:all"])];
  const school = await prisma.school.findFirst({
    where: { id: schoolId, owner: { entitlements: { some: { resource: { in: allowedResources }, ...activeEntitlementFilters() } } } },
    select: { id: true },
  });
  return Boolean(school) || Boolean(await activeSchoolDemo(schoolId));
}

app.put("/v1/me/school-membership", requirePlayer, async (req, res, next) => {
  const parsed = schoolMembershipSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a valid school." });
  if (!["TEACHER", "STUDENT"].includes(req.player.role)) return res.status(403).json({ error: "Only teacher and student accounts can choose a school." });
  try {
    const availability = await schoolSeatAvailability(parsed.data.schoolId);
    if (!availability) return res.status(404).json({ error: "School not found." });
    const school = await prisma.school.findUnique({ where: { id: parsed.data.schoolId }, select: { id: true, name: true } });
    const existing = await prisma.schoolMembership.findUnique({ where: { schoolId_playerId: { schoolId: school.id, playerId: req.player.id } }, select: { id: true, approvedAt: true } });
    if (!existing && availability.seatLimit && availability.school._count.memberships >= availability.seatLimit) {
      return res.status(409).json({ error: `This school has reached its ${availability.seatLimit}-learner plan limit. Ask the school owner to upgrade the plan.` });
    }
    const membership = await prisma.schoolMembership.upsert({
      where: { schoolId_playerId: { schoolId: school.id, playerId: req.player.id } },
      // Keep an approved member approved; a changed role or a new request
      // needs the school's explicit review before it can become active.
      update: existing?.approvedAt ? {} : { role: req.player.role, approvedAt: null },
      create: { schoolId: school.id, playerId: req.player.id, role: req.player.role, approvedAt: null },
      select: { id: true, schoolId: true, role: true, approvedAt: true },
    });
    res.json({ data: { ...membership, school, pending: !membership.approvedAt } });
  } catch (error) { next(error); }
});

app.get("/v1/me/school-members", requirePlayer, async (req, res, next) => {
  if (req.player.role !== "SCHOOL") return res.status(403).json({ error: "Only school accounts can manage school members." });
  try {
    const school = await prisma.school.findUnique({
      where: { ownerId: req.player.id },
      select: { id: true, name: true, memberships: { orderBy: [{ approvedAt: "asc" }, { createdAt: "asc" }], select: { id: true, role: true, createdAt: true, approvedAt: true, player: { select: { id: true, displayName: true } } } } },
    });
    res.json({ data: { school, members: school?.memberships || [] } });
  } catch (error) { next(error); }
});

const schoolMemberActionSchema = z.object({ action: z.enum(["approve", "revoke"]) });
app.patch("/v1/me/school-members/:membershipId", requirePlayer, async (req, res, next) => {
  if (req.player.role !== "SCHOOL") return res.status(403).json({ error: "Only school accounts can manage school members." });
  const parsed = schoolMemberActionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose whether to approve or revoke this member." });
  try {
    const school = await prisma.school.findUnique({ where: { ownerId: req.player.id }, select: { id: true } });
    const membership = school && await prisma.schoolMembership.findFirst({ where: { id: req.params.membershipId, schoolId: school.id }, select: { id: true } });
    if (!membership) return res.status(404).json({ error: "School member not found." });
    if (parsed.data.action === "revoke") {
      await prisma.schoolMembership.delete({ where: { id: membership.id } });
      return res.json({ data: { id: membership.id, revoked: true } });
    }
    const approved = await prisma.schoolMembership.update({ where: { id: membership.id }, data: { approvedAt: new Date() }, select: { id: true, approvedAt: true } });
    return res.json({ data: approved });
  } catch (error) { next(error); }
});

app.post("/v1/me/school-invites", requirePlayer, async (req, res, next) => {
  if (req.player.role !== "SCHOOL") return res.status(403).json({ error: "Only school accounts can invite teachers and students." });
  const parsed = schoolInviteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a first name, last name, email, and school role." });
  try {
    const school = await prisma.school.findUnique({ where: { ownerId: req.player.id }, select: { id: true } });
    if (!school) return res.status(409).json({ error: "Create your school workspace before inviting members." });
    const email = parsed.data.email.toLowerCase();
    const invite = await prisma.schoolInvite.upsert({
      where: { schoolId_email: { schoolId: school.id, email } },
      update: { firstName: parsed.data.firstName, lastName: parsed.data.lastName, role: parsed.data.role, token: crypto.randomUUID(), expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000), acceptedAt: null, acceptedById: null },
      create: { schoolId: school.id, email, firstName: parsed.data.firstName, lastName: parsed.data.lastName, role: parsed.data.role, token: crypto.randomUUID(), expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) },
      select: { id: true, token: true, email: true, firstName: true, lastName: true, role: true, expiresAt: true },
    });
    res.status(201).json({ data: invite });
  } catch (error) { next(error); }
});

app.post("/v1/me/school-invites/:token/accept", requirePlayer, async (req, res, next) => {
  try {
    const invite = await prisma.schoolInvite.findFirst({ where: { token: String(req.params.token || ""), acceptedAt: null, expiresAt: { gt: new Date() } }, select: { id: true, schoolId: true, email: true, role: true, school: { select: { id: true, name: true } } } });
    if (!invite) return res.status(404).json({ error: "This school invitation is invalid, expired, or has already been used." });
    if (req.player.email.toLowerCase() !== invite.email || req.player.role !== invite.role) return res.status(403).json({ error: "Sign in with the invited email and choose the invited school role to accept this invitation." });
    const availability = await schoolSeatAvailability(invite.schoolId);
    if (!availability) return res.status(404).json({ error: "This school is no longer available." });
    const existing = await prisma.schoolMembership.findUnique({ where: { schoolId_playerId: { schoolId: invite.schoolId, playerId: req.player.id } }, select: { id: true } });
    if (!existing && availability.seatLimit && availability.school._count.memberships >= availability.seatLimit) return res.status(409).json({ error: "This school has reached its plan limit. Ask the school owner to add a seat." });
    const membership = await prisma.$transaction(async (tx) => {
      const member = await tx.schoolMembership.upsert({ where: { schoolId_playerId: { schoolId: invite.schoolId, playerId: req.player.id } }, update: { role: invite.role, approvedAt: new Date() }, create: { schoolId: invite.schoolId, playerId: req.player.id, role: invite.role, approvedAt: new Date() } });
      await tx.schoolInvite.update({ where: { id: invite.id }, data: { acceptedAt: new Date(), acceptedById: req.player.id } });
      return member;
    });
    res.json({ data: { membership, school: invite.school } });
  } catch (error) { next(error); }
});

const checkoutCustomerSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().regex(/^\+?[0-9()\-\s]{7,24}$/, "Enter a valid phone number."),
  addressLine1: z.string().trim().min(3).max(160),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  postalCode: z.string().trim().min(2).max(24),
});
const checkoutSchema = z.object({ offerKey: z.string().trim().min(1).max(120), recurringConsent: z.boolean().optional().default(false), geoCountry: z.string().trim().regex(/^[A-Za-z]{2}$/), geoIssuedAt: z.number().int().positive(), geoSignature: z.string().regex(/^[a-f0-9]{64}$/i), customer: checkoutCustomerSchema });
const ALL_ACCESS_RESOURCES = ["plan:user:all", "plan:school:all"];
const CARD_MODE_IDS = new Set(["quick-facts", "matching", "card-war", "guess-country", "who-am-i", "regional", "thematic", "roleplay"]);
const CARD_MODE_LABELS = { "quick-facts": "Quick Facts Showdown", matching: "Country Matching", "card-war": "Igiti Card War", "guess-country": "Guess the Country", "who-am-i": "Who am I?", regional: "Regional Challenges", thematic: "Thematic Discovery", roleplay: "Country Roleplay Day" };
function cardModeLabel(resource) { return `A-54 · ${CARD_MODE_LABELS[String(resource).slice("card-mode:".length)] || "Card mode"}`; }

function verifiedGeoCountry({ geoCountry, geoIssuedAt, geoSignature }) {
  const country = normalizedCountry(geoCountry);
  const issuedAt = Number(geoIssuedAt);
  const secret = process.env.GEO_LOCATION_SIGNING_SECRET;
  if (!country || !secret || !Number.isSafeInteger(issuedAt) || Math.abs(Date.now() - issuedAt) > 5 * 60_000) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${country}.${issuedAt}`).digest("hex");
  const received = Buffer.from(String(geoSignature), "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  return received.length === expectedBuffer.length && crypto.timingSafeEqual(received, expectedBuffer) ? country : null;
}

function expiryFor(interval, now = new Date()) {
  if (interval === "ONE_TIME") return null;
  const expiry = new Date(now);
  if (interval === "MONTHLY") expiry.setMonth(expiry.getMonth() + 1);
  if (interval === "YEARLY") expiry.setFullYear(expiry.getFullYear() + 1);
  return expiry;
}

function pesapalDate(date) {
  return `${String(date.getDate()).padStart(2, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${date.getFullYear()}`;
}

function recurringSubscriptionFor(offer, orderId, now = new Date()) {
  if (!["MONTHLY", "YEARLY"].includes(offer.interval)) return null;
  const start = expiryFor(offer.interval, now);
  const end = new Date(now);
  end.setFullYear(end.getFullYear() + 5);
  return { accountNumber: orderId, details: { start_date: pesapalDate(start), end_date: pesapalDate(end), frequency: offer.interval } };
}

async function resourceAccessForPlayer(player, resource, { requirePurchase = false } = {}) {
  const cardMode = resource.startsWith("card-mode:");
  // Existing paid, individual mode access remains honoured until expiry, but
  // new A-54 purchases go through the complete-deck subscription only.
  const eligibleOfferResources = cardMode ? [resource, "card:all"] : [resource];
  const [directOffer, deckOffer, allAccessOffers, assignment] = await Promise.all([
    prisma.accessOffer.findFirst({
      where: { resource: cardMode ? "card:all" : resource, isActive: true, interval: { in: ["MONTHLY", "YEARLY"] } },
      orderBy: { amountMinor: "asc" },
      select: { key: true, title: true, amountMinor: true, currency: true, interval: true, resource: true },
    }),
    Promise.resolve(null),
    prisma.accessOffer.findMany({
      where: { resource: { in: ALL_ACCESS_RESOURCES }, isActive: true, amountMinor: { gt: 0 }, interval: { in: ["MONTHLY", "YEARLY"] } },
      select: { key: true, title: true, amountMinor: true, currency: true, interval: true, resource: true },
    }),
    prisma.resourceAssignment.findFirst({
      where: { recipientId: player.id, resource: { in: eligibleOfferResources } },
      select: { id: true, dueAt: true, schoolId: true },
    }),
  ]);
  // An active zero-price direct offer deliberately means free play. When an
  // item has no offer, it is also free; a catalogue pass must never turn a
  // specifically-free game into paid content.
  if (!cardMode && directOffer && directOffer.amountMinor < 1) return { permitted: true, paid: false, offer: null, freePreview: true };
  const offer = directOffer?.amountMinor > 0 ? directOffer : deckOffer;
  // Platform operators need access to test and administer paid content.
  const purchaseOffer = offer || allAccessOffers.find((item) => item.resource === (player.role === "SCHOOL" ? "plan:school:all" : "plan:user:all")) || allAccessOffers[0];
  if (["ADMIN", "OWNER", "CONTENT_MANAGER", "MODERATOR"].includes(player.role)) return { permitted: true, paid: true, offer: purchaseOffer, operator: true };
  if (!offer) return { permitted: cardMode ? false : true, paid: cardMode, offer: null, configurationMissing: cardMode };
  if (assignment && await hasActiveSchoolResource(assignment.schoolId, eligibleOfferResources)) return { permitted: true, paid: true, offer: purchaseOffer, assignment };
  const now = new Date();
  const activeAccess = activeEntitlementFilters(now);
  const entitlement = await prisma.accessEntitlement.findFirst({
    where: { playerId: player.id, resource: { in: [...eligibleOfferResources, "plan:user:all"] }, ...activeAccess },
    select: { id: true, expiresAt: true },
  });
  if (entitlement) return { permitted: true, paid: true, offer: purchaseOffer, entitlement };
  // A school plan is bought by its owner and covers only that school's members.
  const schoolAccess = await prisma.school.findFirst({
    where: {
      // A teacher can prepare a lesson, but enrolled students receive access
      // through a direct school assignment. This avoids opening the full paid
      // catalogue merely because a student selected a school.
      OR: [{ ownerId: player.id }, { memberships: { some: { playerId: player.id, role: "TEACHER", approvedAt: { not: null } } } }],
    },
    select: { id: true, owner: { select: { entitlements: { where: { resource: "plan:school:all", ...activeAccess }, select: { id: true, expiresAt: true }, take: 1 } } } },
  });
  const schoolEntitlement = schoolAccess?.owner.entitlements[0] || null;
  const demo = schoolAccess ? await activeSchoolDemo(schoolAccess.id) : null;
  return { permitted: Boolean(schoolEntitlement || demo), paid: true, offer: purchaseOffer, entitlement: schoolEntitlement, schoolId: schoolAccess?.id || null, demo: Boolean(demo) };
}

async function puzzleAccessForPlayer(player, puzzleId) {
  const puzzle = await prisma.puzzle.findFirst({
    where: { id: puzzleId, isActive: true, game: { status: "PUBLISHED" } },
    select: { id: true, metadata: true },
  });
  if (!puzzle) return { found: false, permitted: false, paid: false, offer: null };
  // A zero-priced puzzle remains free, even when the platform has a paid
  // catalogue plan. This is intentionally based on the puzzle configuration.
  const pricing = puzzle.metadata?.pricing;
  const monthlyPriceMinor = Number(pricing?.monthlyAmountMinor ?? pricing?.amountMinor ?? 0);
  const yearlyPriceMinor = Number(pricing?.yearlyAmountMinor ?? 0);
  if (pricing?.access === "FREE" || (!Number.isFinite(monthlyPriceMinor) || monthlyPriceMinor < 1) && (!Number.isFinite(yearlyPriceMinor) || yearlyPriceMinor < 1)) {
    return { found: true, permitted: true, paid: false, offer: null, freePreview: true };
  }
  const assignment = await prisma.gameAssignment.findFirst({ where: { recipientId: player.id, game: { puzzles: { some: { id: puzzleId } } } }, select: { id: true, dueAt: true, schoolId: true } });
  if (assignment && await hasActiveSchoolResource(assignment.schoolId, [`puzzle:${puzzle.id}`])) return { found: true, permitted: true, paid: true, offer: null, assignment };
  return { found: true, ...(await resourceAccessForPlayer(player, `puzzle:${puzzle.id}`, { requirePurchase: true })) };
}

// Content can be re-uploaded as a replacement puzzle. When an owner has
// accidentally left an older duplicate offer active, honour a buyer's already
// verified payment for the exact same named monthly/yearly product, without
// extending its original term or accepting a browser assertion of payment.
async function repairRecreatedPuzzleEntitlement(player, puzzleId) {
  const puzzle = await prisma.puzzle.findFirst({ where: { id: puzzleId, isActive: true, game: { status: "PUBLISHED" } }, select: { id: true, title: true } });
  if (!puzzle) return false;
  const orders = await prisma.paymentOrder.findMany({ where: { playerId: player.id, provider: "PESAPAL", status: "PAID", paidAt: { not: null } }, orderBy: { paidAt: "desc" }, take: 40, select: { id: true, paidAt: true, metadata: true } });
  const match = orders.find((order) => {
    const metadata = order.metadata && typeof order.metadata === "object" && !Array.isArray(order.metadata) ? order.metadata : {};
    const interval = String(metadata.interval || "");
    return ["MONTHLY", "YEARLY"].includes(interval) && String(metadata.resource || "").startsWith("puzzle:") && String(metadata.title || "") === `${puzzle.title} · ${interval === "MONTHLY" ? "Monthly" : "Annual"} access`;
  });
  if (!match) return false;
  const metadata = match.metadata;
  const interval = String(metadata.interval);
  const paidAt = match.paidAt || new Date();
  const expiresAt = expiryFor(interval, paidAt);
  if (expiresAt && expiresAt <= new Date()) return false;
  await prisma.accessEntitlement.upsert({
    where: { playerId_resource: { playerId: player.id, resource: `puzzle:${puzzle.id}` } },
    update: { status: "ACTIVE", orderId: match.id, startsAt: paidAt, expiresAt },
    create: { playerId: player.id, orderId: match.id, resource: `puzzle:${puzzle.id}`, startsAt: paidAt, expiresAt },
  });
  return true;
}

function paymentStatusFromPesapal(transaction) {
  const status = String(transaction.payment_status_description || "").toUpperCase();
  if (status === "COMPLETED" || Number(transaction.status_code) === 1) return "PAID";
  if (status === "FAILED" || Number(transaction.status_code) === 2) return "FAILED";
  if (status === "REVERSED" || Number(transaction.status_code) === 3) return "REFUNDED";
  return "PROCESSING";
}

async function reconcilePesapalPayment({ orderTrackingId, merchantReference }) {
  const order = await prisma.paymentOrder.findFirst({
    where: { provider: "PESAPAL", OR: [{ providerOrderId: orderTrackingId }, { id: merchantReference }] },
    include: { player: { select: { id: true } } },
  });
  if (!order) return { order: null, status: "unknown" };
  const transaction = await getPesapalTransaction(orderTrackingId);
  // The provider response must map to the specific server-created order before
  // it can affect access. Browser callback query parameters are never trusted.
  if (transaction.merchant_reference !== order.id || String(transaction.currency || "").toUpperCase() !== order.currency || Math.round(Number(transaction.amount) * 100) !== order.amountMinor) {
    throw new Error("Pesapal verification did not match the expected order.");
  }
  const status = paymentStatusFromPesapal(transaction);
  const providerEventId = `${orderTrackingId}:${transaction.status_code || transaction.payment_status_description || "unknown"}`.slice(0, 191);
  await prisma.$transaction(async (tx) => {
    await tx.paymentEvent.upsert({
      where: { providerEventId },
      update: { verified: true, payload: transaction },
      create: { orderId: order.id, providerEventId, eventType: "pesapal.transaction_status", verified: true, payload: transaction },
    });
    await tx.paymentOrder.update({ where: { id: order.id }, data: { status, paidAt: status === "PAID" ? (order.paidAt || new Date()) : order.paidAt } });
    if (status === "PAID") {
      const metadata = order.metadata || {};
      const resource = String(metadata.resource || "");
      const interval = String(metadata.interval || "ONE_TIME");
      if (!resource) throw new Error("Paid order is missing its access resource.");
      await tx.accessEntitlement.upsert({
        where: { playerId_resource: { playerId: order.playerId, resource } },
        update: { status: "ACTIVE", orderId: order.id, startsAt: new Date(), expiresAt: expiryFor(interval) },
        create: { playerId: order.playerId, orderId: order.id, resource, expiresAt: expiryFor(interval) },
      });
    }
  });
  return { order, status };
}

app.post("/v1/checkout/orders", requirePlayer, async (req, res, next) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Choose a valid offer." });
  if (!pesapalConfiguration().configured) return res.status(503).json({ error: "Pesapal checkout is not configured yet." });
  try {
    const offer = await prisma.accessOffer.findFirst({ where: { key: parsed.data.offerKey, isActive: true } });
    if (!offer) return res.status(404).json({ error: "That offer is no longer available." });
    if (offer.amountMinor < 1) return res.status(400).json({ error: "This offer does not have a payable price." });
    if (!["MONTHLY", "YEARLY"].includes(offer.interval)) return res.status(410).json({ error: "Lifetime and one-time access offers are no longer available. Choose a subscription plan instead." });
    // Keep each checkout path unambiguous. Schools buy a school licence; an
    // individual player buys personal content or a player pass. Learners and
    // teachers receive access through their school's assignments instead.
    if (offer.resource === "plan:school:all" && req.player.role !== "SCHOOL") return res.status(403).json({ error: "Only a school account can buy a school plan." });
    if (offer.resource === "plan:user:all" && req.player.role !== "PLAYER") return res.status(403).json({ error: "The player pass is available to individual player accounts. School members receive access through their school." });
    if (offer.kind === "GAME" && !["PLAYER", "SCHOOL"].includes(req.player.role)) return res.status(403).json({ error: "Only player or school accounts can purchase a game subscription. Students and teachers receive assigned access through their school." });
    const billingCountry = verifiedGeoCountry(parsed.data);
    if (!billingCountry) return res.status(403).json({ error: "We could not securely determine your checkout location. Disable any VPN and try again." });
    const pricedOffer = await regionalOffer(offer, billingCountry);
    const nameParts = parsed.data.customer.fullName.trim().split(/\s+/);
    const firstName = nameParts.shift() || "Igiti";
    const lastName = nameParts.pop() || firstName;
    const middleName = nameParts.join(" ");
    const order = await prisma.paymentOrder.create({
      data: {
        playerId: req.player.id, provider: "PESAPAL", amountMinor: pricedOffer.amountMinor, currency: pricedOffer.currency,
        idempotencyKey: `pesapal:${crypto.randomUUID()}`,
        metadata: { offerKey: offer.key, resource: offer.resource, interval: offer.interval, title: offer.title, recurringConsent: Boolean(parsed.data.recurringConsent && ["MONTHLY", "YEARLY"].includes(offer.interval)), seatLimit: offer.seatLimit, billingCountry, pricingTier: pricedOffer.pricingTier, baseAmountMinor: offer.amountMinor, baseCurrency: offer.currency, customer: parsed.data.customer },
      },
    });
    try {
      const subscription = parsed.data.recurringConsent ? recurringSubscriptionFor(offer, order.id) : null;
      const checkout = await createPesapalOrder({
        merchantReference: order.id, amountMinor: pricedOffer.amountMinor, currency: pricedOffer.currency,
        description: offer.title,
        billingAddress: { email_address: parsed.data.customer.email, phone_number: parsed.data.customer.phone, country_code: billingCountry, first_name: firstName, middle_name: middleName, last_name: lastName, line_1: parsed.data.customer.addressLine1, line_2: "", city: parsed.data.customer.city, state: parsed.data.customer.state, postal_code: parsed.data.customer.postalCode, zip_code: parsed.data.customer.postalCode }, subscription,
      });
      await prisma.paymentOrder.update({ where: { id: order.id }, data: { providerOrderId: checkout.order_tracking_id, status: "PROCESSING" } });
      return res.status(201).json({ data: { redirectUrl: checkout.redirect_url, orderId: order.id } });
    } catch (error) {
      await prisma.paymentOrder.update({ where: { id: order.id }, data: { status: "FAILED", metadata: { ...(order.metadata || {}), providerError: "checkout_creation_failed" } } });
      throw error;
    }
  } catch (error) { next(error); }
});

// Pesapal sends an IPN when payment changes. We always query its API again;
// no access is granted from the IPN or browser redirect parameters themselves.
async function pesapalIpn(req, res) {
  const orderTrackingId = String(req.query.OrderTrackingId || req.body?.OrderTrackingId || "").trim();
  const merchantReference = String(req.query.OrderMerchantReference || req.body?.OrderMerchantReference || "").trim();
  if (!orderTrackingId || !merchantReference) return res.status(400).json({ status: 500, error: "Missing Pesapal order identifiers." });
  try {
    await reconcilePesapalPayment({ orderTrackingId, merchantReference });
    return res.json({ orderNotificationType: String(req.query.OrderNotificationType || req.body?.OrderNotificationType || "IPNCHANGE"), orderTrackingId, orderMerchantReference: merchantReference, status: 200 });
  } catch (error) {
    console.error("Pesapal IPN processing failed", error);
    return res.status(500).json({ orderTrackingId, orderMerchantReference: merchantReference, status: 500 });
  }
}

app.get("/v1/payments/pesapal/ipn", pesapalIpn);
app.post("/v1/payments/pesapal/ipn", pesapalIpn);
app.get("/v1/payments/pesapal/return", async (req, res) => {
  // A return route is deliberately informational. The IPN path above performs
  // the authoritative reconciliation before an entitlement is ever created.
  const orderTrackingId = String(req.query.OrderTrackingId || "").trim();
  if (orderTrackingId) {
    try { await reconcilePesapalPayment({ orderTrackingId, merchantReference: String(req.query.OrderMerchantReference || "").trim() }); } catch (error) { console.warn("Pesapal return verification pending", error.message); }
  }
  const origin = allowedOrigins[0] || "http://localhost:5173";
  return res.redirect(`${origin.replace(/\/$/, "")}/workspace?payment=processing`);
});

// Pesapal IPNs are authoritative, but networks and browser returns are not
// guaranteed to arrive in a particular order. A signed-in buyer can safely
// ask us to re-check only their own pending orders; each result is still
// verified against Pesapal before any entitlement is written.
app.post("/v1/me/payments/reconcile", requirePlayer, async (req, res, next) => {
  try {
    const orders = await prisma.paymentOrder.findMany({
      where: { playerId: req.player.id, provider: "PESAPAL", status: { in: ["PENDING", "PROCESSING"] }, providerOrderId: { not: null } },
      orderBy: { createdAt: "desc" }, take: 8,
      select: { id: true, providerOrderId: true },
    });
    const results = await Promise.all(orders.map(async (order) => {
      try {
        const result = await reconcilePesapalPayment({ orderTrackingId: order.providerOrderId, merchantReference: order.id });
        return { orderId: order.id, status: result.status };
      } catch {
        // A still-pending gateway transaction is not an application error.
        return { orderId: order.id, status: "PROCESSING" };
      }
    }));
    res.json({ data: { checked: results.length, results } });
  } catch (error) { next(error); }
});

app.post("/v1/me/puzzles/:puzzleId/repair-access", requirePlayer, async (req, res, next) => {
  try {
    const repaired = await repairRecreatedPuzzleEntitlement(req.player, req.params.puzzleId);
    const access = await puzzleAccessForPlayer(req.player, req.params.puzzleId);
    res.json({ data: { repaired, access } });
  } catch (error) { next(error); }
});

const assignmentSchema = z.object({
  gameId: z.string().min(1).max(64), recipientId: z.string().min(1).max(64), schoolId: z.string().min(1).max(64).optional(),
  dueAt: z.string().datetime().optional(),
});
const resourceAssignmentSchema = z.object({
  resource: z.string().regex(/^card-mode:[a-z0-9-]{2,80}$/), recipientId: z.string().min(1).max(64), schoolId: z.string().min(1).max(64).optional(),
  dueAt: z.string().datetime().optional(),
});

// One server-owned view of what this account can really use. The browser never
// infers access from a label or a price: every returned game has passed the
// same entitlement/assignment check that protects play and progress writes.
async function dashboardForPlayer(player) {
  const now = new Date();
  const [publishedGames, progress, entitlements] = await Promise.all([
    prisma.game.findMany({
      where: { status: "PUBLISHED" },
      orderBy: [{ publishedAt: "desc" }, { title: "asc" }],
      select: { id: true, title: true, slug: true, coverImage: true, category: true, puzzles: { where: { isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, title: true, slug: true, pieceCount: true, difficulty: true } } },
    }),
    prisma.puzzleProgress.findMany({
      where: { playerId: player.id }, orderBy: { updatedAt: "desc" },
      select: { puzzleId: true, completedAt: true, elapsedSeconds: true, updatedAt: true, puzzle: { select: { title: true, game: { select: { id: true, title: true, slug: true, coverImage: true } } } } },
    }),
    prisma.accessEntitlement.findMany({
      where: { playerId: player.id, status: "ACTIVE", startsAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { resource: true, startsAt: true, expiresAt: true, orderId: true, order: { select: { metadata: true } } },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const puzzles = publishedGames.flatMap((game) => game.puzzles.map((puzzle) => ({ game, puzzle })));
  const checks = await Promise.all(puzzles.map(async ({ game, puzzle }) => ({ game, puzzle, access: await puzzleAccessForPlayer(player, puzzle.id) })));
  return {
    accessibleGames: checks.filter(({ access }) => access.permitted).map(({ game, puzzle, access }) => ({ gameId: game.id, gameTitle: game.title, gameSlug: game.slug, coverImage: game.coverImage, category: game.category, puzzleId: puzzle.id, puzzleTitle: puzzle.title, puzzleSlug: puzzle.slug, pieceCount: puzzle.pieceCount, difficulty: puzzle.difficulty, accessSource: access.assignment ? "SCHOOL_ASSIGNMENT" : access.freePreview ? "FREE" : access.operator ? "ADMIN" : access.entitlement ? "SUBSCRIPTION" : access.demo ? "SCHOOL_DEMO" : "SCHOOL_PLAN" })),
    progress: progress.map((item) => ({ puzzleId: item.puzzleId, completedAt: item.completedAt, elapsedSeconds: item.elapsedSeconds, updatedAt: item.updatedAt, puzzleTitle: item.puzzle.title, game: item.puzzle.game })),
    entitlements: entitlements.map(({ order, ...entitlement }) => ({ ...entitlement, offerKey: String(order?.metadata?.offerKey || "") || null })),
  };
}

app.get("/v1/me/workspace", requirePlayer, async (req, res, next) => {
  try {
    const player = req.player;
    const base = { role: player.role, player: { id: player.id, displayName: player.displayName } };
    const dashboard = await dashboardForPlayer(player);
    if (player.role === "SCHOOL") {
      const school = await prisma.school.findUnique({
        where: { ownerId: player.id },
        select: { id: true, name: true, memberships: { orderBy: [{ approvedAt: "asc" }, { createdAt: "asc" }], select: { id: true, role: true, createdAt: true, approvedAt: true, player: { select: { id: true, displayName: true } } } } },
      });
      const members = school?.memberships || [];
      return res.json({ data: { ...base, ...dashboard, workspace: "SCHOOL", school: school ? { id: school.id, name: school.name } : null, members, recipients: members.filter((member) => member.role === "STUDENT" && member.approvedAt).map((member) => member.player) } });
    }
    if (player.role === "TEACHER") {
      const membership = await prisma.schoolMembership.findFirst({
        where: { playerId: player.id, role: "TEACHER", approvedAt: { not: null } },
        select: { school: { select: { id: true, name: true } } },
      });
      return res.json({ data: { ...base, ...dashboard, workspace: "TEACHER", school: membership?.school || null, recipients: [] } });
    }
    const membership = player.role === "STUDENT" ? await prisma.schoolMembership.findFirst({ where: { playerId: player.id, role: "STUDENT", approvedAt: { not: null } }, select: { school: { select: { id: true, name: true } } } }) : null;
    const [gameAssignments, resourceAssignments] = await Promise.all([
      prisma.gameAssignment.findMany({
      where: { recipientId: player.id }, orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
      select: { id: true, dueAt: true, createdAt: true, game: { select: { id: true, title: true, slug: true, coverImage: true } }, assignedBy: { select: { displayName: true, role: true } }, school: { select: { name: true } } },
      }),
      prisma.resourceAssignment.findMany({
        where: { recipientId: player.id }, orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
        select: { id: true, resource: true, dueAt: true, createdAt: true, assignedBy: { select: { displayName: true, role: true } }, school: { select: { name: true } } },
      }),
    ]);
    const assignments = [...gameAssignments, ...resourceAssignments.map((assignment) => ({ ...assignment, label: cardModeLabel(assignment.resource) }))].sort((left, right) => +new Date(left.dueAt || "9999-12-31") - +new Date(right.dueAt || "9999-12-31"));
    return res.json({ data: { ...base, ...dashboard, workspace: player.role === "STUDENT" ? "STUDENT" : "PLAYER", school: membership?.school || null, assignments } });
  } catch (error) { next(error); }
});

app.get("/v1/me/assignments", requirePlayer, async (req, res, next) => {
  try {
    const [gameAssignments, resourceAssignments] = await Promise.all([
      prisma.gameAssignment.findMany({
      where: { recipientId: req.player.id }, orderBy: { createdAt: "desc" },
      select: { id: true, dueAt: true, createdAt: true, game: { select: { id: true, title: true, slug: true, coverImage: true } }, assignedBy: { select: { displayName: true, role: true } }, school: { select: { id: true, name: true } } },
      }),
      prisma.resourceAssignment.findMany({
        where: { recipientId: req.player.id }, orderBy: { createdAt: "desc" },
        select: { id: true, resource: true, dueAt: true, createdAt: true, assignedBy: { select: { displayName: true, role: true } }, school: { select: { id: true, name: true } } },
      }),
    ]);
    const assignments = [...gameAssignments, ...resourceAssignments.map((assignment) => ({ ...assignment, label: cardModeLabel(assignment.resource) }))].sort((left, right) => +new Date(right.createdAt) - +new Date(left.createdAt));
    res.json({ data: assignments });
  } catch (error) { next(error); }
});

app.post("/v1/me/assignments", requirePlayer, async (req, res, next) => {
  const parsed = assignmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a game, recipient, and an optional ISO due date." });
  try {
    const { gameId, recipientId, schoolId, dueAt } = parsed.data;
    const sender = req.player;
    if (!["SCHOOL", "ADMIN", "OWNER"].includes(sender.role)) return res.status(403).json({ error: "Only school accounts and platform administrators can assign games." });
    const recipient = await prisma.playerProfile.findUnique({ where: { id: recipientId }, select: { id: true, role: true } });
    if (!recipient) return res.status(404).json({ error: "Recipient not found." });
    let resolvedSchoolId = schoolId || null;
    if (sender.role === "SCHOOL") {
      const school = await prisma.school.findUnique({ where: { ownerId: sender.id }, select: { id: true } });
      if (!school || recipient.role !== "STUDENT") return res.status(403).json({ error: "A school may assign games only to its students." });
      const membership = await prisma.schoolMembership.findUnique({ where: { schoolId_playerId: { schoolId: school.id, playerId: recipientId } } });
      if (!membership || membership.role !== "STUDENT" || !membership.approvedAt) return res.status(403).json({ error: "That student must be an approved member of your school." });
      resolvedSchoolId = school.id;
    }
    const game = await prisma.game.findFirst({
      where: { id: gameId, status: "PUBLISHED" },
      select: { puzzles: { where: { isActive: true }, select: { id: true }, take: 1 } },
    });
    if (!game?.puzzles[0]) return res.status(404).json({ error: "That published game is not available for assignment." });
    const senderAccess = await puzzleAccessForPlayer(sender, game.puzzles[0].id);
    if (!senderAccess.permitted) return res.status(402).json({ error: "Purchase or activate access before assigning this game." });
    const assignment = await prisma.gameAssignment.upsert({
      where: { gameId_recipientId: { gameId, recipientId } },
      update: { assignedById: sender.id, schoolId: resolvedSchoolId, dueAt: dueAt ? new Date(dueAt) : null },
      create: { gameId, recipientId, assignedById: sender.id, schoolId: resolvedSchoolId, dueAt: dueAt ? new Date(dueAt) : null },
      select: { id: true, gameId: true, recipientId: true, dueAt: true, schoolId: true },
    });
    res.status(201).json({ data: assignment });
  } catch (error) { next(error); }
});

app.post("/v1/me/resource-assignments", requirePlayer, async (req, res, next) => {
  const parsed = resourceAssignmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a valid A-54 card mode, recipient, and optional ISO due date." });
  try {
    const { resource, recipientId, schoolId, dueAt } = parsed.data;
    const modeId = resource.slice("card-mode:".length);
    if (!CARD_MODE_IDS.has(modeId)) return res.status(400).json({ error: "That A-54 mode does not exist." });
    const sender = req.player;
    if (!["SCHOOL", "ADMIN", "OWNER"].includes(sender.role)) return res.status(403).json({ error: "Only school accounts and platform administrators can assign card modes." });
    const recipient = await prisma.playerProfile.findUnique({ where: { id: recipientId }, select: { id: true, role: true } });
    if (!recipient) return res.status(404).json({ error: "Recipient not found." });
    let resolvedSchoolId = schoolId || null;
    if (sender.role === "SCHOOL") {
      const school = await prisma.school.findUnique({ where: { ownerId: sender.id }, select: { id: true } });
      const membership = school && await prisma.schoolMembership.findUnique({ where: { schoolId_playerId: { schoolId: school.id, playerId: recipientId } } });
      if (!school || recipient.role !== "STUDENT" || membership?.role !== "STUDENT" || !membership.approvedAt) return res.status(403).json({ error: "A school may assign card modes only to approved students in its school." });
      resolvedSchoolId = school.id;
    }
    const senderAccess = await resourceAccessForPlayer(sender, resource, { requirePurchase: true });
    if (!senderAccess.permitted) return res.status(402).json({ error: "Purchase or activate this card mode before assigning it." });
    const assignment = await prisma.resourceAssignment.upsert({
      where: { resource_recipientId: { resource, recipientId } },
      update: { assignedById: sender.id, schoolId: resolvedSchoolId, dueAt: dueAt ? new Date(dueAt) : null },
      create: { resource, recipientId, assignedById: sender.id, schoolId: resolvedSchoolId, dueAt: dueAt ? new Date(dueAt) : null },
      select: { id: true, resource: true, recipientId: true, dueAt: true, schoolId: true },
    });
    res.status(201).json({ data: assignment });
  } catch (error) { next(error); }
});

const multiplayerCreateSchema = z.object({ mode: z.enum([...CARD_MODE_IDS, "puzzle"]), maxPlayers: z.number().int().min(2).max(6).optional().default(4) });
const multiplayerJoinSchema = z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{6}$/) });
const multiplayerAnswerSchema = z.object({ answer: z.string().trim().min(1).max(120) });
const multiplayerQuestions = [
  ["Rwanda", "Kigali", "East"], ["Nigeria", "Abuja", "West"], ["Kenya", "Nairobi", "East"], ["Ghana", "Accra", "West"],
  ["Morocco", "Rabat", "North"], ["South Africa", "Pretoria", "Southern"], ["Tanzania", "Dodoma", "East"], ["Senegal", "Dakar", "West"],
  ["Ethiopia", "Addis Ababa", "East"], ["Egypt", "Cairo", "North"], ["Namibia", "Windhoek", "Southern"], ["Uganda", "Kampala", "East"],
];

function matchCode() { return crypto.randomBytes(4).toString("base64url").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6); }
function normalizedAnswer(value) { return String(value || "").trim().toLocaleLowerCase().replace(/[^a-z0-9]/g, ""); }
function multiplayerQuestion(match, round) {
  const [country, capital, region] = multiplayerQuestions[(round + match.code.charCodeAt(0)) % multiplayerQuestions.length];
  const countryAnswer = ["matching", "guess-country", "regional", "thematic"].includes(match.mode);
  const prompt = countryAnswer
    ? (match.mode === "regional" ? `Which country is in ${region} Africa?` : `Which country has ${capital} as its capital?`)
    : `What is the capital of ${country}?`;
  return { prompt, answer: countryAnswer ? country : capital };
}
function matchPhase(match, now = new Date()) {
  if (now >= match.expiresAt) return { state: "COMPLETE", round: 9, secondsRemaining: 0 };
  if (now < match.startsAt) return { state: "WAITING", round: 0, secondsRemaining: Math.max(0, Math.ceil((match.startsAt - now) / 1000)) };
  const elapsed = Math.floor((now - match.startsAt) / 1000);
  const round = Math.min(9, Math.floor(elapsed / 30));
  return { state: "LIVE", round, secondsRemaining: 30 - (elapsed % 30) };
}
function matchPayload(match, playerId) {
  const phase = matchPhase(match);
  const current = phase.state === "LIVE" ? multiplayerQuestion(match, phase.round) : null;
  return {
    code: match.code, mode: match.mode, maxPlayers: match.maxPlayers, hostId: match.hostId, startsAt: match.startsAt,
    ...phase, question: current ? { prompt: current.prompt, round: phase.round + 1 } : null,
    joined: match.participants.some((participant) => participant.playerId === playerId),
    players: [...match.participants].sort((left, right) => right.score - left.score || +new Date(left.joinedAt) - +new Date(right.joinedAt)).map((participant) => ({
      id: participant.playerId, name: participant.player.displayName || "Igiti player", score: participant.score, correct: participant.correct,
    })),
  };
}
async function findMatch(code) {
  return prisma.multiplayerMatch.findUnique({
    where: { code },
    include: { participants: { include: { player: { select: { id: true, displayName: true } } } } },
  });
}
async function requireMatchAccess(player, mode) {
  if (mode === "puzzle") return true;
  const access = await resourceAccessForPlayer(player, `card-mode:${mode}`, { requirePurchase: true });
  return access.permitted;
}

app.post("/v1/multiplayer/matches", requirePlayer, async (req, res, next) => {
  const parsed = multiplayerCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Choose a valid A-54 mode and player limit." });
  try {
    if (!await requireMatchAccess(req.player, parsed.data.mode)) return res.status(402).json({ error: "Unlock this card mode before hosting a live match." });
    const now = new Date();
    const startsAt = new Date(now.getTime() + 12_000);
    const expiresAt = new Date(startsAt.getTime() + 10 * 30_000);
    let created = null;
    for (let attempt = 0; attempt < 3 && !created; attempt += 1) {
      try {
        const code = matchCode();
        created = await prisma.multiplayerMatch.create({ data: { code, resource: `card-mode:${parsed.data.mode}`, mode: parsed.data.mode, hostId: req.player.id, maxPlayers: parsed.data.maxPlayers, startsAt, expiresAt, participants: { create: { playerId: req.player.id } } } });
      } catch (error) { if (error?.code !== "P2002") throw error; }
    }
    if (!created) return res.status(503).json({ error: "We couldn't reserve a room code. Please try again." });
    const match = await findMatch(created.code);
    res.status(201).json({ data: matchPayload(match, req.player.id) });
  } catch (error) { next(error); }
});

app.post("/v1/multiplayer/matches/join", requirePlayer, async (req, res, next) => {
  const parsed = multiplayerJoinSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the six-character room code." });
  try {
    const match = await findMatch(parsed.data.code);
    if (!match || matchPhase(match).state === "COMPLETE") return res.status(404).json({ error: "That live room is no longer available." });
    if (!await requireMatchAccess(req.player, match.mode)) return res.status(402).json({ error: "Unlock this card mode before joining the live match." });
    const alreadyJoined = match.participants.some((participant) => participant.playerId === req.player.id);
    if (!alreadyJoined && match.participants.length >= match.maxPlayers) return res.status(409).json({ error: "This live room is full." });
    if (!alreadyJoined) await prisma.multiplayerParticipant.create({ data: { matchId: match.id, playerId: req.player.id } });
    res.json({ data: matchPayload(await findMatch(match.code), req.player.id) });
  } catch (error) { if (error?.code === "P2002") return res.json({ data: matchPayload(await findMatch(parsed.data.code), req.player.id) }); next(error); }
});

app.get("/v1/multiplayer/matches/:code", requirePlayer, async (req, res, next) => {
  try {
    const match = await findMatch(String(req.params.code || "").toUpperCase());
    if (!match || !match.participants.some((participant) => participant.playerId === req.player.id)) return res.status(404).json({ error: "Live room not found." });
    res.json({ data: matchPayload(match, req.player.id) });
  } catch (error) { next(error); }
});

app.post("/v1/multiplayer/matches/:code/answer", requirePlayer, async (req, res, next) => {
  const parsed = multiplayerAnswerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Submit a valid answer." });
  try {
    const match = await findMatch(String(req.params.code || "").toUpperCase());
    if (!match || !match.participants.some((participant) => participant.playerId === req.player.id)) return res.status(404).json({ error: "Live room not found." });
    const phase = matchPhase(match);
    if (phase.state !== "LIVE") return res.status(409).json({ error: phase.state === "WAITING" ? "The match has not started yet." : "This match is complete." });
    const correct = normalizedAnswer(parsed.data.answer) === normalizedAnswer(multiplayerQuestion(match, phase.round).answer);
    await prisma.$transaction(async (tx) => {
      await tx.multiplayerAnswer.create({ data: { matchId: match.id, playerId: req.player.id, round: phase.round, isCorrect: correct } });
      if (correct) await tx.multiplayerParticipant.update({ where: { matchId_playerId: { matchId: match.id, playerId: req.player.id } }, data: { score: { increment: 1 }, correct: { increment: 1 } } });
    });
    res.json({ data: { correct, match: matchPayload(await findMatch(match.code), req.player.id) } });
  } catch (error) { if (error?.code === "P2002") return res.status(409).json({ error: "You already answered this round." }); next(error); }
});

app.get("/v1/me/progress", requirePlayer, async (req, res, next) => {
  try {
    const progress = await prisma.puzzleProgress.findMany({
      where: { playerId: req.player.id },
      orderBy: { updatedAt: "desc" },
      select: { id: true, puzzleId: true, state: true, completedAt: true, elapsedSeconds: true, updatedAt: true },
    });
    res.json({ data: progress });
  } catch (error) { next(error); }
});

app.get("/v1/me/entitlements", requirePlayer, async (req, res, next) => {
  try {
    const now = new Date();
    const entitlements = await prisma.accessEntitlement.findMany({
      where: { playerId: req.player.id, status: "ACTIVE", startsAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { resource: true, startsAt: true, expiresAt: true, orderId: true, order: { select: { metadata: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.json({ data: entitlements.map(({ order, ...entitlement }) => ({ ...entitlement, offerKey: String(order?.metadata?.offerKey || "") || null })) });
  } catch (error) { next(error); }
});

app.get("/v1/me/puzzles/:puzzleId/access", requirePlayer, async (req, res, next) => {
  try {
    const access = await puzzleAccessForPlayer(req.player, req.params.puzzleId);
    if (!access.found) return res.status(404).json({ error: "Puzzle not found." });
    return res.json({ data: access });
  } catch (error) { next(error); }
});

app.get("/v1/me/access/:resource", requirePlayer, async (req, res, next) => {
  const resource = String(req.params.resource || "").trim();
  if (!/^(puzzle|card-mode|account):[a-z0-9._-]{1,160}$/i.test(resource)) return res.status(400).json({ error: "Invalid access resource." });
  try {
    return res.json({ data: await resourceAccessForPlayer(req.player, resource.toLowerCase()) });
  } catch (error) { next(error); }
});

const accessBatchSchema = z.object({ resources: z.array(z.string().regex(/^(puzzle|card-mode|account):[a-z0-9._-]{1,160}$/i)).min(1).max(16) });
app.post("/v1/me/access/batch", requirePlayer, async (req, res, next) => {
  const parsed = accessBatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide between one and sixteen valid access resources." });
  try {
    const resources = [...new Set(parsed.data.resources.map((resource) => resource.toLowerCase()))];
    const access = await Promise.all(resources.map(async (resource) => [resource, await resourceAccessForPlayer(req.player, resource)]));
    return res.json({ data: Object.fromEntries(access) });
  } catch (error) { next(error); }
});

app.put("/v1/me/progress/:puzzleId", requirePlayer, async (req, res, next) => {
  try {
    const parsed = progressSchema.safeParse({ ...req.body, puzzleId: req.params.puzzleId });
    if (!parsed.success) return res.status(400).json({ error: "Invalid progress payload.", details: parsed.error.flatten() });
    const { puzzleId, state, elapsedSeconds = 0, completed = false } = parsed.data;
    const access = await puzzleAccessForPlayer(req.player, puzzleId);
    if (!access.found) return res.status(404).json({ error: "Puzzle not found." });
    if (!access.permitted) return res.status(402).json({ error: "Purchase this game before saving or completing its progress.", offer: access.offer });
    // Completion is monotonic: later autosaves must not turn a completed
    // puzzle back into an incomplete one merely because the UI remounted.
    const progress = await prisma.puzzleProgress.upsert({
      where: { playerId_puzzleId: { playerId: req.player.id, puzzleId } },
      update: { state, elapsedSeconds, ...(completed ? { completedAt: new Date() } : {}) },
      create: { playerId: req.player.id, puzzleId, state, elapsedSeconds, completedAt: completed ? new Date() : null },
      select: { id: true, puzzleId: true, state: true, completedAt: true, elapsedSeconds: true, updatedAt: true },
    });
    res.json({ data: progress });
  } catch (error) { next(error); }
});

app.use((error, _req, res, _next) => {
  if (error?.message === "Origin is not allowed by CORS.") return res.status(403).json({ error: "Origin is not allowed." });
  console.error("Igiti Play API error", error);
  res.status(500).json({ error: "An unexpected server error occurred." });
});

const server = app.listen(port, () => console.info(`Igiti Play API listening on ${port}`));
async function shutdown() {
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
