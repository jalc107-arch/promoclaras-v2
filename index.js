import "dotenv/config";
import express from "express";
import { registerDailyDrawFailClosedGuards, isDailyCampaign, canViewCampaignDetails } from "./services/sinuanoAccess.mjs";
import { finalizeDailyPaidOrderIfEnabled } from "./services/dailyDrawPaymentFinalizer.mjs";
import { handleSignedDailyWompiEvent } from "./services/dailyWompiWebhookLedger.mjs";
import { registerDailyDrawAdminRoutes } from "./services/dailyDrawAdmin.mjs";
import { registerDailyDrawCalendarRoutes } from "./services/dailyDrawCalendar.mjs";
import { registerDailyDrawPreparationRoutes } from "./services/dailyDrawPreparation.mjs";
import { registerDailyMonthlyPreviewRoutes } from "./services/dailyMonthlyPreview.mjs";
import { registerDailyMonthlyDraftRoutes } from "./services/dailyMonthlyDraft.mjs";
import { registerDailyDayPrizeAdminRoutes } from "./services/dailyDayPrizeAdmin.mjs";
import session from "express-session";
import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcrypt";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";
import connectPgSimple from "connect-pg-simple";
import {
  createCampaignAvailabilityService
} from "./services/campaignAvailabilityService.js";
import { createPromotionalContentService } from "./services/promotionalContentService.js";
import { registerOrganizerPromotionalContentRoutes } from "./routes/organizerPromotionalContent.js";
import {
  PHONE_OTP_MAX_ATTEMPTS,
  PHONE_OTP_TTL_MINUTES,
  buildAuthenticationTemplatePayload,
  generatePhoneOtp,
  hashPhoneOtp,
  normalizeColombianMobilePhone,
  verifyPhoneOtpHash
} from "./services/phoneVerificationService.js";
import {
  buildInstallmentReversalState,
  matchesApprovedWompiTransaction
} from "./services/wompiPaymentStateService.js";
import { shouldReconcileVerifiedApprovedPayment, shouldResendVerifiedOrderWhatsApp } from "./services/wompiApprovedReconciliation.js";
import { buildTicketAvailability } from "./services/ticketAvailabilityService.js";
import { readWompiTransactionResponse } from "./services/wompiResponseReader.js";

const app = express();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.set("trust proxy", 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        "script-src": ["'self'", "'unsafe-inline'"],
        "script-src-attr": ["'unsafe-inline'"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "img-src": ["'self'", "data:", "https:"],
        "connect-src": ["'self'", "https://graph.facebook.com", "https://api.wompi.co", "https://sandbox.wompi.co"],
        "form-action": ["'self'", "https://checkout.wompi.co"],
        "frame-ancestors": ["'none'"],
        "object-src": ["'none'"],
        "base-uri": ["'self'"]
      }
    },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" }
  })
);

app.use(express.json({
  limit: "15mb",
  verify: (req, res, buffer) => {
    req.rawBody = Buffer.from(buffer);
  }
}));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

const publicAssetLimiter = rateLimit({
  windowMs: 1000 * 60 * 5,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Demasiadas solicitudes del recurso. Intenta nuevamente más tarde."
});

app.get("/campaclick-share.jpg", publicAssetLimiter, (req, res) => {
  res.sendFile(path.join(__dirname, "campaclick-share.jpg"));
});

app.use("/img", express.static("public/img"));

app.get("/google927c009d9a2214fc.html", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send("google-site-verification: google927c009d9a2214fc.html");
});

const PgSession = connectPgSimple(session);
const { Pool } = pg;
const SESSION_DATABASE_URL = String(
  process.env.SESSION_DATABASE_URL || process.env.DATABASE_URL || ""
).trim();

if (!SESSION_DATABASE_URL) {
  throw new Error(
    "Configuración incompleta: falta DATABASE_URL o SESSION_DATABASE_URL."
  );
}

const sessionPool = new Pool({
  connectionString: SESSION_DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

const SESSION_SECRET = String(process.env.SESSION_SECRET || "").trim();
const SESSION_TTL_SECONDS = 4 * 60 * 60;
const SESSION_COOKIE_MAX_AGE_MS = SESSION_TTL_SECONDS * 1000;
const SESSION_COOKIE_NAME = process.env.NODE_ENV === "production"
  ? "__Host-campaclick.sid"
  : "campaclick.sid";

if (SESSION_SECRET.length < 32) {
  throw new Error(
    "SESSION_SECRET debe contener al menos 32 caracteres aleatorios. La aplicación no puede iniciar con un secreto débil."
  );
}

app.use(
  session({
    name: SESSION_COOKIE_NAME,

    store: new PgSession({
      pool: sessionPool,
      tableName: "user_sessions",
      createTableIfMissing: true,
      ttl: SESSION_TTL_SECONDS,
      pruneSessionInterval: 15 * 60
    }),

    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    proxy: true,

    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: SESSION_COOKIE_MAX_AGE_MS
    }
  })
);

function closeSession(req, res, redirectTo) {
  const clearSessionCookieAndRedirect = () => {
    res.clearCookie(SESSION_COOKIE_NAME, {
      path: "/",
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax"
    });

    res.setHeader("Cache-Control", "no-store, max-age=0");
    return res.redirect(303, redirectTo);
  };

  if (!req.session) {
    return clearSessionCookieAndRedirect();
  }

  return req.session.destroy(error => {
    if (error) {
      console.error("No se pudo eliminar completamente la sesión:", error);
    }

    return clearSessionCookieAndRedirect();
  });
}

const ADMIN_PUBLIC_PATHS = new Set(["/login", "/login/"]);

app.use("/admin", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");

  if (ADMIN_PUBLIC_PATHS.has(req.path)) {
    return next();
  }

  if (req.session?.isAdmin === true) {
    return next();
  }

  if (["GET", "HEAD"].includes(req.method)) {
    return res.redirect("/admin/login");
  }

  return res.status(401).send(
    "Sesión administrativa requerida. Inicia sesión nuevamente."
  );
});

const ORGANIZER_PUBLIC_PATHS = new Set([
  "/login",
  "/login/",
  "/register",
  "/register/",
  "/phone-verification/send",
  "/phone-verification/verify"
]);

app.use("/organizers", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");

  if (ORGANIZER_PUBLIC_PATHS.has(req.path)) {
    return next();
  }

  if (req.session?.organizerId) {
    return next();
  }

  if (["GET", "HEAD"].includes(req.method)) {
    return res.redirect("/organizers/login");
  }

  return res.status(401).send(
    "Sesión de organizador requerida. Inicia sesión nuevamente."
  );
});

app.use("/organizers/:organizerId", (req, res, next) => {
  const organizerRouteSegment = String(req.params.organizerId || "");

  if (["login", "register", "logout", "phone-verification"].includes(organizerRouteSegment)) {
    return next();
  }

  if (String(req.session?.organizerId) !== String(req.params.organizerId)) {
    return res.status(403).send(
      "Acceso denegado: esta cuenta no puede consultar ni modificar los datos de otro organizador."
    );
  }

  return next();
});

const CSRF_EXEMPT_PATHS = new Set([
  "/webhooks/wompi",
  "/webhooks/whatsapp",
  "/internal/cuotas/procesar"
]);

function getOrCreateCsrfToken(req) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  }

  return req.session.csrfToken;
}

function isSameOriginRequest(req) {
  const origin = String(req.get("origin") || "").trim();

  if (!origin) {
    return true;
  }

  try {
    const requestOrigin = `${req.protocol}://${req.get("host")}`;
    return new URL(origin).origin === new URL(requestOrigin).origin;
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  const originalSend = res.send.bind(res);

  res.send = body => {
    if (typeof body === "string" && /<form\b/i.test(body)) {
      const csrfToken = getOrCreateCsrfToken(req);

      body = body.replace(
        /<form\b(?=[^>]*\bmethod\s*=\s*["']?post\b)([^>]*)>/gi,
        formTag => `${formTag}<input type="hidden" name="_csrf" value="${csrfToken}">`
      );
    }

    return originalSend(body);
  };

  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return next();
  }

  if (CSRF_EXEMPT_PATHS.has(req.path)) {
    return next();
  }

  const sessionToken = String(req.session.csrfToken || "");
  const requestToken = String(req.body?._csrf || req.get("x-csrf-token") || "");

  if (
    !sessionToken ||
    !requestToken ||
    !isSameOriginRequest(req) ||
    !safeCompare(sessionToken, requestToken)
  ) {
    return res.status(403).send("Solicitud de seguridad inválida. Recarga la página e inténtalo nuevamente.");
  }

  return next();
});

function bodyContainsHtmlMarkup(value, key = "") {
  if (value === null || value === undefined) {
    return false;
  }

  if (Array.isArray(value)) {
    return value.some(item => bodyContainsHtmlMarkup(item, key));
  }

  if (typeof value === "object") {
    return Object.entries(value).some(([childKey, childValue]) =>
      bodyContainsHtmlMarkup(childValue, childKey)
    );
  }

  if (typeof value !== "string") {
    return false;
  }

  if (
    key === "password" ||
    key === "_csrf" ||
    key.endsWith("_image") ||
    value.startsWith("data:image/")
  ) {
    return false;
  }

  return /[<>]/.test(value);
}

app.use((req, res, next) => {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    !CSRF_EXEMPT_PATHS.has(req.path) &&
    bodyContainsHtmlMarkup(req.body)
  ) {
    return res.status(400).send("Los campos de texto no admiten etiquetas HTML.");
  }

  return next();
});

app.use((req, res, next) => {
  if (
    req.path.startsWith("/admin") ||
    req.path.startsWith("/organizers") ||
    req.path.startsWith("/orden/") ||
    req.path.startsWith("/cuotas/") ||
    req.path === "/consultar"
  ) {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
  }

  return next();
});

const organizerLoginLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message:
    "Demasiados intentos fallidos de ingreso. Espera 15 minutos e intenta nuevamente."
});

const organizerRegistrationLimiter = rateLimit({
  windowMs: 1000 * 60 * 60,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Demasiados registros desde esta conexión. Intenta nuevamente más tarde."
});

const phoneOtpSendLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    ok: false,
    message: "Demasiados códigos solicitados. Espera 15 minutos e intenta nuevamente."
  }
});

const phoneOtpVerifyLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    ok: false,
    message: "Demasiados intentos de verificación. Espera 15 minutos e intenta nuevamente."
  }
});

const adminLoginLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message:
    "Demasiados intentos fallidos de acceso administrativo. Espera 15 minutos e intenta nuevamente."
});

const publicLookupLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Demasiadas consultas. Espera 15 minutos e intenta nuevamente."
});

const purchaseLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Demasiados intentos de compra. Espera 15 minutos e intenta nuevamente."
});

const organizerCreditSaleLimiter = rateLimit({
  windowMs: 1000 * 60 * 15,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Demasiadas ventas a crédito creadas en poco tiempo. Espera unos minutos e intenta nuevamente."
});

const webhookLimiter = rateLimit({
  windowMs: 1000 * 60,
  limit: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Límite temporal de solicitudes excedido."
});

const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const WOMPI_PUBLIC_KEY = process.env.WOMPI_PUBLIC_KEY;
const WOMPI_INTEGRITY_SECRET = process.env.WOMPI_INTEGRITY_SECRET;
const WOMPI_EVENTS_SECRET = String(process.env.WOMPI_EVENTS_SECRET || "").trim();
const WOMPI_PRIVATE_KEY = process.env.WOMPI_PRIVATE_KEY;
const ADMIN_PASSWORD_HASH = String(process.env.ADMIN_PASSWORD_HASH || "").trim();

const APP_BASE_URL = String(
  process.env.APP_BASE_URL || "https://www.promoclaras.com"
).replace(/\/$/, "");

const LEGAL_RESPONSIBLE_NAME = String(
  process.env.LEGAL_RESPONSIBLE_NAME || "JESUS ADRIANO LADINO CASTRO"
).trim();
const LEGAL_CONTACT_EMAIL = String(
  process.env.LEGAL_CONTACT_EMAIL || "promoclaras@gmail.com"
).trim();
const LEGAL_CONTACT_PHONE = String(
  process.env.LEGAL_CONTACT_PHONE || "3164739413"
).trim();
const LEGAL_CONTACT_ADDRESS = String(
  process.env.LEGAL_CONTACT_ADDRESS || "Calle 27 Sur # 42-12"
).trim();
const LEGAL_CONTACT_CITY = String(
  process.env.LEGAL_CONTACT_CITY || "Villavicencio, Meta, Colombia"
).trim();
const LEGAL_DOCUMENTS_EFFECTIVE_DATE = "2026-10-06";
const TERMS_VERSION = `terminos-${LEGAL_DOCUMENTS_EFFECTIVE_DATE}`;
const PRIVACY_VERSION = `privacidad-${LEGAL_DOCUMENTS_EFFECTIVE_DATE}`;
const CAMPAIGN_POLICY_VERSION = `campanas-${LEGAL_DOCUMENTS_EFFECTIVE_DATE}`;

const WHATSAPP_CLOUD_TOKEN = String(process.env.WHATSAPP_CLOUD_TOKEN || "").trim();
const WHATSAPP_PHONE_NUMBER_ID = String(process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
const WHATSAPP_BUSINESS_ACCOUNT_ID = String(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "").trim();
const WHATSAPP_APP_SECRET = String(process.env.WHATSAPP_APP_SECRET || "").trim();
const WHATSAPP_VERIFY_TOKEN = String(process.env.WHATSAPP_VERIFY_TOKEN || "").trim();
const WHATSAPP_INSTALLMENT_TEMPLATE_NAME = String(
  process.env.WHATSAPP_INSTALLMENT_TEMPLATE_NAME || "recordatorio_cuota"
).trim();
const WHATSAPP_AUTH_TEMPLATE_NAME = String(
  process.env.WHATSAPP_AUTH_TEMPLATE_NAME || "codigo_verificacion"
).trim();
const WHATSAPP_AUTH_TEMPLATE_LANGUAGE = String(
  process.env.WHATSAPP_AUTH_TEMPLATE_LANGUAGE || "es_CO"
).trim();
const OTP_HASH_SECRET = String(
  process.env.OTP_HASH_SECRET || SESSION_SECRET
).trim();
const PHONE_OTP_PURPOSE = "organizer_registration";
const PHONE_OTP_RESEND_SECONDS = 60;
const PHONE_OTP_SESSION_TTL_MS = PHONE_OTP_TTL_MINUTES * 60 * 1000;
const INSTALLMENT_REMINDER_DAYS = Math.max(
  1,
  Math.min(10, Number(process.env.INSTALLMENT_REMINDER_DAYS || 3))
);
const INSTALLMENT_CRON_SECRET = String(
  process.env.INSTALLMENT_CRON_SECRET || ""
).trim();

const REQUIRED_CONFIGURATION = {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  WOMPI_PUBLIC_KEY,
  WOMPI_INTEGRITY_SECRET,
  WOMPI_EVENTS_SECRET,
  WOMPI_PRIVATE_KEY,
  ADMIN_PASSWORD_HASH,
  APP_BASE_URL,
  WHATSAPP_CLOUD_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID,
  WHATSAPP_BUSINESS_ACCOUNT_ID,
  WHATSAPP_APP_SECRET,
  WHATSAPP_VERIFY_TOKEN,
  INSTALLMENT_CRON_SECRET
};

const missingConfiguration = Object.entries(REQUIRED_CONFIGURATION)
  .filter(([, value]) => !String(value || "").trim())
  .map(([name]) => name);

if (missingConfiguration.length > 0) {
  throw new Error(
    `Configuración incompleta: faltan ${missingConfiguration.join(", ")}.`
  );
}

if (OTP_HASH_SECRET.length < 32) {
  throw new Error(
    "OTP_HASH_SECRET debe contener al menos 32 caracteres aleatorios o debe omitirse para utilizar SESSION_SECRET."
  );
}

try {
  const appBaseUrl = new URL(APP_BASE_URL);

  if (process.env.NODE_ENV === "production" && appBaseUrl.protocol !== "https:") {
    throw new Error("APP_BASE_URL debe utilizar HTTPS en producción.");
  }
} catch (error) {
  if (error?.message === "APP_BASE_URL debe utilizar HTTPS en producción.") {
    throw error;
  }

  throw new Error("Configuración inválida: APP_BASE_URL no es una URL válida.");
}

const missingLegalContactConfiguration = [
  ["LEGAL_CONTACT_EMAIL", LEGAL_CONTACT_EMAIL],
  ["LEGAL_CONTACT_PHONE", LEGAL_CONTACT_PHONE],
  ["LEGAL_CONTACT_ADDRESS", LEGAL_CONTACT_ADDRESS],
  ["LEGAL_CONTACT_CITY", LEGAL_CONTACT_CITY]
]
  .filter(([, value]) => !String(value || "").trim())
  .map(([name]) => name);

if (missingLegalContactConfiguration.length > 0) {
  console.warn(
    `Aviso legal: configura ${missingLegalContactConfiguration.join(", ")} para completar los datos públicos del responsable.`
  );
}

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
);

// Guardias cargadas ANTES de todas las rutas: nadie puede vender por URL directa.
registerDailyDrawFailClosedGuards(app, { supabase });
// Panel excepcional solo para sesión administrativa y protegido por CSRF global.
registerDailyDrawAdminRoutes(app, { supabase, escapeHtml });
registerDailyDrawCalendarRoutes(app, { supabase, escapeHtml });
registerDailyDrawPreparationRoutes(app, { supabase, escapeHtml });
registerDailyMonthlyPreviewRoutes(app, { supabase, escapeHtml });
registerDailyMonthlyDraftRoutes(app, { supabase });
registerDailyDayPrizeAdminRoutes(app, { supabase, escapeHtml });

const campaignAvailabilityService = createCampaignAvailabilityService({
  supabase
});

const promotionalContentService = createPromotionalContentService({
  availabilityService: campaignAvailabilityService,
  appBaseUrl: APP_BASE_URL,
  getProviderLabel: getDrawProviderLabel,
  getModeLabel: getDrawModeLabel,
  getInstallmentConfiguration: getCampaignInstallmentConfiguration
});

if (!ADMIN_PASSWORD_HASH) {
  throw new Error(
    "Seguridad: falta ADMIN_PASSWORD_HASH. El servidor no puede iniciar sin la credencial administrativa protegida."
  );
}

const ORGANIZER_SUPPORT_BUCKET = "organizer-supports";
const MAX_ORGANIZER_SUPPORT_BYTES = 5 * 1024 * 1024;
const ORGANIZER_SUPPORT_SIGNED_URL_SECONDS = 5 * 60;

function hasExpectedImageSignature(buffer, mimeType) {
  if (mimeType === "image/jpeg") {
    return (
      buffer.length >= 4 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[buffer.length - 2] === 0xff &&
      buffer[buffer.length - 1] === 0xd9
    );
  }

  if (mimeType === "image/png") {
    const pngSignature = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
    ]);

    return (
      buffer.length >= pngSignature.length &&
      buffer.subarray(0, pngSignature.length).equals(pngSignature)
    );
  }

  return false;
}

function getOrganizerSupportObjectPath(storedValue) {
  const value = String(storedValue || "").trim();

  if (!value) {
    return null;
  }

  const storageMarkers = [
    `/storage/v1/object/public/${ORGANIZER_SUPPORT_BUCKET}/`,
    `/storage/v1/object/sign/${ORGANIZER_SUPPORT_BUCKET}/`,
    `/storage/v1/object/authenticated/${ORGANIZER_SUPPORT_BUCKET}/`
  ];

  for (const marker of storageMarkers) {
    const markerIndex = value.indexOf(marker);

    if (markerIndex !== -1) {
      const encodedPath = value
        .slice(markerIndex + marker.length)
        .split("?")[0];

      try {
        return decodeURIComponent(encodedPath);
      } catch {
        return encodedPath;
      }
    }
  }

  if (/^https?:\/\//i.test(value)) {
    return null;
  }

  return value.replace(/^\/+/, "").split("?")[0] || null;
}

async function createOrganizerSupportSignedUrl(storedValue) {
  const objectPath = getOrganizerSupportObjectPath(storedValue);

  if (!objectPath) {
    return null;
  }

  const { data, error } = await supabase.storage
    .from(ORGANIZER_SUPPORT_BUCKET)
    .createSignedUrl(objectPath, ORGANIZER_SUPPORT_SIGNED_URL_SECONDS);

  if (error) {
    console.error("No fue posible firmar un soporte del organizador:", error);
    return null;
  }

  return data?.signedUrl || null;
}


async function uploadOrganizerSupport(base64Image, organizerId, type) {
  if (!base64Image) {
    return null;
  }

  const match = String(base64Image).match(
    /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/]+={0,2})$/
  );

  if (!match) {
    throw new Error("La foto debe estar en formato JPEG o PNG.");
  }

  const mimeType = match[1];
  const base64Data = match[2];

  if (base64Data.length % 4 !== 0) {
    throw new Error("El contenido de la fotografía no es válido.");
  }

  const buffer = Buffer.from(base64Data, "base64");

  if (!buffer.length) {
    throw new Error("La fotografía está vacía.");
  }

  if (buffer.length > MAX_ORGANIZER_SUPPORT_BYTES) {
    throw new Error("Cada fotografía debe pesar máximo 5 MB.");
  }

  if (!hasExpectedImageSignature(buffer, mimeType)) {
    throw new Error("El archivo recibido no corresponde a una imagen válida.");
  }

  const extension = mimeType === "image/png" ? "png" : "jpg";
  const safeOrganizerId = String(organizerId || "")
    .replace(/[^a-zA-Z0-9_-]/g, "");
  const safeType = String(type || "support")
    .replace(/[^a-zA-Z0-9_-]/g, "-");

  if (!safeOrganizerId) {
    throw new Error("Identificador de organizador inválido.");
  }

  const filePath = `${safeOrganizerId}/${safeType}-${crypto.randomUUID()}.${extension}`;

  const { error: uploadError } = await supabase.storage
    .from(ORGANIZER_SUPPORT_BUCKET)
    .upload(filePath, buffer, {
      contentType: mimeType,
      cacheControl: "3600",
      upsert: false
    });

  if (uploadError) {
    throw uploadError;
  }

  return filePath;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function isValidEmailAddress(value) {
  const email = String(value || "");

  if (!email || email.length > 254) {
    return false;
  }

  const atIndex = email.indexOf("@");

  if (
    atIndex <= 0 ||
    atIndex !== email.lastIndexOf("@") ||
    atIndex > 64 ||
    [...email].some(character => " \t\r\n".includes(character))
  ) {
    return false;
  }

  const localPart = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  const domainLabels = domain.split(".");

  if (
    !localPart ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(localPart) ||
    domain.length < 3 ||
    domain.length > 253 ||
    domainLabels.length < 2
  ) {
    return false;
  }

  return domainLabels.every(label =>
    label.length > 0 &&
    label.length <= 63 &&
    !label.startsWith("-") &&
    !label.endsWith("-") &&
    /^[A-Za-z0-9-]+$/.test(label)
  );
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "#";
  } catch {
    return "#";
  }
}

function sendServerError(res, error, context = "Error interno") {
  const incidentId = crypto.randomBytes(6).toString("hex");

  console.error(`[${incidentId}] ${context}:`, error);

  return res
    .status(500)
    .type("text/plain")
    .send(`Ocurrió un error interno. Código de seguimiento: ${incidentId}`);
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/g, "n")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

function normalizeReferralCode(value) {
  return String(value || "")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Ñ/g, "N")
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 20);
}

function generateReferralCode(fullName, phone) {
  const namePart = normalizeReferralCode(fullName)
    .slice(0, 8);

  const phonePart = String(phone || "")
    .replace(/\D/g, "")
    .slice(-4);

  const randomPart = String(Math.floor(100 + Math.random() * 900));

  return normalizeReferralCode(`${namePart}${phonePart}${randomPart}`);
}

function generateWompiIntegritySignature(reference, amountInCents, currency, integritySecret) {
  const raw = `${reference}${amountInCents}${currency}${integritySecret}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function safeCompare(a, b) {
  const valueA = String(a || "");
  const valueB = String(b || "");

  if (valueA.length !== valueB.length) {
    return false;
  }

  return crypto.timingSafeEqual(Buffer.from(valueA), Buffer.from(valueB));
}

function getRequestIp(req) {
  const forwardedFor = String(req.get("x-forwarded-for") || "")
    .split(",")[0]
    .trim();

  return forwardedFor || String(req.socket?.remoteAddress || "").trim() || null;
}

async function recordLegalConsent({
  req,
  actorType,
  actorId,
  orderId = null,
  source,
  purposes = []
}) {
  const { error } = await supabase
    .from("legal_consents")
    .insert({
      actor_type: String(actorType || "unknown"),
      actor_id: actorId ? String(actorId) : null,
      order_id: orderId ? String(orderId) : null,
      source: String(source || "web"),
      terms_version: TERMS_VERSION,
      privacy_version: PRIVACY_VERSION,
      campaign_policy_version: CAMPAIGN_POLICY_VERSION,
      purposes: Array.isArray(purposes) ? purposes : [],
      request_ip: getRequestIp(req),
      user_agent: String(req.get("user-agent") || "").slice(0, 1000) || null,
      accepted_at: new Date().toISOString()
    });

  if (error) {
    console.error(
      "No fue posible registrar la evidencia legal de aceptación. Ejecuta la migración de legal_consents:",
      error
    );
  }
}

function renderLegalResponsibleDetails() {
  const rows = [
    ["Responsable", LEGAL_RESPONSIBLE_NAME],
    ["Domicilio", LEGAL_CONTACT_ADDRESS],
    ["Ciudad o municipio", LEGAL_CONTACT_CITY],
    ["Correo para privacidad y reclamaciones", LEGAL_CONTACT_EMAIL],
    ["Teléfono de contacto", LEGAL_CONTACT_PHONE],
    ["Sitio web", APP_BASE_URL]
  ].filter(([, value]) => String(value || "").trim());

  return rows
    .map(([label, value]) => `
      <div style="margin:7px 0;"><b>${escapeHtml(label)}:</b> ${escapeHtml(value)}</div>
    `)
    .join("");
}

function createOrderAccessToken(orderId) {
  return crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(`order:${String(orderId || "")}`)
    .digest("hex");
}

function buildPublicOrderPath(orderId) {
  const safeOrderId = encodeURIComponent(String(orderId || ""));
  const accessToken = createOrderAccessToken(orderId);

  return `/orden/${safeOrderId}?access=${accessToken}`;
}

function hasValidOrderAccess(req, orderId) {
  if (req.session?.isAdmin || req.session?.organizerId) {
    return true;
  }

  const receivedToken = String(req.query.access || "");

  return receivedToken && safeCompare(receivedToken, createOrderAccessToken(orderId));
}

function maskPhone(phone) {
  const cleanPhone = String(phone || "").replace(/\D/g, "");

  if (!cleanPhone) {
    return "-";
  }

  const lastThree = cleanPhone.slice(-3);

  return `*******${lastThree}`;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

const DRAW_PROVIDERS = [
  { value: "baloto", label: "Baloto" },
  
  { value: "loteria_bogota", label: "Lotería de Bogotá" },
  { value: "loteria_medellin", label: "Lotería de Medellín" },
  { value: "loteria_valle", label: "Lotería del Valle" },
  { value: "loteria_cundinamarca", label: "Lotería de Cundinamarca" },
  { value: "loteria_santander", label: "Lotería de Santander" },
  { value: "loteria_boyaca", label: "Lotería de Boyacá" },
  { value: "loteria_cauca", label: "Lotería del Cauca" },
  { value: "loteria_cruz_roja", label: "Lotería de la Cruz Roja" },
  { value: "loteria_huila", label: "Lotería del Huila" },
  { value: "loteria_meta", label: "Lotería del Meta" },
  { value: "loteria_manizales", label: "Lotería de Manizales" },
  { value: "loteria_risaralda", label: "Lotería de Risaralda" },
  { value: "loteria_quindio", label: "Lotería del Quindío" },
  { value: "loteria_tolimense", label: "Lotería del Tolima" }
];

const BALOTO_DRAW_MODES = [
  { value: "baloto_2", label: "Baloto - 2 primeras balotas en orden ascendente" },
  { value: "baloto_3", label: "Baloto - 3 primeras balotas en orden ascendente" },
  { value: "baloto_4", label: "Baloto - 4 primeras balotas en orden ascendente" },
  { value: "baloto_5", label: "Baloto - 5 balotas completas en orden ascendente" }
];

const LOTERIA_DRAW_MODES = [
  { value: "loteria_2_primeras", label: "2 primeras cifras" },
  { value: "loteria_2_ultimas", label: "2 últimas cifras" },
  { value: "loteria_3_primeras", label: "3 primeras cifras" },
  { value: "loteria_3_ultimas", label: "3 últimas cifras" },
  { value: "loteria_4_pleno", label: "4 números pleno" }
];

function getDrawProviderLabel(value) {
  const found = DRAW_PROVIDERS.find(item => item.value === value);
  return found ? found.label : value || "-";
}

function getDrawModeLabel(value) {
  const allModes = [...BALOTO_DRAW_MODES, ...LOTERIA_DRAW_MODES];
  const found = allModes.find(item => item.value === value);
  return found ? found.label : value || "-";
}

function getResultPlaceholder(drawMode) {
  if (drawMode === "baloto_2") return "Ej: 0814303541. Escribe las 5 balotas oficiales; el sistema toma las 2 primeras en orden ascendente.";
  if (drawMode === "baloto_3") return "Ej: 0814303541. Escribe las 5 balotas oficiales; el sistema toma las 3 primeras en orden ascendente.";
  if (drawMode === "baloto_4") return "Ej: 0814303541. Escribe las 5 balotas oficiales; el sistema toma las 4 primeras en orden ascendente.";
  if (drawMode === "baloto_5") return "Ej: 0814303541. Escribe las 5 balotas oficiales en orden o desorden.";

  if (drawMode === "loteria_2_primeras") return "Ej: 5839, toma 58";
  if (drawMode === "loteria_2_ultimas") return "Ej: 5839, toma 39";
  if (drawMode === "loteria_3_primeras") return "Ej: 5839, toma 583";
  if (drawMode === "loteria_3_ultimas") return "Ej: 5839, toma 839";
  if (drawMode === "loteria_4_pleno") return "Ej: 5839";

  return "Escribe el resultado ganador";
}

function isBalotoProvider(drawProvider) {
  return drawProvider === "baloto";
}

function isLoteriaProvider(drawProvider) {
  return String(drawProvider || "").startsWith("loteria_");
}

function getMinimumQtyByPrice(pricePerTicket) {
  const price = Number(pricePerTicket || 0);

  if (price === 1000) return 10;
  if (price >= 2000 && price < 3000) return 5;
  if (price === 3000) return 2;
  if (price === 4000) return 2;
  if (price >= 5000) return 1;

  return 1;
}

function getMinimumQtyText(pricePerTicket) {
  const minimumQty = getMinimumQtyByPrice(pricePerTicket);

  if (minimumQty === 1) {
    return "Puedes comprar desde 1 Código promocional.";
  }

  return `Por el valor de este código, la compra mínima es de ${minimumQty} Códigos promocionales.`;
}

function getMaxTicketsByDrawMode(drawMode) {
  // BALOTO SIN SÚPER BALOTA
  // Regla: se toman las balotas principales en orden ascendente.
  // En modalidades 2, 3 y 4 se toman las primeras balotas del resultado ordenado.
  if (drawMode === "baloto_2") return 780;       // 01-02 hasta 39-40
  if (drawMode === "baloto_3") return 10660;     // 01-02-03 hasta 39-40-41
  if (drawMode === "baloto_4") return 111930;    // 01-02-03-04 hasta 39-40-41-42
  if (drawMode === "baloto_5") return 962598;    // 01-02-03-04-05 hasta 39-40-41-42-43

  if (drawMode === "loteria_2_primeras") return 100;
  if (drawMode === "loteria_2_ultimas") return 100;
  if (drawMode === "loteria_3_primeras") return 1000;
  if (drawMode === "loteria_3_ultimas") return 1000;
  if (drawMode === "loteria_4_pleno") return 10000;

  return 0;
}

function formatDateOnly(dateValue) {
  if (!dateValue) return "";

  const date = new Date(dateValue);

  if (Number.isNaN(date.getTime())) {
    return String(dateValue).slice(0, 10);
  }

  return date.toISOString().slice(0, 10);
}

function getTodayInBogota() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts
      .filter(part => part.type !== "literal")
      .map(part => [part.type, part.value])
  );

  return new Date(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day)
  );
}

function addMonthsClamped(dateValue, months) {
  const source = new Date(dateValue);
  const target = new Date(source);
  const originalDay = source.getDate();

  target.setDate(1);
  target.setMonth(target.getMonth() + months);

  const lastDay = new Date(
    target.getFullYear(),
    target.getMonth() + 1,
    0
  ).getDate();

  target.setDate(Math.min(originalDay, lastDay));
  target.setHours(0, 0, 0, 0);

  return target;
}

function getInstallmentCutoffDate(drawDate) {
  const parsedDrawDate = parseLocalDate(drawDate);

  if (!parsedDrawDate) return null;

  return addMonthsClamped(parsedDrawDate, -1);
}

function getMinimumFirstInstallmentPerTicket(pricePerTicket) {
  const price = Math.round(Number(pricePerTicket || 0));

  if (price < 20000) return 0;

  const remainder = price % 10000;

  if (price <= 100000) {
    return 10000 + remainder;
  }

  const minimumTwentyPercent = Math.ceil(price * 0.2);
  const unitsNeeded = Math.max(
    0,
    Math.ceil((minimumTwentyPercent - remainder) / 10000)
  );

  const firstInstallment = remainder + unitsNeeded * 10000;

  return Math.min(price, Math.max(firstInstallment, minimumTwentyPercent));
}

function getFinancialMaxInstallmentsPerTicket(pricePerTicket) {
  const price = Math.round(Number(pricePerTicket || 0));
  const firstInstallment = getMinimumFirstInstallmentPerTicket(price);

  if (!firstInstallment || firstInstallment >= price) return 1;

  return 1 + Math.floor((price - firstInstallment) / 10000);
}

function getAvailableInstallmentDates(drawDate, maximumCount = 120) {
  const cutoff = getInstallmentCutoffDate(drawDate);
  const today = getTodayInBogota();

  if (!cutoff || cutoff < today) return [];

  const availableDates = [today];

  for (let monthOffset = 1; availableDates.length < maximumCount; monthOffset++) {
    const nextMonthlyDate = addMonthsClamped(today, monthOffset);

    if (nextMonthlyDate > cutoff) {
      break;
    }

    availableDates.push(nextMonthlyDate);
  }

  return availableDates;
}

function getCampaignInstallmentConfiguration(campaign) {
  if (!campaign?.installments_enabled) {
    return {
      enabled: false,
      maximumInstallments: 1,
      availableDates: []
    };
  }

  const pricePerTicket = Math.round(Number(campaign.price_per_ticket || 0));
  const financialMaximum = getFinancialMaxInstallmentsPerTicket(pricePerTicket);
  const availableDates = getAvailableInstallmentDates(
    campaign.draw_date,
    financialMaximum
  );
  const maximumInstallments = Math.min(financialMaximum, availableDates.length);

  return {
    enabled: pricePerTicket >= 20000 && maximumInstallments >= 2,
    maximumInstallments: Math.max(1, maximumInstallments),
    availableDates,
    cutoffDate: getInstallmentCutoffDate(campaign.draw_date)
  };
}

function distributeInstallmentAmounts(pricePerTicket, installmentCount, qty = 1) {
  const price = Math.round(Number(pricePerTicket || 0));
  const count = Number(installmentCount || 1);
  const quantity = Number(qty || 1);

  if (!Number.isInteger(count) || count <= 0) {
    throw new Error("Cantidad de cuotas inválida.");
  }

  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new Error("Cantidad de códigos inválida.");
  }

  if (count === 1) return [price * quantity];

  const firstPerTicket = getMinimumFirstInstallmentPerTicket(price);
  const remainingPerTicket = price - firstPerTicket;
  const remainingUnits = remainingPerTicket / 10000;

  if (
    !firstPerTicket ||
    remainingPerTicket < (count - 1) * 10000 ||
    !Number.isInteger(remainingUnits)
  ) {
    throw new Error("El valor no permite la cantidad de cuotas seleccionada.");
  }

  const baseUnits = Math.floor(remainingUnits / (count - 1));
  const extraUnits = remainingUnits % (count - 1);
  const perTicketAmounts = [firstPerTicket];

  for (let index = 0; index < count - 1; index++) {
    const units = baseUnits + (index < extraUnits ? 1 : 0);
    perTicketAmounts.push(units * 10000);
  }

  return perTicketAmounts.map(amount => amount * quantity);
}

function buildInstallmentSchedule(campaign, installmentCount, qty) {
  const configuration = getCampaignInstallmentConfiguration(campaign);
  const count = Number(installmentCount || 1);

  if (!configuration.enabled || count < 2 || count > configuration.maximumInstallments) {
    throw new Error("El plan de cuotas seleccionado no está disponible para esta campaña.");
  }

  const amounts = distributeInstallmentAmounts(
    campaign.price_per_ticket,
    count,
    qty
  );
  const allDates = configuration.availableDates;
  const selectedDates = allDates.slice(0, count);

  return amounts.map((amount, index) => {
    const dueDate = selectedDates[index];
    const graceDeadline = new Date(dueDate);
    graceDeadline.setDate(graceDeadline.getDate() + 5);

    return {
      installmentNumber: index + 1,
      amount,
      dueDate: formatDateOnly(dueDate),
      graceDeadline: formatDateOnly(graceDeadline)
    };
  });
}

function buildOrganizerCreditSchedule(campaign, installmentCount, qty, firstDueDateValue) {
  const count = Number(installmentCount || 1);
  const quantity = Number(qty || 1);
  const firstDueDateText = String(firstDueDateValue || "").trim();
  const firstDueDate = parseLocalDate(firstDueDateText);
  const today = getTodayInBogota();
  const cutoffDate = getInstallmentCutoffDate(campaign?.draw_date);
  const financialMaximum = getFinancialMaxInstallmentsPerTicket(
    campaign?.price_per_ticket
  );

  if (!Number.isInteger(count) || count < 1 || count > financialMaximum) {
    throw new Error("La cantidad de pagos seleccionada no está disponible para el valor de esta campaña.");
  }

  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    throw new Error("La cantidad de códigos debe estar entre 1 y 20.");
  }

  const strictDateParts = firstDueDateText.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (
    !firstDueDate ||
    Number.isNaN(firstDueDate.getTime()) ||
    !strictDateParts ||
    firstDueDate.getFullYear() !== Number(strictDateParts[1]) ||
    firstDueDate.getMonth() !== Number(strictDateParts[2]) - 1 ||
    firstDueDate.getDate() !== Number(strictDateParts[3])
  ) {
    throw new Error("La fecha del primer pago no es válida.");
  }

  firstDueDate.setHours(0, 0, 0, 0);

  if (firstDueDate < today) {
    throw new Error("La fecha del primer pago no puede ser anterior a hoy.");
  }

  if (!cutoffDate || firstDueDate > cutoffDate) {
    throw new Error("El primer pago debe vencer como máximo un mes antes del sorteo.");
  }

  const amounts = distributeInstallmentAmounts(
    campaign.price_per_ticket,
    count,
    quantity
  );

  return amounts.map((amount, index) => {
    const dueDate = addMonthsClamped(firstDueDate, index);

    if (dueDate > cutoffDate) {
      throw new Error("La cantidad de pagos no cabe antes de la fecha límite de la campaña.");
    }

    const graceDeadline = new Date(dueDate);
    graceDeadline.setDate(graceDeadline.getDate() + 5);

    return {
      installmentNumber: index + 1,
      amount,
      dueDate: formatDateOnly(dueDate),
      graceDeadline: formatDateOnly(graceDeadline)
    };
  });
}

function normalizeBulkResultForCampaign(drawMode, rawValue) {
  const digits = String(rawValue || "").replace(/\D/g, "");

  if (drawMode.startsWith("baloto_")) {
    if (digits.length !== 10) {
      throw new Error("Para carga masiva de Baloto debes escribir las 5 balotas en 10 dígitos. Ejemplo: 0814303541");
    }

    const numbers = [
      Number(digits.slice(0, 2)),
      Number(digits.slice(2, 4)),
      Number(digits.slice(4, 6)),
      Number(digits.slice(6, 8)),
      Number(digits.slice(8, 10))
    ];

    validateBalotoNumbers(numbers);

    const sortedNumbers = numbers
      .sort((a, b) => a - b)
      .map(n => String(n).padStart(2, "0"));

    if (drawMode === "baloto_2") return sortedNumbers.slice(0, 2).join("-");
    if (drawMode === "baloto_3") return sortedNumbers.slice(0, 3).join("-");
    if (drawMode === "baloto_4") return sortedNumbers.slice(0, 4).join("-");
    if (drawMode === "baloto_5") return sortedNumbers.slice(0, 5).join("-");
  }

  if (drawMode.startsWith("loteria_")) {
    if (digits.length !== 4) {
      throw new Error("Para carga masiva de lotería debes escribir el resultado completo de 4 cifras. Ejemplo: 5839");
    }

    if (drawMode === "loteria_2_primeras") return digits.slice(0, 2);
    if (drawMode === "loteria_2_ultimas") return digits.slice(-2);
    if (drawMode === "loteria_3_primeras") return digits.slice(0, 3);
    if (drawMode === "loteria_3_ultimas") return digits.slice(-3);
    if (drawMode === "loteria_4_pleno") return digits.padStart(4, "0");
  }

  throw new Error("Modalidad no válida para carga masiva.");
}

function normalizeResultValue(drawMode, rawValue) {
  const digits = String(rawValue || "").replace(/\D/g, "");

if (drawMode.startsWith("baloto_")) {
    const pickCount = getBalotoPickCount(drawMode);

    if (!pickCount) {
      throw new Error("Modalidad Baloto no válida.");
    }

    if (digits.length !== 10) {
      throw new Error("Para Baloto debes escribir las 5 balotas principales en 10 dígitos. Ejemplo: 0814303541");
    }

    const numbers = [
      Number(digits.slice(0, 2)),
      Number(digits.slice(2, 4)),
      Number(digits.slice(4, 6)),
      Number(digits.slice(6, 8)),
      Number(digits.slice(8, 10))
    ];

    validateBalotoNumbers(numbers);

    const sortedNumbers = numbers.sort((a, b) => a - b);

    return sortedNumbers
      .slice(0, pickCount)
      .map(n => String(n).padStart(2, "0"))
      .join("-");
  }

  if (drawMode === "loteria_2_primeras") {
    if (digits.length < 2) {
      throw new Error("Debes escribir mínimo 2 cifras del resultado.");
    }

    return digits.slice(0, 2);
  }

  if (drawMode === "loteria_2_ultimas") {
    if (digits.length < 2) {
      throw new Error("Debes escribir mínimo 2 cifras del resultado.");
    }

    return digits.slice(-2);
  }

  if (drawMode === "loteria_3_primeras") {
    if (digits.length < 3) {
      throw new Error("Debes escribir mínimo 3 cifras del resultado.");
    }

    return digits.slice(0, 3);
  }

  if (drawMode === "loteria_3_ultimas") {
    if (digits.length < 3) {
      throw new Error("Debes escribir mínimo 3 cifras del resultado.");
    }

    return digits.slice(-3);
  }

  if (drawMode === "loteria_4_pleno") {
    if (digits.length !== 4) {
      throw new Error("Para pleno debes escribir exactamente 4 cifras.");
    }

    return digits.padStart(4, "0");
  }

  throw new Error("Modalidad de resultado inválida");
}

function validateBalotoNumbers(numbers) {
  const uniqueNumbers = new Set(numbers);

  if (uniqueNumbers.size !== numbers.length) {
    throw new Error("Las balotas no pueden repetirse.");
  }

  for (const number of numbers) {
    if (!Number.isInteger(number) || number < 1 || number > 43) {
      throw new Error("Las balotas deben estar entre 01 y 43.");
    }
  }
}

function getBalotoPickCount(drawMode) {
  if (drawMode === "baloto_2") return 2;
  if (drawMode === "baloto_3") return 3;
  if (drawMode === "baloto_4") return 4;
  if (drawMode === "baloto_5") return 5;
  return 0;
}

function getMaxAllowedLastNumberForBalotoMode(drawMode) {
  if (drawMode === "baloto_2") return 40;
  if (drawMode === "baloto_3") return 41;
  if (drawMode === "baloto_4") return 42;
  if (drawMode === "baloto_5") return 43;
  return 43;
}

function formatBalotoCombination(numbers) {
  return [...numbers]
    .sort((a, b) => a - b)
    .map(n => String(n).padStart(2, "0"))
    .join("-");
}

function isValidBalotoCombinationForMode(numbers, drawMode) {
  const pickCount = getBalotoPickCount(drawMode);

  if (!pickCount) return false;

  if (!Array.isArray(numbers) || numbers.length !== pickCount) {
    return false;
  }

  const uniqueNumbers = new Set(numbers);

  if (uniqueNumbers.size !== numbers.length) {
    return false;
  }

  if (numbers.some(n => !Number.isInteger(n) || n < 1 || n > 43)) {
    return false;
  }

  const sortedNumbers = [...numbers].sort((a, b) => a - b);
  const lastNumber = sortedNumbers[sortedNumbers.length - 1];
  const maxAllowedLastNumber = getMaxAllowedLastNumberForBalotoMode(drawMode);

  return lastNumber <= maxAllowedLastNumber;
}

function generateProviderOptions(selectedValue = "") {
  return DRAW_PROVIDERS.map(item => `
    <option value="${item.value}" ${selectedValue === item.value ? "selected" : ""}>
      ${item.label}
    </option>
  `).join("");
}

function validateProviderAndMode(drawProvider, drawMode) {
  if (isBalotoProvider(drawProvider)) {
    return drawMode.startsWith("baloto_");
  }

  if (isLoteriaProvider(drawProvider)) {
    return drawMode.startsWith("loteria_");
  }

  return false;
}

function getAllowedDrawDays(drawProvider) {
  const days = {
    baloto: [1, 3, 6], // Lunes, miércoles, sábado

    loteria_cundinamarca: [1], // Lunes
    loteria_tolimense: [1], // Lunes

    loteria_cruz_roja: [2], // Martes
    loteria_huila: [2], // Martes

    loteria_manizales: [3], // Miércoles
    loteria_meta: [3], // Miércoles
    loteria_valle: [3], // Miércoles

    loteria_bogota: [4], // Jueves
    loteria_quindio: [4], // Jueves

    loteria_santander: [5], // Viernes
    loteria_medellin: [5], // Viernes
    loteria_risaralda: [5], // Viernes

    loteria_boyaca: [6], // Sábado
    loteria_cauca: [6] // Sábado
  };

  return days[drawProvider] || [];
}

function getDayName(dayNumber) {
  const names = [
    "domingo",
    "lunes",
    "martes",
    "miércoles",
    "jueves",
    "viernes",
    "sábado"
  ];

  return names[dayNumber] || "-";
}

function parseLocalDate(dateString) {
  const parts = String(dateString || "").split("-");

  if (parts.length !== 3) {
    return null;
  }

  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);

  if (!year || !month || !day) {
    return null;
  }

  return new Date(year, month - 1, day);
}

function formatDateForDisplay(dateString) {
  const date = parseLocalDate(dateString);

  if (!date || Number.isNaN(date.getTime())) {
    return String(dateString || "-");
  }

  return new Intl.DateTimeFormat("es-CO", {
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(date);
}

function validateDrawDate(drawProvider, drawDate) {
  const selectedDate = parseLocalDate(drawDate);

  if (!selectedDate || Number.isNaN(selectedDate.getTime())) {
    throw new Error("Fecha de sorteo inválida.");
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  selectedDate.setHours(0, 0, 0, 0);

  if (selectedDate <= today) {
    throw new Error("La fecha del sorteo debe ser posterior a la fecha actual.");
  }

  const selectedDay = selectedDate.getDay();
  const allowedDays = getAllowedDrawDays(drawProvider);

  if (!allowedDays.length) {
    throw new Error("No hay días configurados para el sorteo seleccionado.");
  }

  if (!allowedDays.includes(selectedDay)) {
    const allowedText = allowedDays.map(getDayName).join(", ");

    throw new Error(
      `La fecha seleccionada no corresponde al día de sorteo. Para ${getDrawProviderLabel(drawProvider)}, solo puedes escoger: ${allowedText}.`
    );
  }

  return true;
}

async function sendWhatsAppMessage(phone, message) {
  try {
    if (!WHATSAPP_CLOUD_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      console.log("WhatsApp Cloud API no configurado");
      return {
        ok: false,
        reason: "WhatsApp Cloud API no configurado"
      };
    }

    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!cleanPhone) {
      console.log("Teléfono vacío para WhatsApp");
      return {
        ok: false,
        reason: "Teléfono vacío"
      };
    }

    const whatsappPhone = cleanPhone.startsWith("57")
      ? cleanPhone
      : `57${cleanPhone}`;

    const response = await fetch(
      `https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WHATSAPP_CLOUD_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: whatsappPhone,
          type: "text",
          text: {
            preview_url: false,
            body: message
          }
        })
      }
    );

    const result = await response.json();

    console.log("WhatsApp Cloud API status:", response.status);

    return {
      ok: response.ok,
      status: response.status,
      response: result
    };
  } catch (error) {
    console.error("Error enviando WhatsApp Cloud API:", error);

    return {
      ok: false,
      reason: error.message
    };
  }
}

async function sendWhatsAppAuthenticationCode(phone, code) {
  try {
    if (!WHATSAPP_CLOUD_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      return {
        ok: false,
        reason: "WhatsApp Cloud API no configurado"
      };
    }

    const normalizedPhone = normalizeColombianMobilePhone(phone);

    if (!normalizedPhone) {
      return {
        ok: false,
        reason: "Teléfono inválido"
      };
    }

    const response = await fetch(
      `https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WHATSAPP_CLOUD_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(
          buildAuthenticationTemplatePayload({
            to: normalizedPhone.e164,
            code,
            templateName: WHATSAPP_AUTH_TEMPLATE_NAME,
            languageCode: WHATSAPP_AUTH_TEMPLATE_LANGUAGE
          })
        )
      }
    );

    const result = await response.json();

    console.log("WhatsApp plantilla de autenticación status:", response.status);

    return {
      ok: response.ok,
      status: response.status,
      messageId: result?.messages?.[0]?.id || null,
      response: result
    };
  } catch (error) {
    console.error("Error enviando OTP por WhatsApp:", error);

    return {
      ok: false,
      reason: error.message
    };
  }
}

async function sendWhatsAppTemplateConfirmacionCodigos(phone, buyerName, orderDetail, couponList, quantity, orderUrl) {
  try {
    if (!WHATSAPP_CLOUD_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      console.log("WhatsApp Cloud API no configurado");
      return {
        ok: false,
        reason: "WhatsApp Cloud API no configurado"
      };
    }

    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!cleanPhone) {
      console.log("Teléfono vacío para WhatsApp");
      return {
        ok: false,
        reason: "Teléfono vacío"
      };
    }

    const whatsappPhone = cleanPhone.startsWith("57")
      ? cleanPhone
      : `57${cleanPhone}`;

    const response = await fetch(
      `https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WHATSAPP_CLOUD_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: whatsappPhone,
          type: "template",
          template: {
            name: "confirmacion_codigos",
            language: {
              code: "es_CO"
            },
            components: [
              {
                type: "body",
                parameters: [
                  {
                    type: "text",
                    text: String(buyerName || "Cliente")
                  },
                  {
                    type: "text",
                    text: String(orderDetail || "Orden aprobada en PromoClaras")
                  },
                  {
                    type: "text",
                    text: String(couponList || "-")
                  },
                  {
                    type: "text",
                    text: String(quantity || "0")
                  },
                  {
                    type: "text",
                    text: String(orderUrl || "")
                  }
                ]
              }
            ]
          }
        })
      }
    );

    const result = await response.json();

    console.log("WhatsApp plantilla confirmacion_codigos status:", response.status);

    return {
      ok: response.ok,
      status: response.status,
      response: result
    };
  } catch (error) {
    console.error("Error enviando plantilla WhatsApp:", error);

    return {
      ok: false,
      reason: error.message
    };
  }
}

async function sendWhatsAppTemplateOrganizadorAprobado(phone, organizerName, panelUrl) {
  try {
    if (!WHATSAPP_CLOUD_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      console.log("WhatsApp Cloud API no configurado");
      return { ok: false, reason: "WhatsApp Cloud API no configurado" };
    }

    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!cleanPhone) {
      return { ok: false, reason: "Teléfono vacío" };
    }

    const whatsappPhone = cleanPhone.startsWith("57")
      ? cleanPhone
      : `57${cleanPhone}`;

    const response = await fetch(
      `https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WHATSAPP_CLOUD_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: whatsappPhone,
          type: "template",
          template: {
            name: "organizador_aprobado",
            language: {
              code: "es_CO"
            },
            components: [
              {
                type: "body",
                parameters: [
                  {
                    type: "text",
                    parameter_name: "nombre",
                    text: String(organizerName || "Organizador")
                  },
                  {
                    type: "text",
                    parameter_name: "link_panel",
                    text: String(panelUrl || `${APP_BASE_URL}/organizers/login`)
                  }
                ]
              }
            ]
          }
        })
      }
    );

    const result = await response.json();

    console.log("WhatsApp plantilla organizador_aprobado status:", response.status);

    return {
      ok: response.ok,
      status: response.status,
      response: result
    };
  } catch (error) {
    console.error("Error enviando plantilla organizador_aprobado:", error);

    return {
      ok: false,
      reason: error.message
    };
  }
}

async function sendWhatsAppTemplateGanadorCampana(phone, winnerName, campaignName, winningCode, resultUrl) {
  try {
    if (!WHATSAPP_CLOUD_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      console.log("WhatsApp Cloud API no configurado");
      return { ok: false, reason: "WhatsApp Cloud API no configurado" };
    }

    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!cleanPhone) {
      return { ok: false, reason: "Teléfono vacío" };
    }

    const whatsappPhone = cleanPhone.startsWith("57")
      ? cleanPhone
      : `57${cleanPhone}`;

    const response = await fetch(
      `https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WHATSAPP_CLOUD_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: whatsappPhone,
          type: "template",
          template: {
            name: "ganador_campana",
            language: {
              code: "es_CO"
            },
            components: [
              {
                type: "body",
                parameters: [
                  {
                    type: "text",
                    parameter_name: "nombre",
                    text: String(winnerName || "Cliente")
                  },
                  {
                    type: "text",
                    parameter_name: "campana",
                    text: String(campaignName || "Campaña CampaClick")
                  },
                  {
                    type: "text",
                    parameter_name: "codigo",
                    text: String(winningCode || "-")
                  },
                  {
                    type: "text",
                    parameter_name: "link_resultado",
                    text: String(resultUrl || "")
                  }
                ]
              }
            ]
          }
        })
      }
    );

    const result = await response.json();

    console.log("WhatsApp plantilla ganador_campana status:", response.status);

    return {
      ok: response.ok,
      status: response.status,
      response: result
    };
  } catch (error) {
    console.error("Error enviando plantilla ganador_campana:", error);

    return {
      ok: false,
      reason: error.message
    };
  }
}

async function sendWhatsAppInstallmentTemplate({
  phone,
  buyerName,
  campaignName,
  installmentLabel,
  amount,
  dueDate,
  paymentUrl,
  notice
}) {
  try {
    if (!WHATSAPP_CLOUD_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
      return { ok: false, reason: "WhatsApp Cloud API no configurado" };
    }

    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!cleanPhone) {
      return { ok: false, reason: "Teléfono vacío" };
    }

    const whatsappPhone = cleanPhone.startsWith("57")
      ? cleanPhone
      : `57${cleanPhone}`;

    const response = await fetch(
      `https://graph.facebook.com/v25.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WHATSAPP_CLOUD_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: whatsappPhone,
          type: "template",
          template: {
            name: WHATSAPP_INSTALLMENT_TEMPLATE_NAME,
            language: { code: "es_CO" },
            components: [
              {
                type: "body",
                parameters: [
                  { type: "text", parameter_name: "nombre", text: String(buyerName || "Cliente") },
                  { type: "text", parameter_name: "campana", text: String(campaignName || "Campaña CampaClick") },
                  { type: "text", parameter_name: "cuota", text: String(installmentLabel || "Cuota pendiente") },
                  { type: "text", parameter_name: "valor", text: moneyCOP(amount) },
                  { type: "text", parameter_name: "fecha", text: String(dueDate || "-") },
                  { type: "text", parameter_name: "link_pago", text: String(paymentUrl || "") },
                  { type: "text", parameter_name: "aviso", text: String(notice || "Realiza el pago dentro del plazo indicado.") }
                ]
              }
            ]
          }
        })
      }
    );

    const result = await response.json();

    console.log("WhatsApp plantilla de cuotas status:", response.status);

    return {
      ok: response.ok,
      status: response.status,
      response: result
    };
  } catch (error) {
    console.error("Error enviando plantilla de cuotas:", error);
    return { ok: false, reason: error.message };
  }
}


async function sendOrderCouponsWhatsApp(orderId, forceResend = false) {
  try {
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select(`
        *,
        buyers(*),
        rifas(*)
      `)
      .eq("id", orderId)
      .single();

    if (orderError) throw orderError;
    if (!order) throw new Error("Orden no encontrada");

    if (order.whatsapp_sent && !forceResend) {
  console.log("WhatsApp ya enviado para la orden:", orderId);
  return {
    ok: true,
    skipped: true,
    reason: "WhatsApp ya enviado"
  };
}

    if (order.payment_status !== "paid") {
      console.log("Orden aún no está pagada:", orderId);
      return {
        ok: false,
        skipped: true,
        reason: "Orden no pagada"
      };
    }

    let { data: tickets, error: ticketsError } = await supabase
  .from("tickets")
  .select("*")
  .eq("order_id", orderId)
  .eq("status", "active")
  .order("ticket_code", { ascending: true });

if (ticketsError) throw ticketsError;

const expectedTicketsCount = Number(order.qty || 0);
const activeTicketsCount = tickets ? tickets.length : 0;

if (activeTicketsCount === 0 && expectedTicketsCount > 0) {
  console.log("Orden pagada sin códigos. Se intentará asignar automáticamente:", orderId);

  await assignTicketsToOrder(orderId);

  await reconcileCampaignCounters(order.rifa_id);

  const { data: freshTickets, error: freshTicketsError } = await supabase
    .from("tickets")
    .select("*")
    .eq("order_id", orderId)
    .eq("status", "active")
    .order("ticket_code", { ascending: true });

  if (freshTicketsError) throw freshTicketsError;

  tickets = freshTickets || [];
}

if (!tickets || tickets.length === 0) {
  console.log("Orden pagada sin Códigos asignados:", orderId);

  return {
    ok: false,
    skipped: true,
    reason: "Sin Códigos asignados"
  };
}

if (tickets.length !== expectedTicketsCount) {
  console.log("Orden pagada con cantidad incompleta de códigos:", {
    orderId,
    activeTicketsCount: tickets.length,
    expectedTicketsCount
  });

  return {
    ok: false,
    skipped: true,
    reason: "Cantidad incompleta de códigos"
  };
}

    const baseUrl = APP_BASE_URL;
    const orderUrl = `${baseUrl}${buildPublicOrderPath(order.id)}`;

    const couponList = tickets
      .map(t => t.combination || t.ticket_code || "-")
      .join(", ");

    const buyerName = order.buyers?.full_name || "Cliente";
    const orderDetail = "Orden aprobada en PromoClaras";
    const quantity = String(tickets.length);

    const result = await sendWhatsAppTemplateConfirmacionCodigos(
      order.buyers?.phone,
      buyerName,
      orderDetail,
      couponList,
      quantity,
      orderUrl
    );

    if (result.ok) {
      await supabase
        .from("orders")
        .update({
          whatsapp_sent: true
        })
        .eq("id", orderId);
    }

    return result;
  } catch (error) {
    console.error("Error enviando Códigos por WhatsApp:", error);
    return {
      ok: false,
      reason: error.message
    };
  }
}

async function processReferralReward(orderId) {
  try {
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select(`
        *,
        buyers(*),
        rifas(*)
      `)
      .eq("id", orderId)
      .single();

    if (orderError) throw orderError;
    if (!order) return { ok: false, reason: "Orden no encontrada" };

    if (!order.referrer_id) {
      return { ok: true, skipped: true, reason: "Orden sin referido" };
    }

    if (order.is_referral_reward) {
      return { ok: true, skipped: true, reason: "Orden de cortesía por referido" };
    }

    if (order.payment_status !== "paid") {
      return { ok: true, skipped: true, reason: "Orden no pagada" };
    }

    if (!order.rifas?.referral_program_enabled) {
      return { ok: true, skipped: true, reason: "Programa de referidos no activo" };
    }

    const requiredApprovedOrders = Number(order.rifas?.referral_required_approved_orders || 15);

    const { data: referrer, error: referrerError } = await supabase
      .from("campaign_referrers")
      .select("*")
      .eq("id", order.referrer_id)
      .single();

    if (referrerError) throw referrerError;

    const referrerPhone = String(referrer.phone || "").replace(/\D/g, "");
    const buyerPhone = String(order.buyers?.phone || "").replace(/\D/g, "");

    if (referrerPhone && buyerPhone && referrerPhone === buyerPhone) {
      return { ok: true, skipped: true, reason: "Compra propia no cuenta como referido" };
    }

    const { data: existingBuyerReferral, error: existingBuyerReferralError } = await supabase
      .from("campaign_referrals")
      .select("*")
      .eq("rifa_id", order.rifa_id)
      .eq("referrer_id", order.referrer_id)
      .eq("buyer_id", order.buyer_id)
      .maybeSingle();

    if (existingBuyerReferralError) throw existingBuyerReferralError;

    if (!existingBuyerReferral) {
      const { error: referralInsertError } = await supabase
        .from("campaign_referrals")
        .insert({
          rifa_id: order.rifa_id,
          referrer_id: order.referrer_id,
          order_id: order.id,
          buyer_id: order.buyer_id,
          status: "approved",
          counted_at: new Date().toISOString()
        });

      if (referralInsertError) throw referralInsertError;
    }

    const { count: approvedCount, error: countError } = await supabase
      .from("campaign_referrals")
      .select("id", { count: "exact", head: true })
      .eq("rifa_id", order.rifa_id)
      .eq("referrer_id", order.referrer_id)
      .eq("status", "approved");

    if (countError) throw countError;

    const rewardsShouldExist = Math.floor(Number(approvedCount || 0) / requiredApprovedOrders);

    if (rewardsShouldExist <= 0) {
      return {
        ok: true,
        skipped: true,
        approvedCount,
        reason: "Aún no cumple la meta de referidos"
      };
    }

    const { count: existingRewards, error: existingRewardsError } = await supabase
      .from("referral_rewards")
      .select("id", { count: "exact", head: true })
      .eq("rifa_id", order.rifa_id)
      .eq("referrer_id", order.referrer_id);

    if (existingRewardsError) throw existingRewardsError;

    if (Number(existingRewards || 0) >= rewardsShouldExist) {
      return {
        ok: true,
        skipped: true,
        approvedCount,
        existingRewards,
        reason: "La cortesía correspondiente ya fue creada"
      };
    }

    const nextRewardNumber = Number(existingRewards || 0) + 1;

const minimumApprovedNeededForThisReward = nextRewardNumber * requiredApprovedOrders;

if (Number(approvedCount || 0) < minimumApprovedNeededForThisReward) {
  console.log("No cumple meta real para nueva cortesía:", {
    referrerId: referrer.id,
    approvedCount,
    existingRewards,
    nextRewardNumber,
    requiredApprovedOrders,
    minimumApprovedNeededForThisReward
  });

  return {
    ok: true,
    skipped: true,
    approvedCount,
    existingRewards,
    reason: "No cumple la meta real para una nueva cortesía"
  };
}

    const { data: freshCampaign, error: freshCampaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", order.rifa_id)
      .single();

    if (freshCampaignError) throw freshCampaignError;

    if (Number(freshCampaign.available_tickets || 0) < 1) {
      return {
        ok: false,
        skipped: true,
        reason: "No hay códigos disponibles para entregar cortesía"
      };
    }

    let rewardBuyer = null;

    const { data: existingBuyer, error: existingBuyerError } = await supabase
      .from("buyers")
      .select("*")
      .eq("phone", referrerPhone)
      .maybeSingle();

    if (existingBuyerError) throw existingBuyerError;

    if (existingBuyer) {
      rewardBuyer = existingBuyer;
    } else {
      const { data: newBuyer, error: newBuyerError } = await supabase
        .from("buyers")
        .insert({
          full_name: referrer.full_name,
          phone: referrerPhone,
          email: null
        })
        .select()
        .single();

      if (newBuyerError) throw newBuyerError;
      rewardBuyer = newBuyer;
    }

    const { data: rewardOrder, error: rewardOrderError } = await supabase
      .from("orders")
      .insert({
        rifa_id: order.rifa_id,
        buyer_id: rewardBuyer.id,
        qty: 1,
        subtotal: 0,
        total_paid: 0,
        commission: 0,
        payment_status: "paid",
        referral_code: referrer.referral_code,
        referrer_id: referrer.id,
        is_referral_reward: true
      })
      .select()
      .single();

    if (rewardOrderError) throw rewardOrderError;

    await supabase
      .from("payments")
      .insert({
        order_id: rewardOrder.id,
        provider: "referral_reward",
        external_reference: `ref_${Date.now()}_${rewardOrder.id.slice(0, 8)}`,
        amount: 0,
        status: "approved"
      });
await assignTicketsToOrder(rewardOrder.id);

await reconcileCampaignCounters(order.rifa_id);

    await supabase
      .from("referral_rewards")
      .insert({
        rifa_id: order.rifa_id,
        referrer_id: referrer.id,
        order_id: rewardOrder.id,
        reward_number: nextRewardNumber,
        required_approved_orders: requiredApprovedOrders,
        status: "created"
      });

    await sendOrderCouponsWhatsApp(rewardOrder.id, true);

    return {
      ok: true,
      rewardCreated: true,
      approvedCount,
      rewardOrderId: rewardOrder.id
    };
  } catch (error) {
    console.error("Error procesando referido:", error);
    return {
      ok: false,
      reason: error.message
    };
  }
}

function campaignStatusLabel(status) {
  if (status === "active") return "Activa";
  if (status === "pending") return "Pendiente";
  if (status === "finished") return "Finalizada";
  if (status === "cancelled") return "Rechazada";
  return status || "-";
}

function moneyCOP(value) {
  return `$${Math.round(Number(value || 0)).toLocaleString("es-CO")}`;
}

function calculateFinancialSummary(payments = []) {
  const approvedPayments = (payments || []).filter(p => p.status === "approved");

  const grossRevenue = approvedPayments.reduce(
    (acc, p) => acc + Number(p.amount || 0),
    0
  );

  const platformFee = grossRevenue * 0.05;

  const wompiBaseFee = approvedPayments.reduce((acc, p) => {
    const amount = Number(p.amount || 0);
    return acc + (amount * 0.0265) + 700;
  }, 0);

  const wompiVat = wompiBaseFee * 0.19;
  const wompiEstimatedFee = wompiBaseFee + wompiVat;

  const estimatedNetToOrganizer = grossRevenue - platformFee - wompiEstimatedFee;

  return {
    approvedPaymentsCount: approvedPayments.length,
    grossRevenue,
    platformFee,
    wompiBaseFee,
    wompiVat,
    wompiEstimatedFee,
    estimatedNetToOrganizer
  };
}

function calculateWompiFeeForPayment(amount) {
  const value = Number(amount || 0);

  if (value <= 0) {
    return {
      baseFee: 0,
      vat: 0,
      totalFee: 0
    };
  }

  const baseFee = (value * 0.0265) + 700;
  const vat = baseFee * 0.19;
  const totalFee = baseFee + vat;

  return {
    baseFee,
    vat,
    totalFee
  };
}

function calculateCampaignFinancialSummary(campaign, campaignOrders = [], campaignPayments = []) {
  const recognizedOrders = (campaignOrders || []).filter(o =>
    ["paid", "partially_paid"].includes(String(o.payment_status || ""))
  );
  const recognizedOrderIds = new Set(recognizedOrders.map(o => String(o.id)));

  const approvedPayments = (campaignPayments || []).filter(p =>
    p.status === "approved" && recognizedOrderIds.has(String(p.order_id))
  );

  const completedOrders = recognizedOrders.filter(o => o.payment_status === "paid");
  const installmentOrders = recognizedOrders.filter(o => o.payment_status === "partially_paid");

  const soldQty = completedOrders.reduce(
    (acc, o) => acc + Number(o.qty || 0),
    0
  );

  const reservedInstallmentQty = installmentOrders.reduce(
    (acc, o) => acc + Number(o.qty || 0),
    0
  );

  const committedSales = recognizedOrders.reduce(
    (acc, o) => acc + Number(o.subtotal || 0),
    0
  );

  const grossRevenue = approvedPayments.reduce(
    (acc, p) => acc + Number(p.amount || 0),
    0
  );

  const outstandingBalance = recognizedOrders.reduce((acc, order) => {
    const orderPaid = approvedPayments
      .filter(p => String(p.order_id) === String(order.id))
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);

    return acc + Math.max(0, Number(order.subtotal || 0) - orderPaid);
  }, 0);

  const platformFeePercent = Number(campaign.platform_fee_percent || 5);
  const platformFee = grossRevenue * (platformFeePercent / 100);

  const gatewayFee = approvedPayments.reduce((acc, p) => {
    return acc + calculateWompiFeeForPayment(p.amount).totalFee;
  }, 0);

  const prizeType = campaign.prize_type || "physical";
  const prizeCashAmount = Number(campaign.prize_cash_amount || 0);

  const prizeDeduction = prizeType === "money"
    ? prizeCashAmount
    : 0;

  const netBeforePrize = grossRevenue - platformFee - gatewayFee;
  const netToOrganizer = netBeforePrize - prizeDeduction;

  return {
  approvedPaymentsCount: approvedPayments.length,
  soldQty,
  reservedInstallmentQty,
  committedSales,
  grossRevenue,
  outstandingBalance,
  platformFee,
  gatewayFee,
  prizeType,
  prizeCashAmount,
  prizeDeduction,
  netBeforePrize,
  netToOrganizer
};
}

function calculateAdminFinancialSummary(campaigns = [], orders = [], payments = []) {
  return (campaigns || []).reduce((summary, campaign) => {
    const campaignOrders = (orders || []).filter(
      order => String(order.rifa_id) === String(campaign.id)
    );
    const orderIds = new Set(campaignOrders.map(order => String(order.id)));
    const campaignPayments = (payments || []).filter(
      payment => orderIds.has(String(payment.order_id))
    );
    const financial = calculateCampaignFinancialSummary(
      campaign,
      campaignOrders,
      campaignPayments
    );

    summary.committedSales += financial.committedSales;
    summary.collectedRevenue += financial.grossRevenue;
    summary.outstandingBalance += financial.outstandingBalance;
    summary.platformFee += financial.platformFee;
    summary.gatewayFee += financial.gatewayFee;
    summary.netBeforePrize += financial.netBeforePrize;
    summary.approvedPaymentsCount += financial.approvedPaymentsCount;
    return summary;
  }, {
    committedSales: 0,
    collectedRevenue: 0,
    outstandingBalance: 0,
    platformFee: 0,
    gatewayFee: 0,
    netBeforePrize: 0,
    approvedPaymentsCount: 0
  });
}

function prizeTypeLabel(value) {
  if (value === "money") return "Premio en dinero";
  return "Premio físico / especie";
}

function prizeDeliveryStatusLabel(value) {
  if (value === "delivered") return "Premio entregado";
  if (value === "not_required") return "No aplica";
  return "Pendiente entrega premio";
}

function payoutStatusLabel(value) {
  if (value === "paid") return "Giro realizado";
  if (value === "blocked") return "Bloqueado";
  return "Pendiente giro";
}

function canPayOrganizer(campaign) {
  if (campaign.status !== "finished") {
    return false;
  }

  if (campaign.payout_status === "paid") {
    return false;
  }

  if (!campaign.winner_ticket_id) {
    return true;
  }

  return campaign.prize_delivery_status === "delivered";
}

function campaignStatusClass(status) {
  if (status === "finished") return "approved";
  if (status === "active") return "approved";
  if (status === "pending") return "pending";
  return "pending";
}

// =====================================================
// TABLERO DE SELECCIÓN MANUAL SOLO PARA LOTERÍAS
// =====================================================

function isLotteryCampaign(campaign) {
  return String(campaign?.draw_provider || "").startsWith("loteria_");
}

function isBalotoCampaign(campaign) {
  return String(campaign?.draw_provider || "") === "baloto";
}

function getLotteryDigitsByDrawMode(drawMode) {
  if (drawMode === "loteria_2_primeras") return 2;
  if (drawMode === "loteria_2_ultimas") return 2;
  if (drawMode === "loteria_3_primeras") return 3;
  if (drawMode === "loteria_3_ultimas") return 3;
  if (drawMode === "loteria_4_pleno") return 4;

  return 0;
}

function normalizeManualLotteryNumber(drawMode, value) {
  const digitsOnly = String(value || "").replace(/\D/g, "");
  const digits = getLotteryDigitsByDrawMode(drawMode);

  if (!digits) {
    throw new Error("Modalidad de lotería inválida.");
  }

  if (digitsOnly.length === 0) {
    throw new Error("Debes seleccionar o escribir un número.");
  }

  if (digitsOnly.length > digits) {
    throw new Error(`El número no puede tener más de ${digits} cifras.`);
  }

  return digitsOnly.padStart(digits, "0");
}

function getAllLotteryNumbersByDrawMode(drawMode) {
  const digits = getLotteryDigitsByDrawMode(drawMode);

  if (!digits) {
    return [];
  }

  const max = Math.pow(10, digits);

  const numbers = [];

  for (let i = 0; i < max; i++) {
    numbers.push(String(i).padStart(digits, "0"));
  }

  return numbers;
}

function validateManualLotterySelection(drawMode, selectedNumbers, qty) {
  const cleanNumbers = Array.isArray(selectedNumbers)
    ? selectedNumbers.map(n => normalizeManualLotteryNumber(drawMode, n))
    : [];

  const uniqueNumbers = [...new Set(cleanNumbers)];

  if (uniqueNumbers.length !== cleanNumbers.length) {
    throw new Error("No puedes seleccionar números repetidos.");
  }

  if (uniqueNumbers.length !== Number(qty)) {
    throw new Error("La cantidad de números seleccionados debe coincidir con la cantidad de códigos comprados.");
  }

  return uniqueNumbers;
}

function generateTicketCode(drawMode) {
  if (drawMode.startsWith("baloto_")) {
    return generateBalotoCombination(drawMode);
  }

  if (drawMode === "loteria_2_primeras") {
    return String(randomInt(0, 99)).padStart(2, "0");
  }

  if (drawMode === "loteria_2_ultimas") {
    return String(randomInt(0, 99)).padStart(2, "0");
  }

  if (drawMode === "loteria_3_primeras") {
    return String(randomInt(0, 999)).padStart(3, "0");
  }

  if (drawMode === "loteria_3_ultimas") {
    return String(randomInt(0, 999)).padStart(3, "0");
  }

  if (drawMode === "loteria_4_pleno") {
    return String(randomInt(0, 9999)).padStart(4, "0");
  }

  return crypto.randomUUID().slice(0, 8);
}

function generateBalotoCombination(drawMode) {
  const quantity = getBalotoPickCount(drawMode);

  if (!quantity) {
    throw new Error("Modalidad Baloto no válida");
  }

  let attempts = 0;

  while (attempts < 5000) {
    attempts++;

    const numbers = [];

    while (numbers.length < quantity) {
      const n = randomInt(1, 43);

      if (!numbers.includes(n)) {
        numbers.push(n);
      }
    }

    if (isValidBalotoCombinationForMode(numbers, drawMode)) {
      return formatBalotoCombination(numbers);
    }
  }

  throw new Error("No fue posible generar una combinación válida para esta modalidad de Baloto.");
}

async function assignTicketsToOrder(orderId, manualCombinations = [], ticketStatus = "active") {
  const { data: orderData, error: orderError } = await supabase
    .from("orders")
    .select(`
  id,
  qty,
  buyer_id,
  rifa_id,
  selected_numbers,
  rifas (
    id,
    draw_provider,
    draw_mode,
    max_tickets
  )
`)
    .eq("id", orderId)
    .single();

  if (orderError) throw orderError;
  if (!orderData) throw new Error("Orden no encontrada");

  const qty = Number(orderData.qty || 0);
  const maxTickets = Number(orderData.rifas?.max_tickets || 0);
  const drawMode = orderData.rifas?.draw_mode;

 let existingTickets = [];
let from = 0;
const pageSize = 1000;

while (true) {
  const { data: ticketsPage, error: existingError } = await supabase
    .from("tickets")
    .select("ticket_code, combination, status")
    .eq("rifa_id", orderData.rifa_id)
    .range(from, from + pageSize - 1);

  if (existingError) throw existingError;

  existingTickets = existingTickets.concat(ticketsPage || []);

  if (!ticketsPage || ticketsPage.length < pageSize) {
    break;
  }

  from += pageSize;
}

  const { usedTicketCodes, usedCombinations } = buildTicketAvailability(existingTickets);

  const assignedTickets = [];
  let current = 1;

  const savedSelectedNumbers = Array.isArray(orderData.selected_numbers)
  ? orderData.selected_numbers
  : [];

const isManualLottery = isLotteryCampaign(orderData.rifas) && savedSelectedNumbers.length > 0;

const finalManualCombinations = isManualLottery
  ? savedSelectedNumbers
  : manualCombinations;

  if (isManualLottery) {
  if (finalManualCombinations.length !== qty) {
    throw new Error("La cantidad de números seleccionados no coincide con la cantidad comprada.");
  }

  for (const combination of finalManualCombinations) {
    if (usedCombinations.has(combination)) {
      throw new Error(`El número ${combination} ya no está disponible.`);
    }
  }
}

  while (assignedTickets.length < qty && current <= maxTickets) {
    const ticketCode = String(current).padStart(4, "0");

    if (usedTicketCodes.has(ticketCode)) {
      current++;
      continue;
    }

    let combination = "";

    if (isManualLottery) {
  combination = finalManualCombinations[assignedTickets.length];
} else {
      let attempts = 0;

      do {
        combination = generateTicketCode(drawMode);
        attempts++;
      } while (usedCombinations.has(combination) && attempts < 1000);

      if (!combination || usedCombinations.has(combination)) {
        throw new Error("No fue posible generar combinación única");
      }
    }

    assignedTickets.push({
      rifa_id: orderData.rifa_id,
      order_id: orderData.id,
      buyer_id: orderData.buyer_id,
      ticket_code: ticketCode,
      combination,
      status: ticketStatus
    });

    usedTicketCodes.add(ticketCode);
    usedCombinations.add(combination);

    current++;
  }

  if (assignedTickets.length < qty) {
    throw new Error("No hay suficientes tickets disponibles");
  }

  const atomicTicketRows = assignedTickets.map(ticket => ({
    ticket_code: ticket.ticket_code,
    combination: ticket.combination
  }));

  const { error: insertError } = await supabase.rpc(
    "assign_order_tickets_atomic",
    {
      p_order_id: orderData.id,
      p_tickets: atomicTicketRows,
      p_ticket_status: ticketStatus
    }
  );

if (insertError) {
  if (String(insertError.code) === "23505") {
    throw new Error("Uno o varios códigos ya fueron asignados por otra operación simultánea. Intenta nuevamente o contacta soporte.");
  }

  throw insertError;
}

  return assignedTickets;
}

async function releaseExpiredLotteryReservations() {
  const { error } = await supabase
    .from("lottery_number_reservations")
    .update({
      status: "expired"
    })
    .eq("status", "reserved")
    .lt("expires_at", new Date().toISOString());

  if (error) {
    console.error("Error liberando reservas vencidas:", error);
  }
}

async function getReservedLotteryNumbers(rifaId) {
  await releaseExpiredLotteryReservations();

  const { data, error } = await supabase
    .from("lottery_number_reservations")
    .select("selected_number")
    .eq("rifa_id", rifaId)
    .eq("status", "reserved")
    .gt("expires_at", new Date().toISOString());

  if (error) throw error;

  return (data || [])
    .map(item => String(item.selected_number || ""))
    .filter(Boolean);
}

async function reserveLotteryNumbersForOrder({
  rifaId,
  orderId,
  phone,
  selectedNumbers
}) {
  await releaseExpiredLotteryReservations();

  const numbers = Array.isArray(selectedNumbers)
    ? selectedNumbers.map(n => String(n))
    : [];

  if (!numbers.length) {
    return {
      ok: true,
      reserved: 0
    };
  }

  const expiresAt = new Date(Date.now() + 1000 * 60 * 15).toISOString();

  const { data: existingReservations, error: reservationError } = await supabase
    .from("lottery_number_reservations")
    .select("selected_number")
    .eq("rifa_id", rifaId)
    .eq("status", "reserved")
    .gt("expires_at", new Date().toISOString())
    .in("selected_number", numbers);

  if (reservationError) throw reservationError;

  if (existingReservations && existingReservations.length > 0) {
    const unavailable = existingReservations
      .map(item => item.selected_number)
      .join(", ");

    throw new Error(`Los siguientes números ya están reservados temporalmente: ${unavailable}`);
  }

  const rows = numbers.map(number => ({
    rifa_id: rifaId,
    order_id: orderId,
    phone,
    selected_number: number,
    status: "reserved",
    expires_at: expiresAt
  }));

  const { error: insertError } = await supabase
    .from("lottery_number_reservations")
    .insert(rows);

  if (insertError) throw insertError;

  return {
    ok: true,
    reserved: rows.length,
    expiresAt
  };
}

async function markLotteryReservationsAsCompleted(orderId) {
  const { error } = await supabase
    .from("lottery_number_reservations")
    .update({
      status: "completed"
    })
    .eq("order_id", orderId)
    .eq("status", "reserved");

  if (error) {
    console.error("Error marcando reservas como completadas:", error);
  }
}

async function releaseLotteryReservationsForOrder(orderId) {
  const { error } = await supabase
    .from("lottery_number_reservations")
    .update({
      status: "released"
    })
    .eq("order_id", orderId)
    .in("status", ["reserved", "completed"]);

  if (error) {
    console.error("Error liberando reservas de orden:", error);
  }
}

async function reserveCodesForInstallmentOrder(orderId) {
  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select(`
      *,
      rifas(*)
    `)
    .eq("id", orderId)
    .single();

  if (orderError) throw orderError;
  if (!order) throw new Error("Orden de cuotas no encontrada.");

  const { data: existingTickets, error: ticketsError } = await supabase
    .from("tickets")
    .select("id, status")
    .eq("order_id", orderId)
    .in("status", ["active", "reserved_installment"]);

  if (ticketsError) throw ticketsError;

  if (!existingTickets || existingTickets.length === 0) {
    await assignTicketsToOrder(orderId, [], "reserved_installment");
  } else if (existingTickets.length !== Number(order.qty || 0)) {
    throw new Error("La reserva de códigos quedó incompleta. Contacta soporte.");
  }

  await markLotteryReservationsAsCompleted(orderId);
  await reconcileCampaignCounters(order.rifa_id);

  return { ok: true };
}

async function getReservedCodeLabelsForOrder(orderId) {
  const { data: tickets, error } = await supabase
    .from("tickets")
    .select("combination, ticket_code, status")
    .eq("order_id", orderId)
    .in("status", ["reserved_installment", "active"])
    .order("ticket_code", { ascending: true });

  if (error) throw error;

  return (tickets || [])
    .map(ticket => String(ticket.combination || ticket.ticket_code || "").trim())
    .filter(Boolean);
}

function getReservedCodesNotice(order, codeLabels) {
  if (!Array.isArray(codeLabels) || codeLabels.length === 0) {
    return "Tu código quedó reservado.";
  }

  const isLottery = isLoteriaProvider(order?.rifas?.draw_provider);
  const label = isLottery
    ? (codeLabels.length === 1 ? "Número reservado" : "Números reservados")
    : (codeLabels.length === 1 ? "Código reservado" : "Códigos reservados");

  return `${label}: ${codeLabels.join(", ")}.`;
}

async function activateInstallmentOrder(orderId) {
  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("*, rifas(*)")
    .eq("id", orderId)
    .single();

  if (orderError) throw orderError;
  if (!order) throw new Error("Orden de cuotas no encontrada.");

  const { error: ticketUpdateError } = await supabase
    .from("tickets")
    .update({ status: "active" })
    .eq("order_id", orderId)
    .eq("status", "reserved_installment");

  if (ticketUpdateError) throw ticketUpdateError;

  const { count: activeCount, error: activeCountError } = await supabase
    .from("tickets")
    .select("id", { count: "exact", head: true })
    .eq("order_id", orderId)
    .eq("status", "active");

  if (activeCountError) throw activeCountError;

  if (Number(activeCount || 0) !== Number(order.qty || 0)) {
    throw new Error("No fue posible activar todos los códigos de la orden.");
  }

  await supabase
    .from("orders")
    .update({
      payment_status: "paid",
      total_paid: Number(order.subtotal || 0),
      balance_due: 0
    })
    .eq("id", orderId);

  await reconcileCampaignCounters(order.rifa_id);
  await sendOrderCouponsWhatsApp(orderId, true);
  await processReferralReward(orderId);

  return { ok: true };
}

async function ensurePendingPaymentForInstallment(installment) {
  const { data: existingPayment, error: existingPaymentError } = await supabase
    .from("payments")
    .select("*")
    .eq("installment_id", installment.id)
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existingPaymentError) throw existingPaymentError;
  if (existingPayment) return existingPayment;

  const externalReference = `cua_${Date.now()}_${String(installment.id).slice(0, 8)}`;

  const { data: payment, error: paymentError } = await supabase
    .from("payments")
    .insert({
      order_id: installment.order_id,
      installment_id: installment.id,
      provider: "wompi",
      external_reference: externalReference,
      amount: Number(installment.amount || 0),
      platform_fee: 0,
      status: "pending"
    })
    .select()
    .single();

  if (paymentError) throw paymentError;

  return payment;
}

async function processApprovedInstallmentPayment(payment) {
  const { data: installment, error: installmentError } = await supabase
    .from("installment_schedules")
    .select("*")
    .eq("id", payment.installment_id)
    .single();

  if (installmentError) throw installmentError;

  const { data: plan, error: planError } = await supabase
    .from("installment_plans")
    .select("*")
    .eq("id", installment.plan_id)
    .single();

  if (planError) throw planError;

  if (plan.status === "paid") {
    return { ok: true, completed: true, skipped: true };
  }

  const wasAlreadyApproved = installment.status === "approved";

  const paidAt = new Date().toISOString();

  if (!wasAlreadyApproved) {
    const { data: claimedInstallment, error: installmentUpdateError } = await supabase
      .from("installment_schedules")
      .update({
        status: "approved",
        paid_at: installment.paid_at || paidAt,
        updated_at: paidAt
      })
      .eq("id", installment.id)
      .neq("status", "approved")
      .select("id")
      .maybeSingle();

    if (installmentUpdateError) throw installmentUpdateError;

    if (!claimedInstallment) {
      return { ok: true, skipped: true, reason: "Cuota procesada por otra solicitud" };
    }
  }

  const { data: schedules, error: schedulesError } = await supabase
    .from("installment_schedules")
    .select("*")
    .eq("plan_id", plan.id)
    .order("installment_number", { ascending: true });

  if (schedulesError) throw schedulesError;

  const approvedSchedules = (schedules || []).filter(item => item.status === "approved");
  const amountPaid = approvedSchedules.reduce(
    (sum, item) => sum + Number(item.amount || 0),
    0
  );
  const balanceDue = Math.max(0, Number(plan.total_amount || 0) - amountPaid);
  const isFullyPaid = balanceDue === 0 && approvedSchedules.length === Number(plan.installment_count || 0);
  const planStatus = isFullyPaid ? "paid" : "active";

  const { error: planUpdateError } = await supabase
    .from("installment_plans")
    .update({
      status: planStatus,
      paid_installments: approvedSchedules.length,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      updated_at: paidAt,
      completed_at: isFullyPaid ? paidAt : null
    })
    .eq("id", plan.id);

  if (planUpdateError) throw planUpdateError;

  const { error: orderUpdateError } = await supabase
    .from("orders")
    .update({
      payment_status: isFullyPaid ? "paid" : "partially_paid",
      total_paid: amountPaid,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      commission: Math.round(amountPaid * 0.05)
    })
    .eq("id", plan.order_id);

  if (orderUpdateError) throw orderUpdateError;

  if (approvedSchedules.length === 1) {
    await reserveCodesForInstallmentOrder(plan.order_id);
  }

  if (isFullyPaid) {
    await activateInstallmentOrder(plan.order_id);
    return { ok: true, completed: true };
  }

  const nextInstallment = (schedules || []).find(item => item.status !== "approved");

  if (nextInstallment && !wasAlreadyApproved) {
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("*, buyers(*), rifas(*)")
      .eq("id", plan.order_id)
      .single();

    if (orderError) throw orderError;

    const reservedCodeLabels = await getReservedCodeLabelsForOrder(plan.order_id);
    const reservedCodesNotice = getReservedCodesNotice(order, reservedCodeLabels);

    const sendResult = await sendWhatsAppInstallmentTemplate({
      phone: order.buyers?.phone,
      buyerName: order.buyers?.full_name,
      campaignName: order.rifas?.title,
      installmentLabel: `Cuota ${nextInstallment.installment_number} de ${plan.installment_count}`,
      amount: nextInstallment.amount,
      dueDate: nextInstallment.due_date,
      paymentUrl: `${APP_BASE_URL}/cuotas/${plan.public_token}`,
      notice: approvedSchedules.length === 1
        ? `${reservedCodesNotice} Conserva al día las próximas cuotas.`
        : `${reservedCodesNotice} Tu pago fue aprobado. Esta es tu próxima cuota.`
    });

    if (sendResult.ok) {
      await supabase
        .from("orders")
        .update({ whatsapp_sent: true })
        .eq("id", plan.order_id);
    }
  }

  return { ok: true, completed: false };
}

async function releaseDefaultedInstallmentPlan(planId) {
  const { data: plan, error: planError } = await supabase
    .from("installment_plans")
    .select("*")
    .eq("id", planId)
    .single();

  if (planError) throw planError;
  if (!plan || ["paid", "defaulted", "cancelled"].includes(plan.status)) {
    return { ok: true, skipped: true };
  }

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("*, buyers(*), rifas(*)")
    .eq("id", plan.order_id)
    .single();

  if (orderError) throw orderError;

  const nowIso = new Date().toISOString();

  await supabase
    .from("tickets")
    .update({ status: "released" })
    .eq("order_id", plan.order_id)
    .eq("status", "reserved_installment");

  await supabase
    .from("lottery_number_reservations")
    .update({ status: "released" })
    .eq("order_id", plan.order_id)
    .in("status", ["reserved", "completed"]);

  await supabase
    .from("installment_schedules")
    .update({ status: "defaulted", updated_at: nowIso })
    .eq("plan_id", plan.id)
    .in("status", ["pending", "overdue"]);

  await supabase
    .from("installment_plans")
    .update({ status: "defaulted", defaulted_at: nowIso, updated_at: nowIso })
    .eq("id", plan.id);

  await supabase
    .from("orders")
    .update({ payment_status: "defaulted" })
    .eq("id", plan.order_id);

  const creditAmount = Number(plan.amount_paid || 0);

  if (creditAmount > 0) {
    const { error: creditError } = await supabase
      .from("customer_credits")
      .upsert({
        buyer_id: order.buyer_id,
        source_order_id: order.id,
        amount: creditAmount,
        available_amount: creditAmount,
        status: "available",
        reason: "Saldo a favor por plan de cuotas incumplido",
        updated_at: nowIso
      }, { onConflict: "source_order_id" });

    if (creditError) throw creditError;
  }

  await reconcileCampaignCounters(order.rifa_id);

  return { ok: true, released: true };
}

async function processInstallmentReminders() {
  const today = getTodayInBogota();

  const reminderLimit = new Date(today);
  reminderLimit.setDate(reminderLimit.getDate() + INSTALLMENT_REMINDER_DAYS);

  const { data: schedules, error: schedulesError } = await supabase
    .from("installment_schedules")
    .select("*")
    .in("status", ["pending", "overdue"])
    .lte("due_date", formatDateOnly(reminderLimit))
    .order("due_date", { ascending: true });

  if (schedulesError) throw schedulesError;

  const results = [];

  for (const installment of schedules || []) {
    const dueDate = parseLocalDate(installment.due_date);
    const graceDeadline = parseLocalDate(installment.grace_deadline);

    if (!dueDate || !graceDeadline) continue;

    if (today > graceDeadline) {
      results.push(await releaseDefaultedInstallmentPlan(installment.plan_id));
      continue;
    }

    const { data: plan, error: planError } = await supabase
      .from("installment_plans")
      .select("*")
      .eq("id", installment.plan_id)
      .single();

    if (planError) throw planError;
    if (!plan || plan.status !== "active") continue;

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("*, buyers(*), rifas(*)")
      .eq("id", plan.order_id)
      .single();

    if (orderError) throw orderError;

    const isOverdue = today > dueDate;
    const alreadySent = isOverdue
      ? installment.grace_warning_sent_at
      : installment.reminder_sent_at;

    if (alreadySent) continue;

    const reservedCodeLabels = await getReservedCodeLabelsForOrder(plan.order_id);
    const reservedCodesNotice = getReservedCodesNotice(order, reservedCodeLabels);

    const sendResult = await sendWhatsAppInstallmentTemplate({
      phone: order.buyers?.phone,
      buyerName: order.buyers?.full_name,
      campaignName: order.rifas?.title,
      installmentLabel: `Cuota ${installment.installment_number} de ${plan.installment_count}`,
      amount: installment.amount,
      dueDate: installment.due_date,
      paymentUrl: `${APP_BASE_URL}/cuotas/${plan.public_token}`,
      notice: isOverdue
        ? `${reservedCodesNotice} La cuota está vencida. Tienes plazo hasta ${installment.grace_deadline}; después se liberará.`
        : `${reservedCodesNotice} Recuerda realizar el pago dentro del plazo indicado.`
    });

    if (sendResult.ok) {
      await supabase
        .from("orders")
        .update({ whatsapp_sent: true })
        .eq("id", plan.order_id);

      await supabase
        .from("installment_schedules")
        .update(isOverdue
          ? { status: "overdue", grace_warning_sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }
          : { reminder_sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }
        )
        .eq("id", installment.id);
    }

    results.push({ installmentId: installment.id, sent: sendResult.ok, overdue: isOverdue });
  }

  return results;
}

async function reconcileCampaignCounters(rifaId) {
  const { count: soldCount, error: soldCountError } = await supabase
    .from("tickets")
    .select("id", { count: "exact", head: true })
    .eq("rifa_id", rifaId)
    .eq("status", "active");

  if (soldCountError) throw soldCountError;

  const { count: reservedCount, error: reservedCountError } = await supabase
    .from("tickets")
    .select("id", { count: "exact", head: true })
    .eq("rifa_id", rifaId)
    .eq("status", "reserved_installment");

  if (reservedCountError) throw reservedCountError;

  const { data: campaign, error: campaignError } = await supabase
    .from("rifas")
    .select("id, max_tickets")
    .eq("id", rifaId)
    .single();

  if (campaignError) throw campaignError;

  const soldTickets = Number(soldCount || 0);
  const reservedTickets = Number(reservedCount || 0);
  const availableTickets = Math.max(
    0,
    Number(campaign.max_tickets || 0) - soldTickets - reservedTickets
  );

  const { error: updateError } = await supabase
    .from("rifas")
    .update({
      sold_tickets: soldTickets,
      available_tickets: availableTickets
    })
    .eq("id", rifaId);

  if (updateError) throw updateError;

  return {
    soldTickets,
    reservedTickets,
    availableTickets
  };
}

async function fetchAllSupabaseRows(buildQuery, pageSize = 1000) {
  let rows = [];
  let from = 0;

  while (true) {
    const { data, error } = await buildQuery(from, from + pageSize - 1);

    if (error) throw error;

    rows = rows.concat(data || []);

    if (!data || data.length < pageSize) {
      break;
    }

    from += pageSize;
  }

  return rows;
}

function chunkArray(items, size = 100) {
  const chunks = [];

  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }

  return chunks;
}

app.get("/", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>

  <title>CampaClick | Campañas promocionales con códigos automáticos</title>

  <meta name="description" content="CampaClick es una plataforma para crear y participar en campañas promocionales con códigos asignados automáticamente después del pago aprobado.">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="https://www.promoclaras.com/">

  <meta property="og:title" content="CampaClick | Campañas promocionales">
  <meta property="og:description" content="Participa en campañas promocionales con códigos asignados automáticamente después del pago aprobado.">
  <meta property="og:url" content="https://www.promoclaras.com/">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="CampaClick">
  <meta property="og:image" content="https://www.promoclaras.com/campaclick-share.jpg">

  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="CampaClick | Campañas promocionales">
  <meta name="twitter:description" content="Códigos promocionales asignados automáticamente después del pago aprobado.">
  <meta name="twitter:image" content="https://www.promoclaras.com/campaclick-share.jpg">

      <style>
        * {
          box-sizing: border-box;
        }

        body {
          margin: 0;
          min-height: 100vh;
          font-family: Arial, sans-serif;
          color: white;
          background:
            radial-gradient(circle at 15% 15%, rgba(59,130,246,.55), transparent 30%),
            radial-gradient(circle at 85% 20%, rgba(168,85,247,.45), transparent 28%),
            radial-gradient(circle at 50% 90%, rgba(34,197,94,.22), transparent 32%),
            linear-gradient(135deg, #020617, #0f172a 45%, #111827);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 24px;
          overflow-x: hidden;
        }

        body::before {
          content: "";
          position: fixed;
          inset: 0;
          background:
            linear-gradient(120deg, rgba(255,255,255,.08), transparent 35%),
            radial-gradient(circle at 50% 50%, rgba(255,255,255,.08), transparent 35%);
          pointer-events: none;
        }

        .shell {
          width: 100%;
          max-width: 1060px;
          position: relative;
          z-index: 1;
        }

        .glass-main {
          background: rgba(255, 255, 255, 0.12);
          backdrop-filter: blur(22px);
          -webkit-backdrop-filter: blur(22px);
          border: 1px solid rgba(255, 255, 255, 0.28);
          border-radius: 30px;
          box-shadow:
            0 30px 90px rgba(0,0,0,.36),
            inset 0 1px 0 rgba(255,255,255,.25);
          overflow: hidden;
        }

        .hero {
          padding: 54px 34px 34px;
          text-align: center;
          background:
            linear-gradient(135deg, rgba(37,99,235,.42), rgba(124,58,237,.26)),
            rgba(255,255,255,.06);
          border-bottom: 1px solid rgba(255,255,255,.18);
        }

        .brand {
          width: 82px;
          height: 82px;
          margin: 0 auto 18px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 26px;
          background: rgba(255, 255, 255, 0.16);
          backdrop-filter: blur(14px);
          -webkit-backdrop-filter: blur(14px);
          border: 1px solid rgba(255,255,255,.32);
          box-shadow:
            0 16px 40px rgba(0,0,0,.20),
            inset 0 1px 0 rgba(255,255,255,.35);
          font-size: 38px;
        }

        h1 {
          margin: 0;
          font-size: 52px;
          font-weight: 900;
          letter-spacing: .4px;
          text-shadow: 0 8px 26px rgba(0,0,0,.24);
        }

        .subtitle {
          margin: 16px auto 0;
          max-width: 760px;
          color: rgba(255,255,255,.86);
          font-size: 18px;
          line-height: 1.55;
        }

        .content {
          padding: 30px 34px 36px;
        }

        .notice {
          background: rgba(255,255,255,.12);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          border: 1px solid rgba(255,255,255,.24);
          color: rgba(255,255,255,.90);
          padding: 17px;
          border-radius: 22px;
          line-height: 1.5;
          margin-bottom: 22px;
          text-align: center;
          box-shadow: inset 0 1px 0 rgba(255,255,255,.22);
        }

        .grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 16px;
        }

        .action {
          position: relative;
          overflow: hidden;
          display: block;
          padding: 24px 18px;
          border-radius: 24px;
          text-decoration: none;
          color: white;
          font-weight: 800;
          text-align: center;
          background: rgba(255,255,255,.12);
          backdrop-filter: blur(18px);
          -webkit-backdrop-filter: blur(18px);
          border: 1px solid rgba(255,255,255,.26);
          box-shadow:
            0 18px 40px rgba(0,0,0,.22),
            inset 0 1px 0 rgba(255,255,255,.24);
          transition: transform .22s ease, opacity .22s ease, box-shadow .22s ease;
        }

        .action::before {
          content: "";
          position: absolute;
          inset: 0;
          background: linear-gradient(135deg, rgba(255,255,255,.24), transparent 42%);
          opacity: .7;
          pointer-events: none;
        }

        .action:hover {
          transform: translateY(-4px) scale(1.01);
          opacity: .96;
          box-shadow:
            0 24px 54px rgba(0,0,0,.30),
            inset 0 1px 0 rgba(255,255,255,.28);
        }

        .action span,
        .action small {
          position: relative;
          z-index: 1;
        }

        .action span {
          display: block;
          font-size: 21px;
          margin-bottom: 7px;
          text-shadow: 0 4px 14px rgba(0,0,0,.20);
        }

        .action small {
          display: block;
          font-size: 13px;
          font-weight: 500;
          opacity: .88;
          line-height: 1.4;
        }

        .blue {
          background:
            linear-gradient(135deg, rgba(37,99,235,.72), rgba(29,78,216,.52)),
            rgba(255,255,255,.12);
        }

        .green {
          background:
            linear-gradient(135deg, rgba(22,163,74,.72), rgba(21,128,61,.52)),
            rgba(255,255,255,.12);
        }

        .dark {
          background:
            linear-gradient(135deg, rgba(15,23,42,.84), rgba(2,6,23,.70)),
            rgba(255,255,255,.10);
        }

        .purple {
          background:
            linear-gradient(135deg, rgba(124,58,237,.78), rgba(91,33,182,.56)),
            rgba(255,255,255,.12);
        }

        .admin-wide {
          grid-column: 1 / -1;
          max-width: 540px;
          width: 100%;
          margin: 0 auto;
        }

        .footer {
          margin-top: 24px;
          text-align: center;
          color: rgba(255,255,255,.68);
          font-size: 13px;
          line-height: 1.5;
        }

        @media (max-width: 720px) {
          body {
            padding: 14px;
            align-items: flex-start;
          }

          .hero {
            padding: 42px 22px 26px;
          }

          h1 {
            font-size: 38px;
          }

          .subtitle {
            font-size: 15px;
          }

          .content {
            padding: 22px;
          }

          .grid {
            grid-template-columns: 1fr;
          }

          .admin-wide {
            max-width: 100%;
          }
        }
      </style>
    </head>

    <body>
      <main class="shell">
        <section class="glass-main">
          <div class="hero">
            <div class="brand">🎯</div>

            <h1>CampaClick</h1>

            <p class="subtitle">
              Plataforma moderna para crear, administrar y consultar campañas promocionales
              con asignación automática de códigos después del pago aprobado.
            </p>
          </div>

          <section class="content">
            <div class="notice">
              Consulta tus códigos promocionales, explora campañas activas o ingresa como organizador.
            </div>

            <div class="grid">
              <a class="action blue" href="/consultar">
                <span>Consultar mis códigos</span>
                <small>Revisa tus órdenes y códigos promocionales asignados.</small>
              </a>

              <a class="action blue" href="/campanas">
                <span>Ver campañas activas</span>
                <small>Explora las campañas disponibles para participar.</small>
              </a>

              <a class="action green" href="/organizers/login">
                <span>Ingreso organizador</span>
                <small>Administra tus campañas, ventas y resultados.</small>
              </a>

              <a class="action dark" href="/organizers/register">
                <span>Crear cuenta</span>
                <small>Registra tu perfil para solicitar verificación.</small>
              </a>

              ${req.session?.isAdmin ? `
                <a class="action purple admin-wide" href="/admin/resultados">
                  <span>Panel administrador</span>
                  <small>Sesión administrativa autenticada.</small>
                </a>
              ` : ""}
            </div>

            <div class="footer">
             © CampaClick — Plataforma de campañas promocionales<br/>
             Los códigos se asignan automáticamente después del pago aprobado.<br/><br/>

<a href="/terminos-y-condiciones" style="color:rgba(255,255,255,.82);font-weight:bold;text-decoration:none;">
  Términos y condiciones
</a>
&nbsp;|&nbsp;
<a href="/politica-privacidad" style="color:rgba(255,255,255,.82);font-weight:bold;text-decoration:none;">
  Política de privacidad
</a>
&nbsp;|&nbsp;
<a href="/politica-cookies" style="color:rgba(255,255,255,.82);font-weight:bold;text-decoration:none;">
  Cookies
</a>
&nbsp;|&nbsp;
<a href="/politica-campanas" style="color:rgba(255,255,255,.82);font-weight:bold;text-decoration:none;">
  Política de campañas
</a>
            </div>
          </section>
        </section>
      </main>
    </body>
    </html>
  `);
});

app.get("/health", async (req, res) => {
  try {
    const { error } = await supabase
      .from("profiles")
      .select("id")
      .limit(1);

    if (error) throw error;

    return res.json({
      ok: true,
      app: "PROMOCLARAS V2",
      status: "healthy"
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      app: "PROMOCLARAS V2",
      error: error.message
    });
  }
});

app.post(
  "/organizers/phone-verification/send",
  phoneOtpSendLimiter,
  async (req, res) => {
    try {
      const normalizedPhone = normalizeColombianMobilePhone(req.body?.phone);

      if (!normalizedPhone) {
        return res.status(400).json({
          ok: false,
          message: "Escribe un celular colombiano válido de 10 dígitos."
        });
      }

      const recentWindow = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const { count: recentCount, error: recentCountError } = await supabase
        .from("phone_verification_challenges")
        .select("id", { count: "exact", head: true })
        .eq("phone_e164", normalizedPhone.e164)
        .eq("purpose", PHONE_OTP_PURPOSE)
        .gte("created_at", recentWindow);

      if (recentCountError) throw recentCountError;

      if (Number(recentCount || 0) >= 5) {
        return res.status(429).json({
          ok: false,
          message: "Se alcanzó el límite de códigos para este número. Espera 15 minutos."
        });
      }

      const { data: latestChallenge, error: latestChallengeError } = await supabase
        .from("phone_verification_challenges")
        .select("created_at")
        .eq("phone_e164", normalizedPhone.e164)
        .eq("purpose", PHONE_OTP_PURPOSE)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestChallengeError) throw latestChallengeError;

      if (latestChallenge?.created_at) {
        const elapsedSeconds = Math.floor(
          (Date.now() - new Date(latestChallenge.created_at).getTime()) / 1000
        );

        if (elapsedSeconds < PHONE_OTP_RESEND_SECONDS) {
          return res.status(429).json({
            ok: false,
            message: `Espera ${PHONE_OTP_RESEND_SECONDS - elapsedSeconds} segundos para solicitar otro código.`
          });
        }
      }

      const challengeId = crypto.randomUUID();
      const code = generatePhoneOtp();
      const expiresAt = new Date(
        Date.now() + PHONE_OTP_TTL_MINUTES * 60 * 1000
      ).toISOString();
      const codeHash = hashPhoneOtp({
        challengeId,
        phoneE164: normalizedPhone.e164,
        code,
        secret: OTP_HASH_SECRET
      });

      const { error: insertError } = await supabase
        .from("phone_verification_challenges")
        .insert({
          id: challengeId,
          phone_e164: normalizedPhone.e164,
          purpose: PHONE_OTP_PURPOSE,
          code_hash: codeHash,
          expires_at: expiresAt
        });

      if (insertError) throw insertError;

      const sendResult = await sendWhatsAppAuthenticationCode(
        normalizedPhone.national,
        code
      );

      if (!sendResult.ok) {
        await supabase
          .from("phone_verification_challenges")
          .update({ consumed_at: new Date().toISOString() })
          .eq("id", challengeId);

        console.error(
          "No fue posible entregar el OTP mediante la plantilla de WhatsApp:",
          sendResult.status || sendResult.reason || "respuesta desconocida"
        );

        return res.status(502).json({
          ok: false,
          message: "No fue posible enviar el código por WhatsApp. Intenta nuevamente más tarde."
        });
      }

      const { error: deliveryUpdateError } = await supabase
        .from("phone_verification_challenges")
        .update({ delivery_message_id: sendResult.messageId })
        .eq("id", challengeId);

      if (deliveryUpdateError) {
        console.error("No fue posible guardar el identificador de entrega del OTP:", deliveryUpdateError);
      }

      req.session.phoneVerificationChallengeId = challengeId;
      req.session.phoneVerificationPhone = normalizedPhone.e164;
      delete req.session.verifiedOrganizerPhone;
      delete req.session.verifiedOrganizerPhoneAt;

      return res.json({
        ok: true,
        phone: normalizedPhone.display,
        expiresInMinutes: PHONE_OTP_TTL_MINUTES
      });
    } catch (error) {
      const incidentId = crypto.randomBytes(6).toString("hex");
      console.error(`[${incidentId}] Error enviando verificación de teléfono:`, error);
      return res.status(500).json({
        ok: false,
        message: `No fue posible iniciar la verificación. Código: ${incidentId}`
      });
    }
  }
);

app.post(
  "/organizers/phone-verification/verify",
  phoneOtpVerifyLimiter,
  async (req, res) => {
    try {
      const normalizedPhone = normalizeColombianMobilePhone(req.body?.phone);
      const code = String(req.body?.code || "").replace(/\D/g, "");
      const challengeId = String(
        req.session?.phoneVerificationChallengeId || ""
      );

      if (!normalizedPhone || !/^\d{6}$/.test(code) || !challengeId) {
        return res.status(400).json({
          ok: false,
          message: "El código o el teléfono no son válidos. Solicita un código nuevo."
        });
      }

      if (req.session.phoneVerificationPhone !== normalizedPhone.e164) {
        return res.status(400).json({
          ok: false,
          message: "El código fue solicitado para un teléfono diferente."
        });
      }

      const { data: challenge, error: challengeError } = await supabase
        .from("phone_verification_challenges")
        .select("*")
        .eq("id", challengeId)
        .eq("phone_e164", normalizedPhone.e164)
        .eq("purpose", PHONE_OTP_PURPOSE)
        .maybeSingle();

      if (challengeError) throw challengeError;

      if (!challenge || challenge.consumed_at) {
        return res.status(400).json({
          ok: false,
          message: "Este código ya no está disponible. Solicita uno nuevo."
        });
      }

      if (new Date(challenge.expires_at).getTime() <= Date.now()) {
        await supabase
          .from("phone_verification_challenges")
          .update({ consumed_at: new Date().toISOString() })
          .eq("id", challenge.id);

        return res.status(400).json({
          ok: false,
          message: "El código venció. Solicita uno nuevo."
        });
      }

      const nextAttempts = Number(challenge.attempts || 0) + 1;

      if (nextAttempts > PHONE_OTP_MAX_ATTEMPTS) {
        return res.status(429).json({
          ok: false,
          message: "Se agotaron los intentos permitidos. Solicita un código nuevo."
        });
      }

      const matches = verifyPhoneOtpHash({
        challengeId: challenge.id,
        phoneE164: challenge.phone_e164,
        code,
        secret: OTP_HASH_SECRET,
        expectedHash: challenge.code_hash
      });

      const challengeUpdate = {
        attempts: nextAttempts
      };

      if (matches || nextAttempts >= PHONE_OTP_MAX_ATTEMPTS) {
        challengeUpdate.consumed_at = new Date().toISOString();
      }

      const { data: updatedChallenge, error: updateError } = await supabase
        .from("phone_verification_challenges")
        .update(challengeUpdate)
        .eq("id", challenge.id)
        .eq("attempts", challenge.attempts)
        .select("id")
        .maybeSingle();

      if (updateError) throw updateError;

      if (!updatedChallenge) {
        return res.status(409).json({
          ok: false,
          message: "La verificación cambió mientras se procesaba. Intenta nuevamente."
        });
      }

      if (!matches) {
        const remaining = PHONE_OTP_MAX_ATTEMPTS - nextAttempts;
        return res.status(400).json({
          ok: false,
          message: remaining > 0
            ? `Código incorrecto. Quedan ${remaining} intentos.`
            : "Código incorrecto. Solicita un código nuevo."
        });
      }

      req.session.verifiedOrganizerPhone = normalizedPhone.e164;
      req.session.verifiedOrganizerPhoneAt = Date.now();
      delete req.session.phoneVerificationChallengeId;
      delete req.session.phoneVerificationPhone;

      return res.json({
        ok: true,
        phoneNational: normalizedPhone.national,
        message: "Teléfono verificado correctamente."
      });
    } catch (error) {
      const incidentId = crypto.randomBytes(6).toString("hex");
      console.error(`[${incidentId}] Error validando el teléfono:`, error);
      return res.status(500).json({
        ok: false,
        message: `No fue posible validar el código. Código: ${incidentId}`
      });
    }
  }
);

app.get("/organizers/register", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Registro organizador - CampaClick</title>

      <style>
        * {
          box-sizing: border-box;
        }

        body {
          margin: 0;
          min-height: 100vh;
          font-family: Arial, sans-serif;
          color: white;
          background:
            radial-gradient(circle at 15% 15%, rgba(59,130,246,.50), transparent 30%),
            radial-gradient(circle at 85% 20%, rgba(168,85,247,.42), transparent 30%),
            radial-gradient(circle at 50% 90%, rgba(34,197,94,.20), transparent 32%),
            linear-gradient(135deg, #020617, #0f172a 45%, #111827);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 24px;
        }

        body::before {
          content: "";
          position: fixed;
          inset: 0;
          background:
            linear-gradient(120deg, rgba(255,255,255,.08), transparent 36%),
            radial-gradient(circle at 50% 50%, rgba(255,255,255,.08), transparent 35%);
          pointer-events: none;
        }

        .card {
          width: 100%;
          max-width: 560px;
          position: relative;
          z-index: 1;
          background: rgba(255,255,255,.13);
          backdrop-filter: blur(24px);
          -webkit-backdrop-filter: blur(24px);
          border: 1px solid rgba(255,255,255,.28);
          border-radius: 30px;
          padding: 34px;
          box-shadow:
            0 30px 90px rgba(0,0,0,.36),
            inset 0 1px 0 rgba(255,255,255,.25);
        }

        .brand {
          width: 72px;
          height: 72px;
          margin: 0 auto 18px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 24px;
          background: rgba(255,255,255,.16);
          border: 1px solid rgba(255,255,255,.32);
          box-shadow:
            0 16px 40px rgba(0,0,0,.22),
            inset 0 1px 0 rgba(255,255,255,.35);
          font-size: 34px;
        }

        h1 {
          margin: 0;
          text-align: center;
          font-size: 34px;
          font-weight: 900;
          letter-spacing: .2px;
          text-shadow: 0 8px 24px rgba(0,0,0,.24);
        }

        .subtitle {
          margin: 12px auto 26px;
          text-align: center;
          color: rgba(255,255,255,.78);
          line-height: 1.5;
          font-size: 15px;
        }

        label {
          display: block;
          margin-bottom: 7px;
          color: rgba(255,255,255,.88);
          font-weight: 700;
          font-size: 14px;
        }

        .field {
          margin-bottom: 16px;
        }

        input {
          width: 100%;
          padding: 15px 16px;
          border-radius: 16px;
          border: 1px solid rgba(255,255,255,.25);
          background: rgba(255,255,255,.13);
          color: white;
          outline: none;
          font-size: 15px;
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          box-shadow: inset 0 1px 0 rgba(255,255,255,.18);
          transition: border .2s ease, background .2s ease, box-shadow .2s ease;
        }

        input::placeholder {
          color: rgba(255,255,255,.48);
        }

        input:focus {
          border: 1px solid rgba(96,165,250,.8);
          background: rgba(255,255,255,.18);
          box-shadow:
            0 0 0 4px rgba(37,99,235,.22),
            inset 0 1px 0 rgba(255,255,255,.22);
        }

        button {
          width: 100%;
          margin-top: 6px;
          padding: 16px;
          border: none;
          border-radius: 18px;
          background:
            linear-gradient(135deg, rgba(37,99,235,.95), rgba(124,58,237,.88));
          color: white;
          font-size: 17px;
          font-weight: 900;
          cursor: pointer;
          box-shadow: 0 18px 40px rgba(37,99,235,.28);
          transition: transform .2s ease, opacity .2s ease, box-shadow .2s ease;
        }

        button:hover {
          transform: translateY(-2px);
          opacity: .94;
          box-shadow: 0 24px 54px rgba(37,99,235,.34);
        }

        .login-link {
          margin-top: 18px;
          text-align: center;
        }

        .login-link a {
          color: white;
          font-weight: 800;
          text-decoration: none;
          padding: 11px 14px;
          display: inline-block;
          border-radius: 14px;
          background: rgba(255,255,255,.11);
          border: 1px solid rgba(255,255,255,.22);
          transition: opacity .2s ease, transform .2s ease;
        }

        .login-link a:hover {
          opacity: .88;
          transform: translateY(-1px);
        }

        .back {
          margin-top: 14px;
          text-align: center;
        }

        .back a {
          color: rgba(255,255,255,.72);
          text-decoration: none;
          font-size: 13px;
        }

        @media (max-width: 640px) {
          body {
            padding: 14px;
            align-items: flex-start;
          }

          .card {
            padding: 26px 22px;
            border-radius: 26px;
          }

          h1 {
            font-size: 29px;
          }
        }
      </style>
    </head>

    <body>
      <main class="card">
        <div class="brand">🎯</div>

        <h1>Crear cuenta de organizador</h1>

        <p class="subtitle">
          Registra tu perfil para crear campañas promocionales, solicitar verificación
          y administrar tus ventas desde CampaClick.
        </p>

        <form method="POST" action="/organizers/register">
          <div class="field">
            <label>Nombre completo</label>
            <input
              type="text"
              name="full_name"
              required
              placeholder="Ej: Juan Pérez"
            >
          </div>

          <div class="field">
            <label>Correo electrónico</label>
            <input
              type="email"
              name="email"
              required
              placeholder="Ej: correo@ejemplo.com"
            >
          </div>

          <div class="field">
            <label>Teléfono</label>
            <input
              type="tel"
              id="organizerPhone"
              name="phone"
              required
              inputmode="numeric"
              autocomplete="tel"
              maxlength="16"
              placeholder="Ej: 3001234567"
            >
            <button type="button" id="sendPhoneCode" style="margin-top:10px;background:linear-gradient(135deg,#059669,#2563eb);">
              Enviar código por WhatsApp
            </button>
            <div id="phoneVerificationPanel" style="display:none;margin-top:12px;padding:14px;border:1px solid rgba(255,255,255,.24);border-radius:16px;background:rgba(255,255,255,.08);">
              <label for="phoneVerificationCode">Código de 6 dígitos</label>
              <input
                type="text"
                id="phoneVerificationCode"
                inputmode="numeric"
                autocomplete="one-time-code"
                maxlength="6"
                placeholder="123456"
              >
              <button type="button" id="verifyPhoneCode" style="margin-top:10px;background:linear-gradient(135deg,#7c3aed,#2563eb);">
                Verificar teléfono
              </button>
            </div>
            <div id="phoneVerificationStatus" aria-live="polite" style="display:none;margin-top:10px;padding:11px 12px;border-radius:12px;font-size:14px;font-weight:800;line-height:1.4;"></div>
          </div>

          <div class="field">
            <label>Contraseña</label>
            <input
              type="password"
              name="password"
              required
              placeholder="Crea una contraseña segura"
            >
          </div>

          <div style="margin:18px 0;padding:14px;border:1px solid rgba(255,255,255,.22);border-radius:14px;background:rgba(255,255,255,.08);">
            <label style="display:flex;gap:10px;align-items:flex-start;line-height:1.45;">
              <input
                type="checkbox"
                name="privacy_authorization_accepted"
                value="true"
                required
                style="width:auto;margin-top:4px;"
              >
              <span>
                Autorizo el tratamiento de mis datos para crear y administrar mi cuenta,
                verificar mi identidad y gestionar campañas. He leído la
                <a href="/politica-privacidad" target="_blank" rel="noopener noreferrer" style="color:white;font-weight:800;">
                  política de privacidad
                </a>.
              </span>
            </label>
          </div>

          <button type="submit" id="createOrganizerAccount" disabled style="opacity:.55;cursor:not-allowed;">
            Crear cuenta
          </button>
        </form>

        <div class="login-link">
          <a href="/organizers/login">Ya tengo cuenta</a>
        </div>

        <div class="back">
          <a href="/">Volver al inicio</a>
        </div>
      </main>
      <script>
        (() => {
          const form = document.querySelector('form[action="/organizers/register"]');
          const phoneInput = document.getElementById("organizerPhone");
          const sendButton = document.getElementById("sendPhoneCode");
          const verificationPanel = document.getElementById("phoneVerificationPanel");
          const codeInput = document.getElementById("phoneVerificationCode");
          const verifyButton = document.getElementById("verifyPhoneCode");
          const statusBox = document.getElementById("phoneVerificationStatus");
          const submitButton = document.getElementById("createOrganizerAccount");
          let verifiedPhone = "";

          const csrfToken = () => String(
            form?.querySelector('input[name="_csrf"]')?.value || ""
          );

          const nationalPhone = value => {
            let digits = String(value || "").replace(/\\D/g, "");
            if (digits.length === 12 && digits.startsWith("57")) digits = digits.slice(2);
            return digits;
          };

          const showStatus = (message, success = false) => {
            statusBox.textContent = message;
            statusBox.style.display = "block";
            statusBox.style.background = success
              ? "rgba(34,197,94,.18)"
              : "rgba(239,68,68,.18)";
            statusBox.style.border = success
              ? "1px solid rgba(134,239,172,.42)"
              : "1px solid rgba(252,165,165,.42)";
            statusBox.style.color = success ? "#dcfce7" : "#fee2e2";
          };

          const setVerified = phone => {
            verifiedPhone = phone;
            phoneInput.value = phone;
            submitButton.disabled = false;
            submitButton.style.opacity = "1";
            submitButton.style.cursor = "pointer";
            sendButton.textContent = "Enviar un código nuevo";
            showStatus("Teléfono verificado. Ya puedes crear la cuenta.", true);
          };

          phoneInput.addEventListener("input", () => {
            if (verifiedPhone && nationalPhone(phoneInput.value) !== verifiedPhone) {
              verifiedPhone = "";
              submitButton.disabled = true;
              submitButton.style.opacity = ".55";
              submitButton.style.cursor = "not-allowed";
              showStatus("El número cambió. Debes verificarlo nuevamente.");
            }
          });

          sendButton.addEventListener("click", async () => {
            sendButton.disabled = true;
            const originalText = sendButton.textContent;
            sendButton.textContent = "Enviando…";

            try {
              const response = await fetch("/organizers/phone-verification/send", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "x-csrf-token": csrfToken()
                },
                body: JSON.stringify({ phone: phoneInput.value })
              });
              const result = await response.json();

              if (!response.ok || !result.ok) {
                throw new Error(result.message || "No fue posible enviar el código.");
              }

              verifiedPhone = "";
              submitButton.disabled = true;
              submitButton.style.opacity = ".55";
              verificationPanel.style.display = "block";
              codeInput.value = "";
              codeInput.focus();
              showStatus(
                "Código enviado a " + result.phone + ". Vence en " + result.expiresInMinutes + " minutos.",
                true
              );
            } catch (error) {
              showStatus(error.message || "No fue posible enviar el código.");
            } finally {
              sendButton.disabled = false;
              sendButton.textContent = originalText;
            }
          });

          verifyButton.addEventListener("click", async () => {
            verifyButton.disabled = true;
            const originalText = verifyButton.textContent;
            verifyButton.textContent = "Verificando…";

            try {
              const response = await fetch("/organizers/phone-verification/verify", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "x-csrf-token": csrfToken()
                },
                body: JSON.stringify({
                  phone: phoneInput.value,
                  code: codeInput.value
                })
              });
              const result = await response.json();

              if (!response.ok || !result.ok) {
                throw new Error(result.message || "Código incorrecto.");
              }

              setVerified(result.phoneNational);
              verificationPanel.style.display = "none";
            } catch (error) {
              showStatus(error.message || "No fue posible verificar el código.");
            } finally {
              verifyButton.disabled = false;
              verifyButton.textContent = originalText;
            }
          });

          form.addEventListener("submit", event => {
            if (!verifiedPhone || nationalPhone(phoneInput.value) !== verifiedPhone) {
              event.preventDefault();
              showStatus("Verifica primero el teléfono por WhatsApp.");
            }
          });
        })();
      </script>
    </body>
    </html>
  `);
});

app.post("/organizers/register", organizerRegistrationLimiter, async (req, res) => {
  try {
    const fullName = String(req.body.full_name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const phone = String(req.body.phone || "").trim();
    const normalizedPhone = normalizeColombianMobilePhone(phone);
    const password = String(req.body.password || "").trim();
    const privacyAuthorizationAccepted =
      req.body.privacy_authorization_accepted === "true";

    if (!fullName || !email || !phone || !password) {
      return res.status(400).send("Faltan campos obligatorios");
    }

    if (!normalizedPhone) {
      return res.status(400).send(
        "El teléfono debe ser un celular colombiano válido de 10 dígitos."
      );
    }

    const verifiedPhoneAt = Number(req.session?.verifiedOrganizerPhoneAt || 0);
    const validPhoneVerification =
      req.session?.verifiedOrganizerPhone === normalizedPhone.e164 &&
      verifiedPhoneAt > 0 &&
      Date.now() - verifiedPhoneAt <= PHONE_OTP_SESSION_TTL_MS;

    if (!validPhoneVerification) {
      return res.status(400).send(
        "Debes verificar este teléfono mediante el código enviado por WhatsApp antes de crear la cuenta."
      );
    }

    if (!privacyAuthorizationAccepted) {
      return res.status(400).send(
        "Debes autorizar el tratamiento de datos para crear la cuenta."
      );
    }

    if (!isValidEmailAddress(email)) {
      return res.status(400).send("El correo electrónico no es válido.");
    }

    if (
      password.length < 12 ||
      !/[a-z]/.test(password) ||
      !/[A-Z]/.test(password) ||
      !/\d/.test(password)
    ) {
      return res.status(400).send(
        "La contraseña debe tener al menos 12 caracteres, una mayúscula, una minúscula y un número."
      );
    }

    const { data: existingOrganizer, error: existingError } = await supabase
      .from("organizers")
      .select("id")
      .eq("email", email)
      .maybeSingle();

    if (existingError) throw existingError;

    if (existingOrganizer) {
      return res.status(400).send("Ya existe un organizador con ese correo");
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .insert({})
      .select()
      .single();

    if (profileError) throw profileError;

    const passwordHash = await bcrypt.hash(password, 12);

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .insert({
        profile_id: profile.id,
        full_name: fullName,
        email,
        phone: normalizedPhone.national,
        phone_verified_at: new Date(verifiedPhoneAt).toISOString(),
        password: passwordHash,
        verification_status: "pending"
      })
      .select()
      .single();

    if (organizerError) throw organizerError;

    await recordLegalConsent({
      req,
      actorType: "organizer",
      actorId: organizer.id,
      source: "organizer_registration",
      purposes: [
        "crear_y_administrar_cuenta",
        "verificar_identidad",
        "gestionar_campanas",
        "seguridad_y_prevencion_de_fraude"
      ]
    });

    delete req.session.verifiedOrganizerPhone;
    delete req.session.verifiedOrganizerPhoneAt;

    return res.redirect(`/organizers/login?registered=1&email=${encodeURIComponent(organizer.email)}`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/organizers/login", (req, res) => {
  const email = String(req.query.email || "").trim();
  const registered = req.query.registered === "1";

  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Ingreso organizador - CampaClick</title>

      <style>
        * {
          box-sizing: border-box;
        }

        body {
          margin: 0;
          min-height: 100vh;
          font-family: Arial, sans-serif;
          color: white;
          background:
            radial-gradient(circle at 15% 15%, rgba(37,99,235,.55), transparent 32%),
            radial-gradient(circle at 85% 20%, rgba(124,58,237,.45), transparent 34%),
            radial-gradient(circle at 50% 88%, rgba(22,163,74,.24), transparent 34%),
            linear-gradient(135deg, #020617, #0f172a 45%, #111827);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 24px;
          overflow-x: hidden;
        }

        body::before {
          content: "";
          position: fixed;
          inset: 0;
          background:
            linear-gradient(120deg, rgba(255,255,255,.10), transparent 38%),
            radial-gradient(circle at 50% 50%, rgba(255,255,255,.07), transparent 36%);
          pointer-events: none;
        }

        .login-card {
          position: relative;
          z-index: 1;
          width: 100%;
          max-width: 560px;
          background: rgba(255,255,255,.13);
          backdrop-filter: blur(24px);
          -webkit-backdrop-filter: blur(24px);
          border: 1px solid rgba(255,255,255,.28);
          border-radius: 30px;
          padding: 36px;
          box-shadow:
            0 30px 90px rgba(0,0,0,.36),
            inset 0 1px 0 rgba(255,255,255,.25);
        }

        .brand {
          width: 72px;
          height: 72px;
          margin: 0 auto 18px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 24px;
          background: rgba(255,255,255,.16);
          border: 1px solid rgba(255,255,255,.32);
          box-shadow:
            0 16px 40px rgba(0,0,0,.22),
            inset 0 1px 0 rgba(255,255,255,.35);
          font-size: 34px;
        }

        h1 {
          margin: 0;
          text-align: center;
          font-size: 36px;
          font-weight: 900;
          letter-spacing: .2px;
          text-shadow: 0 8px 24px rgba(0,0,0,.24);
        }

        .subtitle {
          margin: 12px auto 26px;
          text-align: center;
          color: rgba(255,255,255,.78);
          line-height: 1.5;
          font-size: 15px;
        }

        .success {
          margin-bottom: 18px;
          padding: 14px;
          background: rgba(34,197,94,.18);
          border: 1px solid rgba(134,239,172,.38);
          border-radius: 16px;
          color: #dcfce7;
          font-weight: 700;
          text-align: center;
        }

        .field {
          margin-bottom: 16px;
        }

        label {
          display: block;
          margin-bottom: 7px;
          color: rgba(255,255,255,.88);
          font-weight: 700;
          font-size: 14px;
        }

        input {
          width: 100%;
          padding: 15px 16px;
          border-radius: 16px;
          border: 1px solid rgba(255,255,255,.25);
          background: rgba(255,255,255,.13);
          color: white;
          outline: none;
          font-size: 15px;
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          box-shadow: inset 0 1px 0 rgba(255,255,255,.18);
          transition: border .2s ease, background .2s ease, box-shadow .2s ease;
        }

        input::placeholder {
          color: rgba(255,255,255,.48);
        }

        input:focus {
          border: 1px solid rgba(96,165,250,.8);
          background: rgba(255,255,255,.18);
          box-shadow:
            0 0 0 4px rgba(37,99,235,.22),
            inset 0 1px 0 rgba(255,255,255,.22);
        }

        button {
          width: 100%;
          margin-top: 6px;
          padding: 16px;
          border: none;
          border-radius: 18px;
          background:
            linear-gradient(135deg, rgba(22,163,74,.96), rgba(37,99,235,.88));
          color: white;
          font-size: 17px;
          font-weight: 900;
          cursor: pointer;
          box-shadow: 0 18px 40px rgba(22,163,74,.25);
          transition: transform .2s ease, opacity .2s ease, box-shadow .2s ease;
        }

        button:hover {
          transform: translateY(-2px);
          opacity: .94;
          box-shadow: 0 24px 54px rgba(22,163,74,.32);
        }

        .links {
          margin-top: 20px;
          display: grid;
          gap: 10px;
        }

        .links a {
          color: white;
          font-weight: 800;
          text-decoration: none;
          padding: 13px 14px;
          display: block;
          text-align: center;
          border-radius: 16px;
          background: rgba(255,255,255,.11);
          border: 1px solid rgba(255,255,255,.22);
          transition: opacity .2s ease, transform .2s ease;
        }

        .links a:hover {
          opacity: .88;
          transform: translateY(-1px);
        }

        .links .secondary {
          color: rgba(255,255,255,.74);
          font-size: 13px;
          background: transparent;
          border: none;
          padding: 6px;
        }

        @media (max-width: 640px) {
          body {
            padding: 14px;
            align-items: flex-start;
          }

          .login-card {
            padding: 28px 22px;
            border-radius: 26px;
          }

          h1 {
            font-size: 31px;
          }
        }
      </style>
    </head>

    <body>
      <main class="login-card">
        <div class="brand">🎯</div>

        <h1>Ingreso organizador</h1>

        <p class="subtitle">
          Accede a tu panel para administrar campañas, revisar ventas,
          consultar códigos y gestionar resultados.
        </p>

        ${
          registered
            ? `
              <div class="success">
                Cuenta creada correctamente. Ahora inicia sesión.
              </div>
            `
            : ""
        }

        <form method="POST" action="/organizers/login">
          <div class="field">
            <label>Correo electrónico</label>
            <input
              type="email"
              name="email"
              value="${escapeHtml(email)}"
              required
              placeholder="Ej: correo@ejemplo.com"
            >
          </div>

          <div class="field">
            <label>Contraseña</label>
            <input
              type="password"
              name="password"
              required
              placeholder="Escribe tu contraseña"
            >
          </div>

          <button type="submit">
            Ingresar
          </button>
        </form>

        <div class="links">
          <a href="/organizers/register">Crear cuenta de organizador</a>
          <a class="secondary" href="/">Volver al inicio</a>
        </div>
      </main>
    </body>
    </html>
  `);
});

app.post("/organizers/login", organizerLoginLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "").trim();

    if (!email || !password) {
      return res.status(400).send("Faltan credenciales");
    }

    const { data: organizer, error } = await supabase
  .from("organizers")
  .select("*")
  .eq("email", email)
  .maybeSingle();

if (error) throw error;

if (!organizer) {
  return res.status(401).send("Correo o contraseña incorrectos");
}

const passwordOk = await bcrypt.compare(password, organizer.password || "");

if (!passwordOk) {
  return res.status(401).send("Correo o contraseña incorrectos");
}

    await new Promise((resolve, reject) => {
      req.session.regenerate(error => error ? reject(error) : resolve());
    });

    req.session.organizerId = organizer.id;

    return res.redirect(`/organizers/${organizer.id}/panel`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/organizers/logout", (req, res) => {
  return closeSession(req, res, "/organizers/login");
});

app.get("/organizers/:organizerId/panel", async (req, res) => {
  try {
    const { organizerId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (error || !organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

let verificationHtml = "";

if (organizer.verification_status === "verified") {
  verificationHtml = `
    <div style="margin-top:18px;padding:14px;background:#ecfdf5;border-radius:12px;color:#166534;font-weight:700;">
      ✔ Verificación aprobada
    </div>
  `;
} else if (organizer.verification_status === "rejected") {
  verificationHtml = `
    <div style="margin-top:18px;padding:14px;background:#fee2e2;border:1px solid #fecaca;border-radius:12px;color:#991b1b;font-weight:700;">
      ❌ Verificación rechazada
    </div>

    ${
      organizer.rejection_reason
        ? `
          <div style="margin-top:10px;padding:14px;background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;color:#9a3412;line-height:1.5;">
            <b>Motivo del rechazo:</b><br/>
            ${escapeHtml(organizer.rejection_reason)}
          </div>
        `
        : ""
    }

    <div style="margin-top:18px;">
      <a
        href="/organizers/${organizer.id}/verificacion"
        style="display:inline-block;padding:12px 18px;background:#dc2626;color:white;text-decoration:none;border-radius:10px;font-weight:700;"
      >
        Corregir verificación
      </a>
    </div>
  `;
} else if (
  organizer.document_number ||
  organizer.id_front_url ||
  organizer.id_back_url ||
  organizer.selfie_id_url ||
  organizer.payout_method ||
  organizer.account_number ||
  organizer.terms_accepted
) {
  verificationHtml = `
    <div style="margin-top:18px;padding:14px;background:#fff7ed;border-radius:12px;color:#9a3412;font-weight:700;">
      ⏳ Verificación enviada. Pendiente de revisión.
    </div>
  `;
} else {
  verificationHtml = `
    <div style="margin-top:18px;">
      <a
        href="/organizers/${organizer.id}/verificacion"
        style="display:inline-block;padding:12px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:10px;font-weight:700;"
      >
        Completar verificación
      </a>
    </div>
  `;
}

const { data: campaigns, error: campaignsError } = await supabase
  .from("rifas")
  .select("*")
  .eq("owner_id", organizer.profile_id)
  .order("created_at", { ascending: false });

if (campaignsError) throw campaignsError;

const campaignIds = (campaigns || []).map(c => c.id);

let orders = [];
let payments = [];
let tickets = [];

if (campaignIds.length > 0) {
  const { data: ordersData, error: ordersError } = await supabase
  .from("orders")
  .select(`
    *,
    buyers(*),
    rifas(id,title,slug)
  `)
  .in("rifa_id", campaignIds)
  .order("rifa_id", { ascending: true })
  .order("created_at", { ascending: false });

if (ordersError) throw ordersError;
orders = ordersData || [];
  
  const orderIds = orders.map(o => o.id);

 if (orderIds.length > 0) {
  payments = [];
  tickets = [];

  const orderIdChunks = chunkArray(orderIds, 100);

  for (const chunk of orderIdChunks) {
    const { data: paymentsPage, error: paymentsError } = await supabase
      .from("payments")
      .select("*")
      .in("order_id", chunk);

    if (paymentsError) throw paymentsError;

    payments = payments.concat(paymentsPage || []);

    const ticketsPage = await fetchAllSupabaseRows((from, to) =>
      supabase
        .from("tickets")
        .select("*")
        .in("order_id", chunk)
        .range(from, to)
    );

    tickets = tickets.concat(ticketsPage || []);
  }
}
  }

const totalCampaignCoupons = (campaigns || []).reduce(
  (acc, c) => acc + Number(c.max_tickets || 0),
  0
);

    const availableCampaignCoupons = (campaigns || []).reduce(
  (acc, c) => acc + Number(c.available_tickets || 0),
  0
);
    
const baseUrl = APP_BASE_URL;

    const financialSummary = calculateFinancialSummary(payments);
    
const campaignRows = (campaigns || []).map(c => {
  const campaignOrders = orders.filter(o => String(o.rifa_id) === String(c.id));
  const campaignOrderIds = campaignOrders.map(o => o.id);
  const campaignPayments = payments.filter(p => campaignOrderIds.includes(p.order_id));

  const campaignFinancial = calculateCampaignFinancialSummary(
    c,
    campaignOrders,
    campaignPayments
  );

  const sold = Number(campaignFinancial.soldQty || c.sold_tickets || 0);
  const total = Number(c.max_tickets || 0);

  const percent = total > 0
    ? Math.min(100, Math.round((sold / total) * 100))
    : 0;

  return `
  
  <tr>
    <td style="padding:12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(c.title)}</td>
    <td style="padding:12px;border-bottom:1px solid #e5e7eb;">${escapeHtml(c.prize)}</td>
    <td style="padding:12px;border-bottom:1px solid #e5e7eb;">${getDrawProviderLabel(c.draw_provider)}</td>
    <td style="padding:12px;border-bottom:1px solid #e5e7eb;">${getDrawModeLabel(c.draw_mode)}</td>
   <td style="padding:12px;border-bottom:1px solid #e5e7eb;text-align:right;min-width:230px;">
  <div style="font-weight:bold;color:#111827;font-size:15px;">
    $${Number(c.price_per_ticket || 0).toLocaleString("es-CO")}
  </div>

  <div style="
    margin-top:8px;
    padding:9px;
    background:#f9fafb;
    border:1px solid #e5e7eb;
    border-radius:10px;
    font-size:12px;
    color:#374151;
    line-height:1.4;
    text-align:left;
  ">
    <div style="font-weight:bold;color:#111827;margin-bottom:4px;">
      Costos aplicables
    </div>

    <div>
      Plataforma: <b>5%</b>
    </div>

    <div>
      Wompi: <b>2.65% + $700 + IVA</b> por transacción exitosa.
    </div>

    <div style="margin-top:5px;color:#6b7280;">
      Estos valores se descuentan de las ventas aprobadas y pueden variar según las políticas del proveedor de pagos.
    </div>
  </div>
</td>

    <td style="padding:12px;border-bottom:1px solid #e5e7eb;text-align:center;min-width:160px;">
  <div style="font-weight:bold;color:#111827;">
    ${sold} / ${total}
  </div>

  <div style="height:8px;background:#e5e7eb;border-radius:999px;overflow:hidden;margin-top:6px;">
    <div style="height:100%;width:${percent}%;background:#16a34a;border-radius:999px;"></div>
  </div>

  <div style="font-size:12px;color:#6b7280;margin-top:4px;">
    ${percent}% vendido
  </div>
</td>

<td style="padding:12px;border-bottom:1px solid #e5e7eb;min-width:260px;">
  <div style="padding:10px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;line-height:1.5;font-size:12px;color:#374151;">
    <div style="font-weight:bold;color:#111827;margin-bottom:6px;">
      Liquidación estimada
    </div>

    <div>Recaudo aprobado: <b>${moneyCOP(campaignFinancial.grossRevenue)}</b></div>
    <div>Comisión CampaClick: <b>${moneyCOP(campaignFinancial.platformFee)}</b></div>
    <div>Wompi estimado: <b>${moneyCOP(campaignFinancial.gatewayFee)}</b></div>
    <div>Descuento premio: <b>${moneyCOP(campaignFinancial.prizeDeduction)}</b></div>

    <div style="margin-top:8px;padding-top:8px;border-top:1px solid #e5e7eb;font-weight:bold;color:#065f46;">
      Neto aproximado a girar: ${moneyCOP(campaignFinancial.netToOrganizer)}
    </div>

    <div style="margin-top:8px;color:#6b7280;">
      ${prizeTypeLabel(c.prize_type)}
    </div>

    <div style="margin-top:4px;color:#6b7280;">
      Premio: ${prizeDeliveryStatusLabel(c.prize_delivery_status)}
    </div>

    <div style="margin-top:4px;color:#6b7280;">
      Giro: ${payoutStatusLabel(c.payout_status)}
    </div>
  </div>
</td>

<td style="padding:12px;border-bottom:1px solid #e5e7eb;text-align:center;min-width:170px;">
  <span class="badge ${campaignStatusClass(c.status)}">
    ${campaignStatusLabel(c.status)}
  </span>

  ${
    c.status === "pending"
      ? `
        <div style="margin-top:6px;font-size:12px;color:#92400e;line-height:1.3;">
          En revisión por el administrador.
        </div>
      `
      : c.status === "active"
        ? `
          <div style="margin-top:6px;font-size:12px;color:#166534;line-height:1.3;">
            Disponible para participar.
          </div>
        `
        : c.status === "cancelled"
  ? `
    <div style="margin-top:6px;font-size:12px;color:#991b1b;line-height:1.3;">
      Rechazada. Debes crear una nueva campaña corregida.
    </div>

    ${
      c.rejection_reason
        ? `
          <div style="margin-top:8px;padding:8px;background:#fee2e2;border:1px solid #fecaca;border-radius:10px;color:#7f1d1d;font-size:12px;line-height:1.4;text-align:left;">
            <b>Motivo:</b><br/>
            ${escapeHtml(c.rejection_reason)}
          </div>
        `
        : ""
    }
  `
          : c.status === "finished"
            ? `
              <div style="margin-top:6px;font-size:12px;color:#374151;line-height:1.3;">
                Campaña finalizada.
              </div>
            `
            : ""
  }
</td>
    
    <td style="padding:12px;border-bottom:1px solid #e5e7eb;text-align:center;min-width:150px;">
  ${
  c.status === "finished" || c.status === "active"
    ? `
      <a
        href="/resultado/${c.id}"
        style="
          display:block;
          padding:8px 12px;
          background:#2563eb;
          color:white;
          text-decoration:none;
          border-radius:10px;
          font-weight:bold;
          font-size:13px;
          margin-bottom:7px;
        "
      >
        Ver resultado
      </a>
    `
    : `
      <div style="
        padding:8px 12px;
        background:#e5e7eb;
        color:#6b7280;
        border-radius:10px;
        font-weight:bold;
        font-size:13px;
        margin-bottom:7px;
      ">
        Resultado no disponible
      </div>
    `
}

  <a
    href="/campanas/${encodeURIComponent(c.slug || "")}"
    style="
      display:block;
      padding:8px 12px;
      background:#16a34a;
      color:white;
      text-decoration:none;
      border-radius:10px;
      font-weight:bold;
      font-size:13px;
      margin-bottom:7px;
    "
  >
    Ver campaña
  </a>

  ${
  c.status === "active"
    ? `
      <a
        target="_blank"
       href="https://wa.me/?text=${encodeURIComponent(
`Te invito a participar en esta campaña de CampaClick.

Campaña: ${c.title}
Premio: ${c.prize || "-"}
Valor por código promocional: $${Number(c.price_per_ticket || 0).toLocaleString("es-CO")}
Sorteo: ${getDrawProviderLabel(c.draw_provider)}
Modalidad: ${getDrawModeLabel(c.draw_mode)}
Fecha del sorteo: ${c.draw_date || "-"}

Link para participar:
${baseUrl}/campanas/${c.slug}

Los códigos promocionales se asignan automáticamente después del pago aprobado.`
)}"
        style="
          display:block;
          padding:8px 12px;
          background:#22c55e;
          color:white;
          text-decoration:none;
          border-radius:10px;
          font-weight:bold;
          font-size:13px;
        "
      >
        Compartir
      </a>
    `
    : `
      <div style="
        padding:8px 12px;
        background:#e5e7eb;
        color:#6b7280;
        border-radius:10px;
        font-weight:bold;
        font-size:13px;
      ">
        No disponible para compartir
      </div>
    `
}

<a
  href="/organizers/${organizer.id}/campanas/${c.id}/referidos"
  style="
    display:block;
    padding:8px 12px;
    background:#7c3aed;
    color:white;
    text-decoration:none;
    border-radius:10px;
    font-weight:bold;
    font-size:13px;
    margin-top:7px;
  "
>
  Referidos
</a>

<a
  href="/organizers/${organizer.id}/campanas/${c.id}/detalle"
  style="
    display:block;
    padding:8px 12px;
    background:#0f172a;
    color:white;
    text-decoration:none;
    border-radius:10px;
    font-weight:bold;
    font-size:13px;
    margin-top:7px;
  "
>
  Ver órdenes y códigos
</a>

${c.status === "active" ? `
  <a
    href="/organizers/${organizer.id}/campanas/${c.id}/venta-credito"
    style="display:block;padding:10px 12px;background:#d97706;color:white;text-decoration:none;border-radius:10px;font-weight:900;font-size:13px;margin-top:7px;text-align:center;"
  >
    Nueva venta a crédito
  </a>
` : ""}

${
  c.status === "active"
    ? `
      <form method="POST" action="/organizers/${organizer.id}/campanas/${c.id}/visibilidad" style="margin-top:7px;">
        <input type="hidden" name="is_public" value="${c.is_public ? "false" : "true"}">

        <button
          type="submit"
          onclick="return confirm('${c.is_public ? "¿Deseas ocultar esta campaña de la página principal?" : "¿Deseas publicar esta campaña en la página principal de campañas activas?"}');"
          style="
            display:block;
            width:100%;
            padding:8px 12px;
            background:${c.is_public ? "#dc2626" : "#16a34a"};
            color:white;
            border:none;
            text-decoration:none;
            border-radius:10px;
            font-weight:bold;
            font-size:13px;
            margin-top:7px;
            cursor:pointer;
          "
        >
          ${c.is_public ? "Ocultar campaña" : "Publicar campaña"}
        </button>
      </form>

      <div style="margin-top:6px;font-size:12px;color:${c.is_public ? "#86efac" : "#fde68a"};line-height:1.3;">
        ${c.is_public ? "Visible en campañas activas." : "Oculta de la página principal."}
      </div>
    `
    : ""
}

</td>
      </tr>
`;
}).join("");

const organizerCampaignCards = (campaigns || []).map(c => {
  const campaignOrders = orders.filter(o => String(o.rifa_id) === String(c.id));
  const campaignOrderIds = new Set(campaignOrders.map(o => String(o.id)));
  const campaignPayments = payments.filter(p => campaignOrderIds.has(String(p.order_id)));
  const campaignFinancial = calculateCampaignFinancialSummary(c, campaignOrders, campaignPayments);
  const sold = Number(campaignFinancial.soldQty || c.sold_tickets || 0);
  const reserved = Number(campaignFinancial.reservedInstallmentQty || 0);
  const total = Number(c.max_tickets || 0);
  const occupied = Math.min(total, sold + reserved);
  const percent = total > 0 ? Math.min(100, Math.round((occupied / total) * 100)) : 0;
  const panelId = `organizer-campaign-${String(c.id).replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const shareText = encodeURIComponent(
`Te invito a participar en esta campaña de CampaClick.

Campaña: ${c.title}
Premio: ${c.prize || "-"}
Valor por código promocional: $${Number(c.price_per_ticket || 0).toLocaleString("es-CO")}
Sorteo: ${getDrawProviderLabel(c.draw_provider)}
Modalidad: ${getDrawModeLabel(c.draw_mode)}
Fecha del sorteo: ${c.draw_date || "-"}

Link para participar:
${baseUrl}/campanas/${c.slug}`
  );

  return `
    <article class="org-campaign-card">
      <div class="org-campaign-head">
        <div class="org-campaign-title">
          <div class="org-eyebrow">Campaña</div>
          <h3>${escapeHtml(c.title || "-")}</h3>
          <div class="org-status-line">
            <span class="badge ${campaignStatusClass(c.status)}">${campaignStatusLabel(c.status)}</span>
            <span>Sorteo: ${escapeHtml(c.draw_date || "-")}</span>
            <span>${occupied} de ${total} códigos ocupados</span>
          </div>
        </div>

        <div class="org-quick-money">
          <div><span>Ventas</span><b>${moneyCOP(campaignFinancial.committedSales)}</b></div>
          <div><span>Recaudado</span><b>${moneyCOP(campaignFinancial.grossRevenue)}</b></div>
          <div><span>Pendiente</span><b>${moneyCOP(campaignFinancial.outstandingBalance)}</b></div>
        </div>

        <button class="org-toggle" type="button" aria-expanded="false" aria-controls="${panelId}">
          <span>Ver detalles</span><span class="org-chevron" aria-hidden="true">⌄</span>
        </button>
      </div>

      <div class="org-campaign-content" id="${panelId}" hidden>
        <div class="org-metric-grid">
          <div class="org-metric"><span>Precio por código</span><strong>${moneyCOP(c.price_per_ticket)}</strong></div>
          <div class="org-metric"><span>Ventas comprometidas</span><strong>${moneyCOP(campaignFinancial.committedSales)}</strong></div>
          <div class="org-metric"><span>Dinero recaudado</span><strong>${moneyCOP(campaignFinancial.grossRevenue)}</strong></div>
          <div class="org-metric"><span>Pendiente por cuotas</span><strong>${moneyCOP(campaignFinancial.outstandingBalance)}</strong></div>
        </div>

        <div class="org-detail-layout">
          <section class="org-panel">
            <h4>Información y avance</h4>
            <div class="org-info-grid">
              <div><span>Premio</span><b>${escapeHtml(c.prize || "-")}</b></div>
              <div><span>Sorteo</span><b>${getDrawProviderLabel(c.draw_provider)}</b></div>
              <div><span>Modalidad</span><b>${getDrawModeLabel(c.draw_mode)}</b></div>
              <div><span>Tipo de premio</span><b>${prizeTypeLabel(c.prize_type)}</b></div>
            </div>
            <div class="org-progress-label"><b>${occupied} / ${total}</b><span>${percent}% ocupado</span></div>
            <div class="org-progress"><span style="width:${percent}%"></span></div>
            <p class="org-help">Confirmados: ${sold}. Reservados mediante plan de cuotas: ${reserved}.</p>
          </section>

          <section class="org-panel">
            <h4>Liquidación estimada</h4>
            <div class="org-settlement">
              <div><span>Recaudado</span><b>${moneyCOP(campaignFinancial.grossRevenue)}</b></div>
              <div><span>Comisión CampaClick (5%)</span><b>− ${moneyCOP(campaignFinancial.platformFee)}</b></div>
              <div><span>Wompi estimado</span><b>− ${moneyCOP(campaignFinancial.gatewayFee)}</b></div>
              <div class="org-subtotal"><span>Disponible antes del premio</span><b>${moneyCOP(campaignFinancial.netBeforePrize)}</b></div>
              <div><span>Premio en dinero</span><b>− ${moneyCOP(campaignFinancial.prizeDeduction)}</b></div>
              <div class="org-total"><span>Proyección después del premio</span><b>${moneyCOP(campaignFinancial.netToOrganizer)}</b></div>
            </div>
            <p class="org-help">Wompi se estima en 2,65% + $700 + IVA por cada transacción aprobada. El valor definitivo depende del reporte del proveedor.</p>
          </section>

          <aside class="org-panel org-actions">
            <h4>Acciones</h4>
            ${(c.status === "finished" || c.status === "active") ? `<a class="org-button blue-btn" href="/resultado/${c.id}">Ver resultado</a>` : `<span class="org-button disabled-btn">Resultado no disponible</span>`}
            <a class="org-button green-btn" href="/campanas/${encodeURIComponent(c.slug || "")}">Ver campaña</a>
            ${c.status === "active" ? `<a class="org-button whatsapp-btn" target="_blank" rel="noopener noreferrer" href="https://wa.me/?text=${shareText}">Compartir por WhatsApp</a>` : ""}
            <a class="org-button violet-btn" href="/organizers/${organizer.id}/campanas/${c.id}/referidos">Referidos</a>
            ${isLotteryCampaign(c) ? `<a class="org-button blue-btn" href="/organizers/${organizer.id}/campanas/${c.id}/contenido-promocional">Cuadrículas disponibles</a>` : ""}
            <a class="org-button dark-btn" href="/organizers/${organizer.id}/campanas/${c.id}/detalle">Órdenes y códigos</a>
            ${c.status === "active" ? `<a class="org-button" style="background:#d97706;color:white;" href="/organizers/${organizer.id}/campanas/${c.id}/venta-credito">Nueva venta a crédito</a>` : ""}
            ${c.status === "active" ? `
              <form method="POST" action="/organizers/${organizer.id}/campanas/${c.id}/visibilidad">
                <input type="hidden" name="is_public" value="${c.is_public ? "false" : "true"}">
                <button class="org-button ${c.is_public ? "danger-btn" : "green-btn"}" type="submit" onclick="return confirm('${c.is_public ? "¿Deseas ocultar esta campaña de la página pública?" : "¿Deseas publicar esta campaña?"}');">
                  ${c.is_public ? "Ocultar campaña" : "Publicar campaña"}
                </button>
              </form>
              <small class="visibility-state">${c.is_public ? "Visible en campañas activas." : "Oculta de la página pública."}</small>
            ` : ""}
          </aside>
        </div>
      </div>
    </article>
  `;
}).join("");
    
    res.setHeader("Content-Type", "text/html; charset=utf-8");
res.send(`
<!DOCTYPE html>
<html lang="es">

<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">

<title>Panel Organizador</title>

<style>

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  font-family: Arial, sans-serif;
  color: white;
  background:
    radial-gradient(circle at 15% 12%, rgba(37,99,235,.62), transparent 34%),
    radial-gradient(circle at 85% 18%, rgba(124,58,237,.50), transparent 34%),
    radial-gradient(circle at 50% 90%, rgba(22,163,74,.22), transparent 35%),
    linear-gradient(135deg, #020617, #0f172a 48%, #111827);
}

body::before {
  content: "";
  position: fixed;
  inset: 0;
  background:
    linear-gradient(120deg, rgba(255,255,255,.10), transparent 35%),
    radial-gradient(circle at 55% 35%, rgba(255,255,255,.07), transparent 34%);
  pointer-events: none;
}

.header {
  position: relative;
  z-index: 1;
  padding: 34px 24px 72px;
  color: white;
  background: rgba(255,255,255,.08);
  border-bottom: 1px solid rgba(255,255,255,.18);
  backdrop-filter: blur(24px);
  -webkit-backdrop-filter: blur(24px);
  box-shadow: 0 20px 70px rgba(0,0,0,.28);
}

.header h1 {
  margin: 0;
  font-size: 38px;
  font-weight: 900;
  text-shadow: 0 10px 28px rgba(0,0,0,.35);
}

.header p {
  color: rgba(255,255,255,.74);
  margin: 8px 0 0;
  line-height: 1.5;
}

.container {
  position: relative;
  z-index: 1;
  max-width: 1280px;
  margin: -46px auto 0;
  padding: 0 20px 44px;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit,minmax(220px,1fr));
  gap: 18px;
  margin-bottom: 26px;
}

.card,
.table-card {
  background: rgba(255,255,255,.13);
  backdrop-filter: blur(24px);
  -webkit-backdrop-filter: blur(24px);
  border: 1px solid rgba(255,255,255,.26);
  border-radius: 30px;
  padding: 24px;
  box-shadow:
    0 30px 90px rgba(0,0,0,.32),
    inset 0 1px 0 rgba(255,255,255,.22);
  color: white;
}

.table-card {
  overflow: auto;
  margin-top: 26px;
}

.table-card h2 {
  margin-top: 0;
  font-size: 27px;
  font-weight: 900;
  color: white;
  text-shadow: 0 8px 24px rgba(0,0,0,.30);
}

.metric {
  font-size: 38px;
  font-weight: 900;
  color: #93c5fd;
  margin-bottom: 10px;
}

.label {
  color: rgba(255,255,255,.72);
  font-size: 15px;
}

table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  min-width: 1000px;
}

th {
  text-align: left;
  padding: 14px;
  background: rgba(255,255,255,.16);
  color: rgba(255,255,255,.86);
  font-size: 13px;
  border-bottom: 1px solid rgba(255,255,255,.18);
  white-space: nowrap;
}

td {
  padding: 14px;
  border-bottom: 1px solid rgba(255,255,255,.12);
  font-size: 14px;
  color: rgba(255,255,255,.82);
  vertical-align: middle;
}

td b,
td strong {
  color: white;
}

.badge {
  padding: 7px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 900;
  display: inline-block;
}

.approved {
  background: rgba(34,197,94,.18);
  color: #86efac;
  border: 1px solid rgba(134,239,172,.32);
}

.pending {
  background: rgba(245,158,11,.18);
  color: #fde68a;
  border: 1px solid rgba(253,230,138,.32);
}

button {
  transition: transform .2s ease, opacity .2s ease;
}

button:hover,
a:hover {
  transform: translateY(-1px);
  opacity: .92;
}

.footer {
  position: relative;
  z-index: 1;
  text-align: center;
  padding: 30px;
  color: rgba(255,255,255,.62);
  font-size: 14px;
}

@media (max-width: 800px) {
  .header {
    padding: 28px 16px 64px;
  }

  .header h1 {
    font-size: 30px;
  }

  .container {
    padding: 0 14px 34px;
  }

  .card,
  .table-card {
    padding: 18px;
    border-radius: 26px;
  }

  table {
    min-width: 900px;
  }
}

/* AJUSTE FINAL DE LEGIBILIDAD PANEL ORGANIZADOR */

.table-card,
.card {
  color: #ffffff;
}

.table-card h2,
.card h2,
.card h3 {
  color: #ffffff;
}

th {
  color: rgba(255,255,255,.95) !important;
  background: rgba(255,255,255,.18) !important;
}

td {
  color: rgba(255,255,255,.92) !important;
  border-bottom: 1px solid rgba(255,255,255,.14) !important;
}

td b,
td strong {
  color: #ffffff !important;
}

td div,
td span,
td p,
td small {
  color: rgba(255,255,255,.90);
}

/* Corrige cajas blancas internas */
td div[style*="background:#f9fafb"],
td div[style*="background:#eff6ff"],
td div[style*="background:#ecfdf5"],
td div[style*="background:#fff7ed"],
td div[style*="background:#fee2e2"] {
  background: rgba(255,255,255,.15) !important;
  border: 1px solid rgba(255,255,255,.28) !important;
  color: rgba(255,255,255,.94) !important;
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
}

/* Corrige textos oscuros escritos en estilos inline */
td div[style*="color:#111827"],
td div[style*="color:#374151"],
td div[style*="color:#6b7280"],
td div[style*="color:#065f46"],
td div[style*="color:#166534"],
td div[style*="color:#92400e"],
td div[style*="color:#991b1b"],
td div[style*="color:#7f1d1d"],
td span[style*="color:#111827"],
td span[style*="color:#374151"],
td span[style*="color:#6b7280"],
td span[style*="color:#065f46"],
td span[style*="color:#166534"],
td span[style*="color:#92400e"],
td span[style*="color:#991b1b"],
td span[style*="color:#7f1d1d"] {
  color: rgba(255,255,255,.92) !important;
}

/* Títulos internos de tarjetas */
td div[style*="font-weight:bold"],
td div[style*="font-weight: bold"] {
  color: #ffffff !important;
}

/* Neto, dinero y valores positivos */
td div[style*="color:#065f46"],
td div[style*="color:#166534"] {
  color: #86efac !important;
}

/* Avisos pendientes */
td div[style*="color:#92400e"],
td div[style*="color:#9a3412"] {
  color: #fde68a !important;
}

/* Rechazos o errores */
td div[style*="color:#991b1b"],
td div[style*="color:#7f1d1d"] {
  color: #fecaca !important;
}

/* Barras de avance */
td div[style*="background:#e5e7eb"] {
  background: rgba(255,255,255,.25) !important;
}

/* Botones deshabilitados grises */
td div[style*="background:#e5e7eb"][style*="color:#6b7280"] {
  background: rgba(255,255,255,.18) !important;
  color: rgba(255,255,255,.70) !important;
  border: 1px solid rgba(255,255,255,.22) !important;
}

/* Bordes viejos claros */
tr td[style*="border-bottom:1px solid #e5e7eb"],
tr td[style*="border-bottom:1px solid #eee"] {
  border-bottom: 1px solid rgba(255,255,255,.14) !important;
}

/* Bloque de códigos promocionales asignados */
div[style*="border:1px solid #e5e7eb"] {
  border-color: rgba(255,255,255,.24) !important;
}

div[style*="background:#eff6ff"] {
  background: rgba(255,255,255,.14) !important;
  color: #ffffff !important;
}

/* Inputs dentro del panel */
input,
textarea,
select {
  color: #111827 !important;
  background: rgba(255,255,255,.94) !important;
}

/* Scroll horizontal más visible */
.table-card::-webkit-scrollbar {
  height: 12px;
}

.table-card::-webkit-scrollbar-track {
  background: rgba(255,255,255,.12);
  border-radius: 999px;
}

.table-card::-webkit-scrollbar-thumb {
  background: rgba(255,255,255,.42);
  border-radius: 999px;
}

/* Mejor lectura en móvil */
@media (max-width: 800px) {
  td,
  th {
    font-size: 13px;
  }

  .table-card {
    padding: 16px;
  }
}

/* ================================
   AJUSTE VISUAL FINAL PANEL ORGANIZADOR
   Estilo más limpio, menos saturado
================================ */

body {
  background:
    radial-gradient(circle at 12% 10%, rgba(59,130,246,.28), transparent 30%),
    radial-gradient(circle at 85% 15%, rgba(20,184,166,.16), transparent 28%),
    linear-gradient(135deg, #07111f 0%, #0f172a 48%, #111827 100%) !important;
  color: #f8fafc !important;
}

body::before {
  background:
    linear-gradient(120deg, rgba(255,255,255,.05), transparent 38%),
    radial-gradient(circle at 50% 35%, rgba(255,255,255,.04), transparent 34%) !important;
}

.header {
  background:
    linear-gradient(135deg, rgba(15,23,42,.86), rgba(30,64,175,.42)) !important;
  border-bottom: 1px solid rgba(255,255,255,.12) !important;
  box-shadow: 0 18px 60px rgba(0,0,0,.32) !important;
}

.header h1 {
  color: #ffffff !important;
}

.header p {
  color: rgba(226,232,240,.82) !important;
}

.container {
  max-width: 1240px !important;
}

.card,
.table-card {
  background: rgba(15,23,42,.58) !important;
  border: 1px solid rgba(148,163,184,.22) !important;
  box-shadow:
    0 24px 70px rgba(0,0,0,.30),
    inset 0 1px 0 rgba(255,255,255,.08) !important;
}

.table-card {
  background:
    linear-gradient(180deg, rgba(15,23,42,.70), rgba(15,23,42,.54)) !important;
}

.table-card h2 {
  color: #f8fafc !important;
  letter-spacing: .2px;
}

table {
  border-spacing: 0 8px !important;
}

thead tr {
  background: transparent !important;
}

th {
  background: rgba(30,41,59,.92) !important;
  color: #cbd5e1 !important;
  border-bottom: none !important;
  font-size: 12px !important;
  text-transform: uppercase;
  letter-spacing: .04em;
}

th:first-child {
  border-radius: 14px 0 0 14px;
}

th:last-child {
  border-radius: 0 14px 14px 0;
}

tbody tr {
  background: rgba(255,255,255,.055) !important;
  border-radius: 16px !important;
}

td {
  background: rgba(255,255,255,.045) !important;
  border-bottom: none !important;
  color: #e5e7eb !important;
}

tbody tr td:first-child {
  border-radius: 16px 0 0 16px;
}

tbody tr td:last-child {
  border-radius: 0 16px 16px 0;
}

td b,
td strong {
  color: #ffffff !important;
}

/* Tarjetas internas dentro de la tabla */
td div[style*="background:#f9fafb"],
td div[style*="background:#eff6ff"],
td div[style*="background:#ecfdf5"],
td div[style*="background:#fff7ed"],
td div[style*="background:#fee2e2"] {
  background: rgba(15,23,42,.72) !important;
  border: 1px solid rgba(148,163,184,.24) !important;
  color: #e5e7eb !important;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.08);
}

/* Textos secundarios */
td div[style*="color:#374151"],
td div[style*="color:#6b7280"],
td span[style*="color:#374151"],
td span[style*="color:#6b7280"] {
  color: #cbd5e1 !important;
}

/* Dinero / neto */
td div[style*="color:#065f46"],
td div[style*="color:#166534"] {
  color: #86efac !important;
}

/* Alertas */
td div[style*="color:#92400e"],
td div[style*="color:#9a3412"] {
  color: #fde68a !important;
}

/* Rechazos */
td div[style*="color:#991b1b"],
td div[style*="color:#7f1d1d"] {
  color: #fecaca !important;
}

/* Barra de avance */
td div[style*="background:#e5e7eb"] {
  background: rgba(148,163,184,.25) !important;
}

td div[style*="background:#16a34a"] {
  background: linear-gradient(90deg, #22c55e, #86efac) !important;
}

/* Badges */
.badge {
  border: 1px solid rgba(255,255,255,.18) !important;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.12);
}

.approved {
  background: rgba(34,197,94,.16) !important;
  color: #bbf7d0 !important;
}

.pending {
  background: rgba(245,158,11,.16) !important;
  color: #fde68a !important;
}

/* Botones del encabezado */
.header a[href*="campanas/nueva"] {
  background: linear-gradient(135deg, #16a34a, #15803d) !important;
  color: white !important;
}

.header a[href*="verificacion"] {
  background: rgba(255,255,255,.12) !important;
  color: #e0f2fe !important;
  border: 1px solid rgba(255,255,255,.22) !important;
}

.header a[href*="logout"] {
  background: rgba(2,6,23,.76) !important;
  color: #f8fafc !important;
  border: 1px solid rgba(255,255,255,.18) !important;
}

/* Botones dentro de tablas */
td a[style*="background:#2563eb"] {
  background: linear-gradient(135deg, #2563eb, #1d4ed8) !important;
}

td a[style*="background:#16a34a"],
td button[style*="background:#16a34a"] {
  background: linear-gradient(135deg, #22c55e, #15803d) !important;
}

td a[style*="background:#22c55e"] {
  background: linear-gradient(135deg, #10b981, #059669) !important;
}

td a[style*="background:#7c3aed"] {
  background: linear-gradient(135deg, #6366f1, #4338ca) !important;
}

/* Caja de verificación aprobada */
.container > div[style*="background:#ecfdf5"] {
  background: rgba(34,197,94,.14) !important;
  border: 1px solid rgba(134,239,172,.28) !important;
  color: #bbf7d0 !important;
  border-radius: 18px !important;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.08);
}

/* Scroll */
.table-card::-webkit-scrollbar {
  height: 10px;
}

.table-card::-webkit-scrollbar-track {
  background: rgba(255,255,255,.08);
  border-radius: 999px;
}

.table-card::-webkit-scrollbar-thumb {
  background: rgba(148,163,184,.45);
  border-radius: 999px;
}

/* Panel de campañas plegable y de ancho amplio */
.container {
  width: 100% !important;
  max-width: 1760px !important;
  padding-left: 28px !important;
  padding-right: 28px !important;
}

.table-card {
  overflow: visible !important;
  padding: 24px !important;
}

.organizer-campaign-list {
  display: grid;
  gap: 14px;
}

.org-campaign-card {
  overflow: hidden;
  border: 1px solid rgba(148,163,184,.24);
  border-radius: 20px;
  background: rgba(255,255,255,.055);
  box-shadow: 0 12px 30px rgba(0,0,0,.16);
}

.org-campaign-card.is-open {
  border-color: rgba(96,165,250,.62);
  box-shadow: 0 18px 44px rgba(30,64,175,.18);
}

.org-campaign-head {
  display: grid;
  grid-template-columns: minmax(280px,1.25fr) minmax(370px,1fr) auto;
  align-items: center;
  gap: 22px;
  padding: 20px;
}

.org-eyebrow {
  color: #93c5fd;
  font-size: 11px;
  font-weight: 900;
  letter-spacing: .08em;
  text-transform: uppercase;
}

.org-campaign-title h3 {
  margin: 5px 0 9px;
  color: #fff;
  font-size: 21px;
}

.org-status-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  color: #cbd5e1;
  font-size: 12px;
}

.org-quick-money {
  display: grid;
  grid-template-columns: repeat(3,minmax(0,1fr));
  gap: 8px;
}

.org-quick-money div {
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid rgba(148,163,184,.18);
  border-radius: 12px;
  background: rgba(15,23,42,.52);
}

.org-quick-money span,
.org-metric span {
  display: block;
  margin-bottom: 4px;
  color: #94a3b8;
  font-size: 11px;
  font-weight: 800;
}

.org-quick-money b {
  color: #f8fafc;
  font-size: 15px;
}

.org-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 132px;
  padding: 11px 14px;
  border: 1px solid rgba(147,197,253,.48);
  border-radius: 12px;
  background: rgba(37,99,235,.20);
  color: #dbeafe;
  font-weight: 900;
  cursor: pointer;
}

.org-toggle:hover { background: rgba(37,99,235,.34); }
.org-chevron { font-size: 18px;line-height:1;transition:transform .2s; }
.org-toggle[aria-expanded="true"] .org-chevron { transform: rotate(180deg); }
.org-campaign-content[hidden] { display: none; }

.org-campaign-content {
  padding: 0 20px 20px;
  border-top: 1px solid rgba(148,163,184,.16);
}

.org-metric-grid {
  display: grid;
  grid-template-columns: repeat(4,minmax(0,1fr));
  gap: 10px;
  padding: 18px 0;
}

.org-metric {
  padding: 14px;
  border: 1px solid rgba(148,163,184,.22);
  border-radius: 14px;
  background: rgba(15,23,42,.62);
}

.org-metric strong { color:#fff;font-size:20px; }

.org-detail-layout {
  display: grid;
  grid-template-columns: minmax(0,1fr) minmax(0,1fr) 250px;
  gap: 14px;
}

.org-panel {
  min-width: 0;
  padding: 16px;
  border: 1px solid rgba(148,163,184,.20);
  border-radius: 15px;
  background: rgba(15,23,42,.54);
}

.org-panel h4 { margin:0 0 14px;color:#fff;font-size:15px; }
.org-info-grid { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px; }
.org-info-grid span { display:block;color:#94a3b8;font-size:11px;text-transform:uppercase;font-weight:900;margin-bottom:4px; }
.org-info-grid b { color:#f8fafc;font-size:13px;overflow-wrap:anywhere; }
.org-progress-label { display:flex;justify-content:space-between;gap:10px;margin-top:18px;color:#cbd5e1;font-size:12px; }
.org-progress { height:9px;margin-top:7px;overflow:hidden;border-radius:999px;background:rgba(148,163,184,.24); }
.org-progress span { display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,#22c55e,#86efac); }
.org-help { margin:10px 0 0;color:#94a3b8;font-size:11px;line-height:1.45; }
.org-settlement>div { display:flex;justify-content:space-between;gap:14px;padding:6px 0;color:#cbd5e1;font-size:12px; }
.org-settlement b { color:#f8fafc;text-align:right; }
.org-settlement .org-subtotal,.org-settlement .org-total { margin-top:5px;padding-top:10px;border-top:1px solid rgba(148,163,184,.24); }
.org-settlement .org-total { color:#86efac;font-size:13px;font-weight:900; }
.org-settlement .org-total b { color:#86efac; }
.org-actions { display:flex;flex-direction:column;gap:8px; }
.org-actions h4 { margin-bottom:6px; }
.org-actions form { margin:0; }
.org-button { display:block;width:100%;padding:10px 12px;border:0;border-radius:10px;color:#fff;text-align:center;text-decoration:none;font-size:12px;font-weight:900;cursor:pointer; }
.blue-btn{background:#2563eb}.green-btn{background:#16a34a}.whatsapp-btn{background:#059669}.violet-btn{background:#7c3aed}.dark-btn{background:#0f172a;border:1px solid rgba(255,255,255,.18)}.danger-btn{background:#dc2626}.disabled-btn{background:#475569;color:#cbd5e1;cursor:not-allowed}.visibility-state{display:block;color:#cbd5e1;text-align:center;line-height:1.35}
.organizer-empty { padding:30px;border:1px dashed rgba(148,163,184,.35);border-radius:16px;color:#cbd5e1;text-align:center; }

@media (max-width: 1180px) {
  .org-campaign-head { grid-template-columns:minmax(260px,1fr) minmax(340px,1fr); }
  .org-toggle { grid-column:1 / -1;width:100%; }
  .org-detail-layout { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .org-actions { grid-column:1 / -1;display:grid;grid-template-columns:repeat(3,minmax(0,1fr)); }
  .org-actions h4,.org-actions .visibility-state { grid-column:1 / -1; }
}

/* Móvil */
@media (max-width: 800px) {
  .header {
    background: linear-gradient(135deg, #0f172a, #1e3a8a) !important;
  }

  .table-card {
    border-radius: 24px !important;
  }

  th,
  td {
    font-size: 12px !important;
  }

  .container { padding-left:12px !important;padding-right:12px !important; }
  .table-card { padding:15px !important; }
  .org-campaign-head { grid-template-columns:1fr;padding:16px;gap:14px; }
  .org-quick-money { grid-template-columns:1fr; }
  .org-toggle { width:100%; }
  .org-campaign-content { padding:0 14px 14px; }
  .org-metric-grid,.org-detail-layout,.org-info-grid { grid-template-columns:1fr; }
  .org-actions { display:flex; }
}

</style>
</head>

<body>

<div class="header">
  <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
    <div>
      <h1>Panel del Organizador</h1>
      <p>Consulta tus campañas, ventas y liquidación individual por campaña</p>
    </div>

    <div style="display:flex;gap:10px;flex-wrap:wrap;">
      ${organizer.verification_status === "verified" ? `
        <a
          href="/organizers/${encodeURIComponent(organizer.id)}/campanas/nueva"
          style="background:#16a34a;color:white;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:bold;"
        >
          Nueva campaña
        </a>
      ` : `
        <div role="status" style="border:1px solid rgba(251,191,36,.55);background:rgba(251,191,36,.12);color:#fef3c7;padding:10px 14px;border-radius:12px;line-height:1.4;font-weight:700;">
          Nueva campaña · Bloqueada
          <small style="display:block;color:#e2e8f0;font-weight:400;">Disponible después de la aprobación.</small>
        </div>
      `}

      <a
        href="/organizers/${organizer.id}/verificacion"
        style="background:white;color:#1d4ed8;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:bold;"
      >
        Mi verificación
      </a>

      <form action="/organizers/logout" method="POST" style="margin:0;display:inline;">
        <button
          type="submit"
          style="background:#111827;color:white;border:none;padding:12px 16px;border-radius:12px;font-weight:bold;cursor:pointer;font:inherit;"
        >
          Cerrar sesión
        </button>
      </form>
    </div>
  </div>
</div>

<div class="container">

${verificationHtml}

<div class="table-card">

<h2>Mis campañas</h2>

<div class="organizer-campaign-list">
${organizerCampaignCards || `<div class="organizer-empty">Aún no tienes campañas creadas.</div>`}
</div>

</div>

</div>

<div class="footer">
© CampaClick — Panel de campañas
</div>

<script>
document.querySelectorAll('.org-toggle').forEach(function(button) {
  button.addEventListener('click', function() {
    var card = button.closest('.org-campaign-card');
    var panel = document.getElementById(button.getAttribute('aria-controls'));
    var willOpen = button.getAttribute('aria-expanded') !== 'true';

    document.querySelectorAll('.org-campaign-card.is-open').forEach(function(openCard) {
      if (openCard === card) return;
      openCard.classList.remove('is-open');
      var openButton = openCard.querySelector('.org-toggle');
      var openPanel = openCard.querySelector('.org-campaign-content');
      if (openButton) {
        openButton.setAttribute('aria-expanded', 'false');
        var openLabel = openButton.querySelector('span:first-child');
        if (openLabel) openLabel.textContent = 'Ver detalles';
      }
      if (openPanel) openPanel.hidden = true;
    });

    card.classList.toggle('is-open', willOpen);
    button.setAttribute('aria-expanded', String(willOpen));
    panel.hidden = !willOpen;
    var label = button.querySelector('span:first-child');
    if (label) label.textContent = willOpen ? 'Ocultar detalles' : 'Ver detalles';
  });
});
</script>

</body>
</html>
`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

registerOrganizerPromotionalContentRoutes({
  app,
  supabase,
  promotionalContentService,
  sendServerError
});

app.get("/organizers/:organizerId/campanas/:rifaId/detalle", async (req, res) => {
  try {
    const { organizerId, rifaId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (String(campaign.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para ver esta campaña.");
    }

    const { data: orders, error: ordersError } = await supabase
      .from("orders")
      .select(`
        *,
        buyers(*)
      `)
      .eq("rifa_id", rifaId)
      .order("created_at", { ascending: false });

    if (ordersError) throw ordersError;

  // El panel operativo no debe mezclar ventas reales con intentos fallidos.
  // Los registros siguen en la base para conciliacion y auditoria.
  const visibleOrders = (orders || []).filter(order => {
    const paymentStatus = String(order.payment_status || "").toLowerCase();
    return !order.archived_at && !["failed", "abandoned"].includes(paymentStatus);
  });

  const archivedAttemptCount = Math.max(0, (orders || []).length - visibleOrders.length);
  const orderIds = visibleOrders.map(order => order.id);

let installmentPlans = [];

if (orderIds.length > 0) {
  for (const chunk of chunkArray(orderIds, 100)) {
    const { data: planRows, error: planRowsError } = await supabase
      .from("installment_plans")
      .select("order_id, public_token, total_amount, amount_paid, balance_due, status")
      .in("order_id", chunk);

    if (planRowsError) throw planRowsError;
    installmentPlans = installmentPlans.concat(planRows || []);
  }
}

const installmentPlanByOrderId = new Map(
  installmentPlans.map(plan => [String(plan.order_id), plan])
);

let tickets = [];

if (orderIds.length > 0) {
  let allTickets = [];

  const orderIdChunks = chunkArray(orderIds, 100);

  for (const chunk of orderIdChunks) {
    const ticketsPage = await fetchAllSupabaseRows((from, to) =>
      supabase
        .from("tickets")
        .select("*")
        .eq("rifa_id", rifaId)
        .in("order_id", chunk)
        .order("ticket_code", { ascending: true })
        .range(from, to)
    );

    allTickets = allTickets.concat(ticketsPage || []);
  }

  tickets = allTickets;
}

    const assignedOrReservedTickets = tickets.filter(ticket =>
      ["active", "reserved_installment"].includes(String(ticket.status || "active"))
    );

    const paidOrders = visibleOrders.filter(order => order.payment_status === "paid");
    const pendingOrders = visibleOrders.filter(order => order.payment_status !== "paid");
    const creditCreated = req.query.credit_created === "1";
    const creditWhatsappSent = req.query.whatsapp === "1";

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Detalle campaña - ${escapeHtml(campaign.title)}</title>

        <style>
          * {
            box-sizing: border-box;
          }

          body {
            margin: 0;
            min-height: 100vh;
            font-family: Arial, sans-serif;
            color: white;
            background:
              radial-gradient(circle at 15% 12%, rgba(37,99,235,.45), transparent 34%),
              radial-gradient(circle at 85% 18%, rgba(124,58,237,.35), transparent 34%),
              linear-gradient(135deg, #020617, #0f172a 48%, #111827);
            padding: 24px;
          }

          .container {
            max-width: 1200px;
            margin: 0 auto;
          }

          .card {
            background: rgba(15,23,42,.72);
            border: 1px solid rgba(255,255,255,.18);
            border-radius: 26px;
            padding: 24px;
            box-shadow: 0 24px 70px rgba(0,0,0,.30);
            margin-bottom: 24px;
            overflow-x: auto;
          }

          h1 {
            margin: 0;
            font-size: 34px;
          }

          h2 {
            margin-top: 0;
          }

          .subtitle {
            color: rgba(255,255,255,.72);
            line-height: 1.5;
          }

          .top-actions {
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
            margin-top: 18px;
          }

          .btn {
            display: inline-block;
            padding: 11px 15px;
            border-radius: 12px;
            color: white;
            text-decoration: none;
            font-weight: bold;
          }

          .btn-blue {
            background: #2563eb;
          }

          .btn-dark {
            background: #111827;
            border: 1px solid rgba(255,255,255,.20);
          }

          .btn-green {
            background: #16a34a;
          }

          .btn-amber {
            background: #d97706;
          }

          .metrics {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
            gap: 14px;
            margin-top: 20px;
          }

          .metric {
            background: rgba(255,255,255,.10);
            border: 1px solid rgba(255,255,255,.16);
            border-radius: 18px;
            padding: 16px;
          }

          .metric strong {
            display: block;
            font-size: 26px;
            margin-top: 8px;
            color: #93c5fd;
          }

          table {
            width: 100%;
            border-collapse: separate;
            border-spacing: 0 8px;
            min-width: 900px;
          }

          th {
            text-align: left;
            padding: 12px;
            background: rgba(30,41,59,.95);
            color: #cbd5e1;
            font-size: 12px;
            text-transform: uppercase;
          }

          td {
            padding: 12px;
            background: rgba(255,255,255,.07);
            color: #e5e7eb;
            vertical-align: top;
          }

          .badge {
            display: inline-block;
            padding: 7px 10px;
            border-radius: 999px;
            font-size: 12px;
            font-weight: bold;
          }

          .approved {
            background: rgba(34,197,94,.20);
            color: #bbf7d0;
            border: 1px solid rgba(134,239,172,.30);
          }

          .pending {
            background: rgba(245,158,11,.20);
            color: #fde68a;
            border: 1px solid rgba(253,230,138,.30);
          }

          .codes-cell {
  min-width: 360px;
  max-width: 460px;
  white-space: normal;
  overflow: visible;
}

.code-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  width: 100%;
  overflow: visible;
}

.code {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #2563eb;
  color: white;
  padding: 8px 12px;
  border-radius: 999px;
  font-weight: bold;
  font-size: 12px;
  white-space: nowrap;
  min-width: 82px;
  text-align: center;
}

          @media (max-width: 700px) {
            body {
              padding: 14px;
            }

            h1 {
              font-size: 27px;
            }

            .card {
              padding: 18px;
              border-radius: 22px;
            }
          }

.order-filters {
  margin: 18px 0 20px;
  padding: 18px;
  background: rgba(255,255,255,.10);
  border: 1px solid rgba(255,255,255,.22);
  border-radius: 20px;
  display: grid;
  grid-template-columns: minmax(220px, 1.4fr) minmax(170px, 1fr) minmax(150px, .8fr) minmax(150px, .8fr) minmax(150px, .7fr);
  gap: 14px;
  align-items: end;
}

.order-filters label {
  display: block;
  margin-bottom: 7px;
  font-weight: 900;
  color: white;
  font-size: 14px;
}

.order-filters input,
.order-filters select {
  width: 100%;
  height: 46px;
  padding: 11px 13px;
  border-radius: 13px;
  border: 1px solid rgba(255,255,255,.28);
  background: rgba(255,255,255,.94);
  color: #111827;
  font-size: 14px;
  outline: none;
}

.filter-button-box {
  display: flex;
  align-items: end;
}

.filter-button-box button {
  width: 100%;
  height: 46px;
  padding: 0 16px;
  background: #111827;
  color: white;
  border: 1px solid rgba(255,255,255,.22);
  border-radius: 13px;
  font-weight: 900;
  cursor: pointer;
  white-space: nowrap;
}

@media (max-width: 1100px) {
  .order-filters {
    grid-template-columns: 1fr 1fr;
  }

  .filter-search-box {
    grid-column: 1 / -1;
  }
}

@media (max-width: 650px) {
  .order-filters {
    grid-template-columns: 1fr;
  }

  .filter-search-box {
    grid-column: auto;
  }
}
          
        </style>
      </head>

      <body>
        <div class="container">

          <div class="card">
            <h1>Detalle de campaña</h1>

            <p class="subtitle">
              <b>${escapeHtml(campaign.title)}</b><br/>
              Premio: ${escapeHtml(campaign.prize || "-")}<br/>
              Sorteo: ${getDrawProviderLabel(campaign.draw_provider)} — ${getDrawModeLabel(campaign.draw_mode)}
            </p>

            <div class="top-actions">
              <a class="btn btn-dark" href="/organizers/${organizer.id}/panel">
                Volver al panel
              </a>

              <a class="btn btn-blue" href="/campanas/${encodeURIComponent(campaign.slug || "")}" target="_blank">
                Ver campaña pública
              </a>

              ${isLotteryCampaign(campaign) ? `
                <a class="btn btn-blue" href="/organizers/${organizer.id}/campanas/${campaign.id}/contenido-promocional">
                  Cuadrículas disponibles
                </a>
              ` : ""}

              <a class="btn btn-green" href="/resultado/${campaign.id}" target="_blank">
                Ver resultado
              </a>

              ${campaign.status === "active" ? `
                <a class="btn btn-amber" href="/organizers/${organizer.id}/campanas/${campaign.id}/venta-credito">
                  Nueva venta a crédito
                </a>
              ` : ""}
            </div>

            <div class="metrics">
              <div class="metric">
                Órdenes totales
                <strong>${visibleOrders.length}</strong>
              </div>

              <div class="metric">
                Órdenes pagadas
                <strong>${paidOrders.length}</strong>
              </div>

              <div class="metric">
                Órdenes pendientes
                <strong>${pendingOrders.length}</strong>
              </div>

              <div class="metric">
                Códigos asignados o reservados
                <strong>${assignedOrReservedTickets.length}</strong>
              </div>
            </div>

            ${archivedAttemptCount > 0 ? `
              <p style="margin:12px 0 0;color:#94a3b8;font-size:12px;">
                ${archivedAttemptCount} intento${archivedAttemptCount === 1 ? "" : "s"} no completado${archivedAttemptCount === 1 ? "" : "s"} oculto${archivedAttemptCount === 1 ? "" : "s"} de esta vista operativa.
              </p>
            ` : ""}
          </div>

          ${creditCreated ? `
            <div class="card" style="border-color:${creditWhatsappSent ? "rgba(134,239,172,.55)" : "rgba(253,230,138,.55)"};">
              <h2 style="margin-bottom:8px;">Venta a crédito creada</h2>
              <p class="subtitle" style="margin:0;">
                Los códigos quedaron reservados y el plan de pago está activo.
                ${creditWhatsappSent
                  ? "El enlace de pago fue enviado al comprador por WhatsApp."
                  : "No fue posible confirmar el envío por WhatsApp; puedes abrir el plan desde la tabla y compartir su enlace manualmente."}
              </p>
            </div>
          ` : ""}

          <div class="card">
            <h2>Órdenes y códigos de esta campaña</h2>

            <div class="order-filters">

  <div class="filter-search-box">
    <label>
      Buscar comprador o teléfono
    </label>
    <input
      id="filterSearch"
      type="text"
      placeholder="Nombre o teléfono"
    >
  </div>

  <div>
    <label>
      Estado de pago
    </label>
    <select id="filterPayment">
  <option value="">Todos</option>
  <option value="paid">Aprobados / pagados</option>
  <option value="partially_paid">Planes de cuotas activos</option>
  <option value="created">Pendientes / creados</option>
  <option value="failed">Fallidos</option>
  <option value="defaulted">Planes incumplidos</option>
</select>
  </div>

  <div>
    <label>
      WhatsApp
    </label>
    <select id="filterWhatsapp">
      <option value="">Todos</option>
      <option value="enviado">Enviados</option>
      <option value="pendiente">Pendientes</option>
    </select>
  </div>

  <div>
    <label>
      Códigos
    </label>
    <select id="filterCodes">
      <option value="">Todos</option>
      <option value="con">Con códigos asignados</option>
      <option value="sin">Sin códigos asignados</option>
    </select>
  </div>

  <div class="filter-button-box">
    <button type="button" onclick="clearOrderFilters()">
      Limpiar filtros
    </button>
  </div>

</div>

<div
  id="filterResultCount"
  style="margin-bottom:12px;color:white;font-weight:bold;"
>
</div>

            <table>
            <thead>
                <tr>
                  <th>Comprador</th>
                  <th>Teléfono</th>
                  <th>Cantidad</th>
                  <th>Total</th>
                  <th>Pago</th>
                  <th>Origen</th>
                  <th>WhatsApp</th>
                  <th>Fecha</th>
                  <th>Códigos asignados</th>
                  <th>Acción</th>
                </tr>
              </thead>

              <tbody>
                ${
                  visibleOrders.length > 0
                    ? visibleOrders.map(order => {
                        const installmentPlan = installmentPlanByOrderId.get(String(order.id));
                        const isInstallmentOrder = order.payment_mode === "installments" || Boolean(installmentPlan);
                        const orderTickets = tickets
  .filter(ticket =>
    String(ticket.order_id) === String(order.id) &&
    ["active", "reserved_installment"].includes(String(ticket.status || "active"))
  )
  .sort((a, b) => {
    const codeA = String(a.ticket_code || "");
    const codeB = String(b.ticket_code || "");
    return codeA.localeCompare(codeB, "es", { numeric: true });
  });

const expectedQty = Number(order.qty || 0);
const assignedQty = orderTickets.length;
const totalAmount = isInstallmentOrder
  ? Number(installmentPlan?.total_amount || 0) ||
    Number(order.amount_paid || 0) + Number(order.balance_due || 0) ||
    Number(order.subtotal || 0)
  : Number(order.total_paid || order.subtotal || 0);
const paidAmount = isInstallmentOrder
  ? Number(installmentPlan?.amount_paid ?? order.amount_paid ?? order.total_paid ?? 0)
  : Number(order.total_paid || 0);
const balanceDue = isInstallmentOrder
  ? Number(installmentPlan?.balance_due ?? order.balance_due ?? Math.max(0, totalAmount - paidAmount))
  : 0;
const paymentStatusText = order.payment_status === "paid"
  ? "Pagado"
  : order.payment_status === "partially_paid"
    ? "Plan activo"
    : order.payment_status === "defaulted"
      ? "Plan incumplido"
      : order.payment_status === "created"
        ? "Pendiente"
        : order.payment_status === "failed"
          ? "Fallido"
          : String(order.payment_status || "Pendiente");
const orderSourceText = order.order_source === "organizer_credit"
  ? "Crédito organizador"
  : "Venta pública";

                        return `
  <tr
    class="order-row"
    data-buyer="${String(order.buyers?.full_name || "").toLowerCase()}"
    data-phone="${String(order.buyers?.phone || "").replace(/\D/g, "")}"
    data-payment="${String(order.payment_status || "").toLowerCase()}"
    data-whatsapp="${order.whatsapp_sent ? "enviado" : "pendiente"}"
    data-codes="${orderTickets.length > 0 ? "con" : "sin"}"
  >
                            <td>
  <div style="font-weight:bold;">
    ${escapeHtml(order.buyers?.full_name || "-")}
  </div>

  <div style="margin-top:5px;font-size:11px;color:#cbd5e1;">
    Orden: ${String(order.id || "").slice(0, 8)}
  </div>
</td>
                            <td>${escapeHtml(maskPhone(order.buyers?.phone || ""))}</td>
                            <td>${Number(order.qty || 0)}</td>
                            <td>
                              <b>${moneyCOP(totalAmount)}</b>
                              ${isInstallmentOrder ? `
                                <div style="margin-top:5px;font-size:11px;color:#bbf7d0;">
                                  Pagado: ${moneyCOP(paidAmount)}
                                </div>
                                <div style="margin-top:2px;font-size:11px;color:#fde68a;">
                                  Saldo: ${moneyCOP(balanceDue)}
                                </div>
                              ` : ""}
                            </td>

                            <td>
                              <span class="badge ${order.payment_status === "paid" ? "approved" : "pending"}">
                                ${escapeHtml(paymentStatusText)}
                              </span>
                            </td>

                            <td>
                              <span class="badge ${order.order_source === "organizer_credit" ? "pending" : "approved"}">
                                ${escapeHtml(orderSourceText)}
                              </span>
                            </td>

                            <td>
                              <span class="badge ${order.whatsapp_sent ? "approved" : "pending"}">
                                ${order.whatsapp_sent ? "enviado" : "pendiente"}
                              </span>
                            </td>

                            <td>
                              ${new Date(order.created_at).toLocaleString("es-CO")}
                            </td>

                           <td class="codes-cell">
  <div style="margin-bottom:8px;font-size:12px;font-weight:bold;color:#cbd5e1;">
    ${assignedQty} / ${expectedQty} códigos
  </div>

  ${
    orderTickets.length > 0
      ? `
        <div class="code-list">
          ${orderTickets.map(ticket => `
            <span class="code">
              ${escapeHtml(ticket.combination || ticket.ticket_code || "-")}
            </span>
          `).join("")}
        </div>

        ${orderTickets.some(ticket => String(ticket.status) === "reserved_installment") ? `
          <div style="margin-top:8px;color:#fde68a;font-size:12px;font-weight:bold;">
            Reservado por plan de cuotas
          </div>
        ` : ""}

        ${
          assignedQty !== expectedQty
            ? `
              <div style="margin-top:8px;color:#fecaca;font-size:12px;font-weight:bold;line-height:1.4;">
                Atención: esta orden no muestra la cantidad completa de códigos.
              </div>
            `
            : ""
        }
      `
      : `
        <span style="color:#cbd5e1;font-size:12px;">
          Sin códigos asignados
        </span>
      `
  }
</td>

                            <td>
                              ${
                                order.payment_status === "paid"
                                  ? `
                                    <form method="POST" action="/organizers/${organizer.id}/ordenes/${order.id}/reenviar-whatsapp">
                                      <button
                                        type="submit"
                                        onclick="return confirm('¿Reenviar los códigos por WhatsApp a este comprador?');"
                                        style="
                                          padding:9px 12px;
                                          background:#16a34a;
                                          color:white;
                                          border:none;
                                          border-radius:10px;
                                          font-weight:bold;
                                          cursor:pointer;
                                          font-size:13px;
                                          white-space:nowrap;
                                        ">
                                        Reenviar códigos
                                      </button>
                                    </form>
                                  `
                                  : isInstallmentOrder && installmentPlan?.public_token
                                    ? `
                                      <div style="display:grid;gap:7px;">
                                        <a
                                          href="/cuotas/${encodeURIComponent(installmentPlan.public_token)}"
                                          target="_blank"
                                          style="display:inline-block;padding:9px 12px;background:#2563eb;color:white;text-decoration:none;border-radius:10px;font-weight:bold;font-size:13px;white-space:nowrap;text-align:center;"
                                        >
                                          Ver plan de cuotas
                                        </a>
                                        <form method="POST" action="/organizers/${organizer.id}/ordenes/${order.id}/reenviar-plan">
                                          <button type="submit" style="width:100%;padding:9px 12px;background:#d97706;color:white;border:0;border-radius:10px;font-weight:bold;font-size:13px;cursor:pointer;white-space:nowrap;">
                                            Reenviar enlace
                                          </button>
                                        </form>
                                      </div>
                                    `
                                  : `
                                    <span style="color:#9ca3af;font-size:12px;">
                                      No disponible
                                    </span>
                                  `
                              }
                            </td>
                          </tr>
                        `;
                      }).join("")
                    : `
                      <tr>
                        <td colspan="10" style="padding:18px;text-align:center;color:#cbd5e1;">
                          Esta campaña aún no tiene órdenes registradas.
                        </td>
                      </tr>
                    `
                }
              </tbody>
            </table>
          </div>

        </div>

<script>
  function applyOrderFilters() {
    const searchValue = String(document.getElementById("filterSearch")?.value || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();

    const cleanSearchPhone = searchValue.replace(/\D/g, "");

    const paymentValue = String(document.getElementById("filterPayment")?.value || "").toLowerCase();
    const whatsappValue = String(document.getElementById("filterWhatsapp")?.value || "").toLowerCase();
    const codesValue = String(document.getElementById("filterCodes")?.value || "").toLowerCase();

    const rows = document.querySelectorAll(".order-row");

    let visibleCount = 0;

    rows.forEach(row => {
      const buyer = String(row.dataset.buyer || "").toLowerCase();
      const phone = String(row.dataset.phone || "");
      const payment = String(row.dataset.payment || "").toLowerCase();
      const whatsapp = String(row.dataset.whatsapp || "").toLowerCase();
      const codes = String(row.dataset.codes || "").toLowerCase();

      let show = true;

      if (searchValue) {
        const matchBuyer = buyer.includes(searchValue);
        const matchPhone = cleanSearchPhone && phone.includes(cleanSearchPhone);

        if (!matchBuyer && !matchPhone) {
          show = false;
        }
      }

      if (paymentValue && payment !== paymentValue) {
        show = false;
      }

      if (whatsappValue && whatsapp !== whatsappValue) {
        show = false;
      }

      if (codesValue && codes !== codesValue) {
        show = false;
      }

      row.style.display = show ? "" : "none";

      if (show) {
        visibleCount++;
      }
    });

    const counter = document.getElementById("filterResultCount");

    if (counter) {
      counter.textContent = "Registros visibles: " + visibleCount + " de " + rows.length;
    }
  }

  function clearOrderFilters() {
    const search = document.getElementById("filterSearch");
    const payment = document.getElementById("filterPayment");
    const whatsapp = document.getElementById("filterWhatsapp");
    const codes = document.getElementById("filterCodes");

    if (search) search.value = "";
    if (payment) payment.value = "";
    if (whatsapp) whatsapp.value = "";
    if (codes) codes.value = "";

    applyOrderFilters();
  }

  document.addEventListener("DOMContentLoaded", () => {
    ["filterSearch", "filterPayment", "filterWhatsapp", "filterCodes"].forEach(id => {
      const element = document.getElementById(id);

      if (!element) return;

      element.addEventListener("input", applyOrderFilters);
      element.addEventListener("change", applyOrderFilters);
    });

    applyOrderFilters();
  });
</script>
        
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/organizers/:organizerId/campanas/:rifaId/venta-credito", async (req, res) => {
  try {
    const { organizerId, rifaId } = req.params;

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError || !organizer) {
      return res.status(404).send("Organizador no encontrado.");
    }

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError || !campaign) {
      return res.status(404).send("Campaña no encontrada.");
    }

    if (String(campaign.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para crear ventas en esta campaña.");
    }

    if (campaign.status !== "active") {
      return res.status(400).send("Solo puedes crear ventas a crédito en campañas activas.");
    }

    const minimumCreditQty = getMinimumQtyByPrice(campaign.price_per_ticket);
    const today = getTodayInBogota();
    const cutoffDate = getInstallmentCutoffDate(campaign.draw_date);

    if (!cutoffDate || cutoffDate < today) {
      return res.status(400).send("Ya no hay tiempo disponible para crear un crédito antes del sorteo.");
    }

    const financialMaximum = getFinancialMaxInstallmentsPerTicket(
      campaign.price_per_ticket
    );
    const availableDates = getAvailableInstallmentDates(
      campaign.draw_date,
      financialMaximum
    );
    const maximumInstallments = Math.max(
      1,
      Math.min(financialMaximum, availableDates.length)
    );
    const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0);
    const suggestedDueDate = endOfMonth > cutoffDate ? cutoffDate : endOfMonth;
    const lotteryDigits = getLotteryDigitsByDrawMode(campaign.draw_mode);
    let availableCreditLotteryNumbers = [];

    if (isLotteryCampaign(campaign)) {
      const existingTickets = await fetchAllSupabaseRows((from, to) =>
        supabase
          .from("tickets")
          .select("combination")
          .eq("rifa_id", campaign.id)
          .in("status", ["active", "reserved_installment"])
          .range(from, to)
      );
      const reservedNumbers = await getReservedLotteryNumbers(campaign.id);
      const unavailableSet = new Set([
        ...(existingTickets || []).map(ticket => String(ticket.combination || "")),
        ...reservedNumbers
      ]);

      availableCreditLotteryNumbers = getAllLotteryNumbersByDrawMode(
        campaign.draw_mode
      ).filter(number => !unavailableSet.has(number));
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Nueva venta a crédito - CampaClick</title>
        <style>
          *{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif;background:#f3f6fb;color:#111827;padding:24px}.wrap{max-width:820px;margin:auto}.card{background:#fff;border-radius:22px;padding:26px;box-shadow:0 14px 40px rgba(15,23,42,.10)}h1{margin:0 0 8px}.subtitle{color:#64748b;line-height:1.5;margin:0 0 22px}.notice{padding:14px;border-radius:13px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;line-height:1.5;margin-bottom:20px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:15px}.field{margin-bottom:15px}.field.full{grid-column:1/-1}label{display:block;font-weight:800;margin-bottom:7px;font-size:14px}input,select{width:100%;padding:13px 14px;border:1px solid #cbd5e1;border-radius:12px;font:inherit;background:#fff}small{display:block;color:#64748b;line-height:1.45;margin-top:6px}.availability-actions{display:flex;gap:9px;margin-top:10px;flex-wrap:wrap}.availability-button{border:0;border-radius:11px;background:#2563eb;color:#fff;padding:12px 15px;font-weight:900;cursor:pointer}.availability-button.random{background:#d97706}.availability-button:disabled{opacity:.6;cursor:wait}.availability-results{display:none;margin-top:10px;padding:13px;border-radius:12px;border:1px solid #cbd5e1;background:#f8fafc}.availability-results.show{display:block}.availability-list{display:flex;gap:7px;flex-wrap:wrap;margin-top:9px}.availability-chip{display:inline-flex;padding:7px 10px;border-radius:999px;font-weight:900;font-size:13px}.availability-chip.available{background:#dcfce7;color:#166534;border:1px solid #86efac}.availability-chip.unavailable{background:#fee2e2;color:#991b1b;border:1px solid #fecaca}.availability-message{font-size:13px;font-weight:800;line-height:1.45}.number-board-details{margin-top:12px;border:1px solid #bfdbfe;border-radius:14px;background:#eff6ff;overflow:hidden}.number-board-details summary{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 15px;color:#1e3a8a;font-weight:900;cursor:pointer;list-style:none}.number-board-details summary::-webkit-details-marker{display:none}.number-board-details summary::after{content:'＋';font-size:20px}.number-board-details[open] summary::after{content:'−'}.number-board-help{padding:0 14px 10px;color:#475569;font-size:12px}.credit-number-board{display:grid;grid-template-columns:repeat(auto-fill,minmax(64px,1fr));gap:8px;max-height:360px;overflow-y:auto;padding:10px 12px 14px}.credit-number-option{cursor:pointer}.credit-number-option input{display:none}.credit-number-option span{display:block;padding:10px 7px;border-radius:11px;text-align:center;font-weight:900;background:#fff;color:#1e3a8a;border:1px solid #bfdbfe}.credit-number-option input:checked+span{background:linear-gradient(135deg,#16a34a,#2563eb);color:#fff;border-color:#166534;transform:scale(1.03)}.check{display:flex;align-items:flex-start;gap:10px;padding:14px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:13px}.check input{width:auto;margin-top:3px}.check label{margin:0;line-height:1.45}.actions{display:flex;gap:10px;margin-top:20px;flex-wrap:wrap}.button,.back{padding:14px 18px;border-radius:12px;font-weight:900;text-decoration:none;text-align:center}.button{border:0;background:#d97706;color:#fff;cursor:pointer;flex:1}.back{background:#111827;color:#fff}.summary{padding:14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:13px;margin-bottom:18px;line-height:1.6}@media(max-width:650px){body{padding:12px}.card{padding:20px}.grid{grid-template-columns:1fr}.field.full{grid-column:auto}.actions{display:grid}.button,.back{width:100%}.availability-actions{display:grid}.availability-button{width:100%}}
        </style>
      </head>
      <body>
        <main class="wrap">
          <section class="card">
            <h1>Nueva venta a crédito</h1>
            <p class="subtitle">Crea una orden autorizada por ti, reserva los códigos inmediatamente y envía al comprador su enlace de pago por WhatsApp.</p>

            <div class="summary">
              <b>${escapeHtml(campaign.title)}</b><br/>
              Valor por código: ${moneyCOP(campaign.price_per_ticket)} · Disponibles: ${Number(campaign.available_tickets || 0)}<br/>
              Fecha límite del último pago: ${escapeHtml(formatDateOnly(cutoffDate))}
            </div>

            <div class="notice">
              Los códigos quedarán reservados sin pago inicial. Si una cuota no se paga, habrá cinco días calendario de gracia; después se liberarán automáticamente.
            </div>

            <form method="POST" action="/organizers/${organizer.id}/campanas/${campaign.id}/venta-credito">
              <div class="grid">
                <div class="field">
                  <label>Nombre del comprador</label>
                  <input type="text" name="buyer_name" maxlength="120" required>
                </div>
                <div class="field">
                  <label>Teléfono de WhatsApp</label>
                  <input type="tel" name="buyer_phone" inputmode="numeric" placeholder="3001234567" maxlength="18" required>
                </div>
                <div class="field">
                  <label>Correo electrónico (opcional)</label>
                  <input type="email" name="buyer_email" maxlength="254">
                </div>
                <div class="field">
                  <label>Cantidad de códigos</label>
                  <input type="number" name="qty" min="${minimumCreditQty}" max="20" value="${minimumCreditQty}" required>
                  <small>Compra mínima para esta campaña: ${minimumCreditQty} códigos.</small>
                </div>

                ${isLotteryCampaign(campaign) ? `
                  <div class="field full">
                    <label>Números escogidos</label>
                    <input id="selectedNumbersInput" type="text" name="selected_numbers" required placeholder="Ejemplo: ${lotteryDigits === 2 ? "07, 25" : lotteryDigits === 3 ? "007, 125" : "0007, 8125"}">
                    <small>Escribe uno o varios números separados por coma. Cada número debe tener ${lotteryDigits} cifras.</small>
                    <div class="availability-actions">
                      <button id="checkNumbersButton" class="availability-button" type="button">Verificar disponibilidad</button>
                      <button id="randomNumbersButton" class="availability-button random" type="button">Elegir al azar</button>
                    </div>
                    <div id="availabilityResults" class="availability-results" aria-live="polite"></div>
                    <details class="number-board-details">
                      <summary>Ver números disponibles (${availableCreditLotteryNumbers.length})</summary>
                      <div class="number-board-help">Selecciona directamente uno o varios números. La cantidad de códigos se actualizará automáticamente.</div>
                      <div id="creditNumberBoard" class="credit-number-board">
                        ${availableCreditLotteryNumbers.map(number => `
                          <label class="credit-number-option">
                            <input type="checkbox" data-number="${number}" value="${number}">
                            <span>${number}</span>
                          </label>
                        `).join("")}
                      </div>
                    </details>
                  </div>
                ` : `
                  <div class="field full">
                    <label>Combinaciones Baloto</label>
                    <div style="padding:13px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;color:#166534;">
                      Se generarán automáticamente y quedarán reservadas al crear la venta.
                    </div>
                  </div>
                `}

                <div class="field">
                  <label>Número de pagos</label>
                  <select name="installment_count" required>
                    ${Array.from({ length: maximumInstallments }, (_, index) => index + 1).map(count => `
                      <option value="${count}">${count === 1 ? "1 pago futuro" : `${count} cuotas mensuales`}</option>
                    `).join("")}
                  </select>
                  <small>Máximo disponible para esta campaña: ${maximumInstallments}.</small>
                </div>
                <div class="field">
                  <label>Fecha del primer pago</label>
                  <input type="date" name="first_due_date" min="${formatDateOnly(today)}" max="${formatDateOnly(cutoffDate)}" value="${formatDateOnly(suggestedDueDate)}" required>
                  <small>Las cuotas siguientes vencerán cada mes en el mismo día, ajustado al último día del mes cuando corresponda.</small>
                </div>

                <div class="field full">
                  <div class="check">
                    <input id="privacyAuthorization" type="checkbox" name="customer_privacy_authorization_confirmed" value="true" required>
                    <label for="privacyAuthorization">
                      Confirmo que el comprador solicitó esta orden y autorizó el tratamiento de sus datos conforme a la
                      <a href="/politica-privacidad" target="_blank" rel="noopener noreferrer">política de privacidad</a>.
                    </label>
                  </div>
                </div>

                <div class="field full">
                  <div class="check">
                    <input id="whatsappAuthorization" type="checkbox" name="customer_whatsapp_authorization_confirmed" value="true" required>
                    <label for="whatsappAuthorization">
                      Confirmo que el comprador autorizó recibir por WhatsApp mensajes operativos sobre pagos, códigos, vencimientos y resultado; no publicidad.
                    </label>
                  </div>
                </div>
              </div>

              <div class="actions">
                <a class="back" href="/organizers/${organizer.id}/campanas/${campaign.id}/detalle">Cancelar</a>
                <button class="button" type="submit" onclick="return confirm('¿Crear esta venta a crédito y reservar los códigos ahora?');">Crear crédito y enviar enlace</button>
              </div>
            </form>
          </section>
        </main>
        ${isLotteryCampaign(campaign) ? `
          <script>
            (function () {
              const input = document.getElementById("selectedNumbersInput");
              const button = document.getElementById("checkNumbersButton");
              const randomButton = document.getElementById("randomNumbersButton");
              const resultsBox = document.getElementById("availabilityResults");
              const qtyInput = document.querySelector('input[name="qty"]');
              const boardInputs = Array.from(
                document.querySelectorAll('#creditNumberBoard input[data-number]')
              );
              let lastVerifiedValue = "";

              function escapeText(value) {
                return String(value || "")
                  .replace(/&/g, "&amp;")
                  .replace(/</g, "&lt;")
                  .replace(/>/g, "&gt;")
                  .replace(/"/g, "&quot;")
                  .replace(/'/g, "&#039;");
              }

              function showMessage(message, isError) {
                resultsBox.classList.add("show");
                resultsBox.innerHTML = '<div class="availability-message" style="color:' + (isError ? '#991b1b' : '#334155') + ';">' + escapeText(message) + '</div>';
              }

              function clearVerification() {
                lastVerifiedValue = "";
                resultsBox.classList.remove("show");
                resultsBox.innerHTML = "";
              }

              function syncSelectionFromBoard() {
                const selected = boardInputs
                  .filter(boardInput => boardInput.checked)
                  .map(boardInput => boardInput.dataset.number);

                input.value = selected.join(", ");

                if (qtyInput) {
                  qtyInput.value = String(Math.max(1, selected.length));
                }

                clearVerification();
              }

              function secureRandomIndex(maximum) {
                if (!window.crypto || !window.crypto.getRandomValues) {
                  return Math.floor(Math.random() * maximum);
                }

                const range = 0x100000000;
                const limit = range - (range % maximum);
                const values = new Uint32Array(1);
                let value;

                do {
                  window.crypto.getRandomValues(values);
                  value = values[0];
                } while (value >= limit);

                return value % maximum;
              }

              input.addEventListener("input", function () {
                if (input.value.trim() !== lastVerifiedValue) {
                  boardInputs.forEach(boardInput => {
                    boardInput.checked = false;
                  });
                  clearVerification();
                }
              });

              boardInputs.forEach(boardInput => {
                boardInput.addEventListener("change", function () {
                  const selectedCount = boardInputs.filter(item => item.checked).length;

                  if (selectedCount > 20) {
                    boardInput.checked = false;
                    showMessage("Puedes seleccionar máximo 20 números por venta.", true);
                    return;
                  }

                  syncSelectionFromBoard();
                });
              });

              randomButton.addEventListener("click", function () {
                const requestedQuantity = Number(qtyInput?.value || 1);

                if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 20) {
                  showMessage("Escribe una cantidad entre 1 y 20 antes de elegir al azar.", true);
                  return;
                }

                if (boardInputs.length < requestedQuantity) {
                  showMessage("No hay suficientes números disponibles para esa cantidad.", true);
                  return;
                }

                const shuffled = [...boardInputs];

                for (let index = shuffled.length - 1; index > 0; index--) {
                  const randomIndex = secureRandomIndex(index + 1);
                  [shuffled[index], shuffled[randomIndex]] = [shuffled[randomIndex], shuffled[index]];
                }

                boardInputs.forEach(boardInput => {
                  boardInput.checked = false;
                });
                shuffled.slice(0, requestedQuantity).forEach(boardInput => {
                  boardInput.checked = true;
                });

                syncSelectionFromBoard();
                button.click();
              });

              button.addEventListener("click", async function () {
                const rawNumbers = input.value.trim();

                if (!rawNumbers) {
                  showMessage("Escribe al menos un número para verificar.", true);
                  return;
                }

                button.disabled = true;
                button.textContent = "Verificando...";

                try {
                  const endpoint = "/organizers/${organizer.id}/campanas/${campaign.id}/verificar-numeros?numbers=" + encodeURIComponent(rawNumbers);
                  const response = await fetch(endpoint, {
                    headers: { Accept: "application/json" },
                    credentials: "same-origin"
                  });
                  const payload = await response.json().catch(() => null);

                  if (!payload) {
                    throw new Error("La sesión pudo haber vencido. Recarga la página e inicia sesión nuevamente.");
                  }

                  if (!response.ok) {
                    throw new Error(payload.error || "No fue posible verificar los números.");
                  }

                  const availableCount = payload.results.filter(item => item.available).length;
                  const allAvailable = availableCount === payload.results.length && payload.capacity_available;

                  boardInputs.forEach(boardInput => {
                    boardInput.checked = payload.results.some(
                      item => item.available && item.number === boardInput.dataset.number
                    );
                  });

                  if (allAvailable) {
                    input.value = payload.results.map(item => item.number).join(", ");
                    lastVerifiedValue = input.value.trim();

                    if (qtyInput && payload.results.length <= 20) {
                      qtyInput.value = String(payload.results.length);
                    }
                  } else {
                    lastVerifiedValue = rawNumbers;
                  }

                  const message = allAvailable
                    ? "Todos los números están disponibles. La cantidad de códigos se ajustó automáticamente."
                    : "Uno o varios números no están disponibles. Corrige la selección antes de crear la venta.";
                  const chips = payload.results.map(item =>
                    '<span class="availability-chip ' + (item.available ? 'available' : 'unavailable') + '">' +
                    escapeText(item.number) + (item.available ? ' · Disponible' : ' · No disponible') +
                    '</span>'
                  ).join("");

                  resultsBox.classList.add("show");
                  resultsBox.innerHTML =
                    '<div class="availability-message" style="color:' + (allAvailable ? '#166534' : '#991b1b') + ';">' +
                    escapeText(message) +
                    '</div><div class="availability-list">' + chips + '</div>';
                } catch (error) {
                  showMessage(error.message || "No fue posible verificar los números.", true);
                } finally {
                  button.disabled = false;
                  button.textContent = "Verificar disponibilidad";
                }
              });
            })();
          </script>
        ` : ""}
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error, "Error mostrando venta a crédito");
  }
});

app.get("/organizers/:organizerId/campanas/:rifaId/verificar-numeros", async (req, res) => {
  try {
    const { organizerId, rifaId } = req.params;

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("id, profile_id")
      .eq("id", organizerId)
      .single();

    if (organizerError || !organizer) {
      return res.status(404).json({ ok: false, error: "Organizador no encontrado." });
    }

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("id, owner_id, draw_mode, draw_provider, available_tickets, status")
      .eq("id", rifaId)
      .single();

    if (campaignError || !campaign) {
      return res.status(404).json({ ok: false, error: "Campaña no encontrada." });
    }

    if (String(campaign.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).json({ ok: false, error: "No tienes permiso para consultar esta campaña." });
    }

    if (campaign.status !== "active" || !isLotteryCampaign(campaign)) {
      return res.status(400).json({ ok: false, error: "La verificación solo está disponible para campañas activas de lotería." });
    }

    const rawNumbers = String(req.query.numbers || "")
      .split(/[\s,;]+/)
      .map(value => value.trim())
      .filter(Boolean);

    if (rawNumbers.length < 1 || rawNumbers.length > 20) {
      return res.status(400).json({ ok: false, error: "Puedes verificar entre 1 y 20 números a la vez." });
    }

    let normalizedNumbers;

    try {
      normalizedNumbers = rawNumbers.map(value =>
        normalizeManualLotteryNumber(campaign.draw_mode, value)
      );
    } catch (normalizationError) {
      return res.status(400).json({ ok: false, error: normalizationError.message });
    }

    if (new Set(normalizedNumbers).size !== normalizedNumbers.length) {
      return res.status(400).json({ ok: false, error: "No puedes verificar números repetidos." });
    }

    const { data: usedTickets, error: usedTicketsError } = await supabase
      .from("tickets")
      .select("combination")
      .eq("rifa_id", campaign.id)
      .in("status", ["active", "reserved_installment"])
      .in("combination", normalizedNumbers);

    if (usedTicketsError) throw usedTicketsError;

    const unavailableNumbers = new Set(
      (usedTickets || []).map(ticket => String(ticket.combination || ""))
    );
    const temporarilyReservedNumbers = new Set(
      await getReservedLotteryNumbers(campaign.id)
    );

    for (const number of normalizedNumbers) {
      if (temporarilyReservedNumbers.has(number)) {
        unavailableNumbers.add(number);
      }
    }

    const capacityAvailable = normalizedNumbers.length <= Number(
      campaign.available_tickets || 0
    );

    return res.json({
      ok: true,
      capacity_available: capacityAvailable,
      available_tickets: Number(campaign.available_tickets || 0),
      results: normalizedNumbers.map(number => ({
        number,
        available: capacityAvailable && !unavailableNumbers.has(number)
      }))
    });
  } catch (error) {
    const incidentId = crypto.randomBytes(6).toString("hex");
    console.error(`[${incidentId}] Error verificando números de crédito:`, error);

    return res.status(500).json({
      ok: false,
      error: `No fue posible verificar los números. Código: ${incidentId}`
    });
  }
});

app.post(
  "/organizers/:organizerId/campanas/:rifaId/venta-credito",
  organizerCreditSaleLimiter,
  async (req, res) => {
    let createdOrder = null;
    let createdCampaign = null;

    try {
      const { organizerId, rifaId } = req.params;
      const buyerName = String(req.body.buyer_name || "").trim();
      const cleanBuyerPhone = String(req.body.buyer_phone || "").replace(/\D/g, "");
      const buyerEmail = String(req.body.buyer_email || "").trim().toLowerCase();
      const qty = Number(req.body.qty || 0);
      const installmentCount = Number(req.body.installment_count || 1);
      const firstDueDate = String(req.body.first_due_date || "").trim();
      const privacyAuthorizationConfirmed =
        req.body.customer_privacy_authorization_confirmed === "true";
      const whatsappAuthorizationConfirmed =
        req.body.customer_whatsapp_authorization_confirmed === "true";

      if (!buyerName || buyerName.length > 120) {
        return res.status(400).send("El nombre del comprador no es válido.");
      }

      if (cleanBuyerPhone.length < 10 || cleanBuyerPhone.length > 15) {
        return res.status(400).send("El teléfono del comprador no es válido.");
      }

      if (buyerEmail && !isValidEmailAddress(buyerEmail)) {
        return res.status(400).send("El correo electrónico no es válido.");
      }

      if (!privacyAuthorizationConfirmed || !whatsappAuthorizationConfirmed) {
        return res.status(400).send(
          "Debes confirmar por separado la autorización de datos y de mensajes operativos del comprador."
        );
      }

      if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
        return res.status(400).send("La cantidad de códigos debe estar entre 1 y 20.");
      }

      const { data: organizer, error: organizerError } = await supabase
        .from("organizers")
        .select("*")
        .eq("id", organizerId)
        .single();

      if (organizerError || !organizer) {
        return res.status(404).send("Organizador no encontrado.");
      }

      const { data: campaign, error: campaignError } = await supabase
        .from("rifas")
        .select("*")
        .eq("id", rifaId)
        .single();

      if (campaignError || !campaign) {
        return res.status(404).send("Campaña no encontrada.");
      }

      createdCampaign = campaign;

      if (String(campaign.owner_id) !== String(organizer.profile_id)) {
        return res.status(403).send("No tienes permiso para crear ventas en esta campaña.");
      }

      if (campaign.status !== "active") {
        return res.status(400).send("Solo puedes crear ventas a crédito en campañas activas.");
      }

      const minimumCreditQty = getMinimumQtyByPrice(campaign.price_per_ticket);

      if (qty < minimumCreditQty) {
        return res.status(400).send(`Para esta campaña debes vender mínimo ${minimumCreditQty} códigos promocionales por orden.`);
      }

      if (qty > Number(campaign.available_tickets || 0)) {
        return res.status(400).send("No hay suficientes códigos disponibles para esta venta.");
      }

      let selectedNumbers = [];

      if (isLotteryCampaign(campaign)) {
        selectedNumbers = String(req.body.selected_numbers || "")
          .split(/[\s,;]+/)
          .map(value => value.trim())
          .filter(Boolean);

        try {
          selectedNumbers = validateManualLotterySelection(
            campaign.draw_mode,
            selectedNumbers,
            qty
          );
        } catch (selectionError) {
          return res.status(400).send(selectionError.message);
        }

        const { data: usedTickets, error: usedTicketsError } = await supabase
          .from("tickets")
          .select("combination")
          .eq("rifa_id", campaign.id)
          .in("status", ["active", "reserved_installment"])
          .in("combination", selectedNumbers);

        if (usedTicketsError) throw usedTicketsError;

        const temporarilyReservedNumbers = new Set(
          await getReservedLotteryNumbers(campaign.id)
        );
        const unavailableNumbers = new Set([
          ...(usedTickets || []).map(ticket => String(ticket.combination || "")),
          ...selectedNumbers.filter(number => temporarilyReservedNumbers.has(number))
        ]);

        if (unavailableNumbers.size > 0) {
          return res.status(409).send(
            `Los siguientes números ya no están disponibles: ${[...unavailableNumbers].join(", ")}`
          );
        }
      }

      let schedule;

      try {
        schedule = buildOrganizerCreditSchedule(
          campaign,
          installmentCount,
          qty,
          firstDueDate
        );
      } catch (scheduleError) {
        return res.status(400).send(scheduleError.message);
      }

      let buyer = null;
      const { data: existingBuyer, error: existingBuyerError } = await supabase
        .from("buyers")
        .select("*")
        .eq("phone", cleanBuyerPhone)
        .maybeSingle();

      if (existingBuyerError) throw existingBuyerError;

      if (existingBuyer) {
        buyer = existingBuyer;
      } else {
        const { data: newBuyer, error: newBuyerError } = await supabase
          .from("buyers")
          .insert({
            full_name: buyerName,
            phone: cleanBuyerPhone,
            email: buyerEmail || null
          })
          .select()
          .single();

        if (newBuyerError) throw newBuyerError;
        buyer = newBuyer;
      }

      const subtotal = qty * Number(campaign.price_per_ticket || 0);
      const authorizationAt = new Date().toISOString();
      const { data: order, error: orderError } = await supabase
        .from("orders")
        .insert({
          rifa_id: campaign.id,
          buyer_id: buyer.id,
          qty,
          subtotal,
          total_paid: 0,
          amount_paid: 0,
          balance_due: subtotal,
          commission: 0,
          payment_status: "partially_paid",
          payment_mode: "installments",
          installment_count: installmentCount,
          selected_numbers: selectedNumbers.length > 0 ? selectedNumbers : null,
          order_source: "organizer_credit",
          created_by_organizer_id: organizer.id,
          customer_authorization_confirmed: true,
          customer_authorization_at: authorizationAt
        })
        .select()
        .single();

      if (orderError) throw orderError;
      createdOrder = order;

      await recordLegalConsent({
        req,
        actorType: "buyer",
        actorId: buyer.id,
        orderId: order.id,
        source: "organizer_credit_sale",
        purposes: [
          "orden_solicitada_al_organizador",
          "administrar_plan_de_pagos",
          "reservar_y_asignar_codigos",
          "mensajes_operativos_whatsapp"
        ]
      });

      if (isLotteryCampaign(campaign) && selectedNumbers.length > 0) {
        await reserveLotteryNumbersForOrder({
          rifaId: campaign.id,
          orderId: order.id,
          phone: cleanBuyerPhone,
          selectedNumbers
        });
      }

      const finalInstallment = schedule[schedule.length - 1];
      const { data: plan, error: planError } = await supabase
        .from("installment_plans")
        .insert({
          order_id: order.id,
          total_amount: subtotal,
          installment_count: installmentCount,
          paid_installments: 0,
          amount_paid: 0,
          balance_due: subtotal,
          status: "active",
          final_due_date: finalInstallment.dueDate,
          grace_days: 5
        })
        .select()
        .single();

      if (planError) throw planError;

      const { data: schedules, error: schedulesError } = await supabase
        .from("installment_schedules")
        .insert(schedule.map(item => ({
          plan_id: plan.id,
          order_id: order.id,
          installment_number: item.installmentNumber,
          amount: item.amount,
          due_date: item.dueDate,
          grace_deadline: item.graceDeadline,
          status: "pending"
        })))
        .select();

      if (schedulesError) throw schedulesError;

      await assignTicketsToOrder(order.id, [], "reserved_installment");
      await markLotteryReservationsAsCompleted(order.id);
      await reconcileCampaignCounters(campaign.id);

      const firstInstallment = (schedules || []).find(
        item => Number(item.installment_number) === 1
      );

      if (!firstInstallment) {
        throw new Error("No fue posible crear el primer pago del crédito.");
      }

      await ensurePendingPaymentForInstallment(firstInstallment);

      const codeLabels = await getReservedCodeLabelsForOrder(order.id);
      const codeNotice = getReservedCodesNotice(
        { ...order, rifas: campaign },
        codeLabels
      );
      const whatsappResult = await sendWhatsAppInstallmentTemplate({
        phone: cleanBuyerPhone,
        buyerName,
        campaignName: campaign.title,
        installmentLabel: installmentCount === 1
          ? "Pago único"
          : `Cuota 1 de ${installmentCount}`,
        amount: firstInstallment.amount,
        dueDate: firstInstallment.due_date,
        paymentUrl: `${APP_BASE_URL}/cuotas/${plan.public_token}`,
        notice: `${codeNotice} Venta a crédito autorizada por el organizador. Después del vencimiento tienes cinco días calendario de gracia.`
      });

      if (whatsappResult.ok) {
        await supabase
          .from("orders")
          .update({ whatsapp_sent: true })
          .eq("id", order.id);
      }

      return res.redirect(
        303,
        `/organizers/${organizer.id}/campanas/${campaign.id}/detalle?credit_created=1&whatsapp=${whatsappResult.ok ? "1" : "0"}`
      );
    } catch (error) {
      if (createdOrder) {
        try {
          const failedAt = new Date().toISOString();

          await supabase
            .from("tickets")
            .update({ status: "released" })
            .eq("order_id", createdOrder.id)
            .eq("status", "reserved_installment");

          await releaseLotteryReservationsForOrder(createdOrder.id);

          await supabase
            .from("installment_schedules")
            .update({ status: "defaulted", updated_at: failedAt })
            .eq("order_id", createdOrder.id)
            .in("status", ["pending", "overdue"]);

          await supabase
            .from("installment_plans")
            .update({ status: "cancelled", updated_at: failedAt })
            .eq("order_id", createdOrder.id);

          await supabase
            .from("orders")
            .update({
              payment_status: "failed",
              archived_at: failedAt,
              archive_reason: "organizer_credit_creation_failed"
            })
            .eq("id", createdOrder.id);

          if (createdCampaign?.id) {
            await reconcileCampaignCounters(createdCampaign.id);
          }
        } catch (cleanupError) {
          console.error("No se pudo limpiar completamente el crédito fallido:", cleanupError);
        }
      }

      return sendServerError(res, error, "Error creando venta a crédito del organizador");
    }
  }
);

app.post("/organizers/:organizerId/ordenes/:orderId/reenviar-plan", async (req, res) => {
  try {
    const { organizerId, orderId } = req.params;

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError || !organizer) {
      return res.status(404).send("Organizador no encontrado.");
    }

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("*, buyers(*), rifas(*)")
      .eq("id", orderId)
      .single();

    if (orderError || !order) {
      return res.status(404).send("Orden no encontrada.");
    }

    if (String(order.rifas?.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para gestionar esta orden.");
    }

    const { data: plan, error: planError } = await supabase
      .from("installment_plans")
      .select("*")
      .eq("order_id", order.id)
      .maybeSingle();

    if (planError) throw planError;

    if (!plan || !["pending_first", "active"].includes(plan.status)) {
      return res.status(400).send("Esta orden no tiene un plan pendiente de pago.");
    }

    const { data: nextInstallment, error: installmentError } = await supabase
      .from("installment_schedules")
      .select("*")
      .eq("plan_id", plan.id)
      .in("status", ["pending", "overdue"])
      .order("installment_number", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (installmentError) throw installmentError;

    if (!nextInstallment) {
      return res.status(400).send("No hay pagos pendientes en este plan.");
    }

    await ensurePendingPaymentForInstallment(nextInstallment);

    const codeLabels = await getReservedCodeLabelsForOrder(order.id);
    const codeNotice = getReservedCodesNotice(order, codeLabels);
    const result = await sendWhatsAppInstallmentTemplate({
      phone: order.buyers?.phone,
      buyerName: order.buyers?.full_name,
      campaignName: order.rifas?.title,
      installmentLabel: Number(plan.installment_count) === 1
        ? "Pago único"
        : `Cuota ${nextInstallment.installment_number} de ${plan.installment_count}`,
      amount: nextInstallment.amount,
      dueDate: nextInstallment.due_date,
      paymentUrl: `${APP_BASE_URL}/cuotas/${plan.public_token}`,
      notice: `${codeNotice} Después del vencimiento tienes cinco días calendario de gracia.`
    });

    if (result.ok) {
      await supabase
        .from("orders")
        .update({ whatsapp_sent: true })
        .eq("id", order.id);
    }

    return res.redirect(
      303,
      `/organizers/${organizer.id}/campanas/${order.rifa_id}/detalle?credit_created=1&whatsapp=${result.ok ? "1" : "0"}`
    );
  } catch (error) {
    return sendServerError(res, error, "Error reenviando enlace de pago");
  }
});

app.post("/organizers/:organizerId/ordenes/:orderId/reenviar-whatsapp", async (req, res) => {
  try {
    const { organizerId, orderId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select(`
        *,
        rifas(*)
      `)
      .eq("id", orderId)
      .single();

    if (orderError) throw orderError;

    if (!order) {
      return res.status(404).send("Orden no encontrada");
    }

    if (String(order.rifas?.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para reenviar esta orden.");
    }

    if (order.payment_status !== "paid") {
      return res.status(400).send("Solo puedes reenviar códigos de órdenes pagadas.");
    }

    const result = await sendOrderCouponsWhatsApp(orderId, true);

    if (!result.ok) {
      console.log("No se pudo reenviar WhatsApp:", result);
    }

    return res.redirect(`/organizers/${organizerId}/campanas/${order.rifa_id}/detalle`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/organizers/:organizerId/campanas/:rifaId/visibilidad", async (req, res) => {
  try {
    const { organizerId, rifaId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const requestedPublicValue = String(req.body.is_public || "") === "true";

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (String(campaign.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para modificar esta campaña.");
    }

    if (campaign.status !== "active") {
      return res.status(400).send("Solo puedes cambiar la visibilidad de campañas activas.");
    }

    const { error: updateError } = await supabase
      .from("rifas")
      .update({
        is_public: requestedPublicValue
      })
      .eq("id", rifaId);

    if (updateError) throw updateError;

    return res.redirect(`/organizers/${organizerId}/panel`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/organizers/:organizerId/campanas/:rifaId/referidos", async (req, res) => {
  try {
    const { organizerId, rifaId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (String(campaign.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para ver estos referidos.");
    }

    const { data: referrers, error: referrersError } = await supabase
      .from("campaign_referrers")
      .select("*")
      .eq("rifa_id", rifaId)
      .order("created_at", { ascending: false });

    if (referrersError) throw referrersError;

    const referrerIds = (referrers || []).map(r => r.id);

    let referrals = [];
    let rewards = [];

    if (referrerIds.length > 0) {
      const { data: referralsData, error: referralsError } = await supabase
        .from("campaign_referrals")
        .select("*")
        .in("referrer_id", referrerIds);

      if (referralsError) throw referralsError;
      referrals = referralsData || [];

      const { data: rewardsData, error: rewardsError } = await supabase
        .from("referral_rewards")
        .select("*")
        .in("referrer_id", referrerIds);

      if (rewardsError) throw rewardsError;
      rewards = rewardsData || [];
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Referidos - ${escapeHtml(campaign.title)}</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:30px;">
        <div style="max-width:1100px;margin:auto;background:white;padding:26px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">

          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
            <div>
              <h1 style="margin:0;">Referidos de campaña</h1>
              <p style="color:#6b7280;margin:8px 0 0;">
                Campaña: <b>${escapeHtml(campaign.title)}</b>
              </p>
            </div>

            <a
              href="/organizers/${organizer.id}/panel"
              style="background:#111827;color:white;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:bold;">
              Volver al panel
            </a>
          </div>

          <div style="margin-top:20px;padding:16px;background:${campaign.referral_program_enabled ? "#ecfdf5" : "#fee2e2"};border-radius:14px;color:${campaign.referral_program_enabled ? "#166534" : "#991b1b"};font-weight:bold;line-height:1.5;">
            ${
              campaign.referral_program_enabled
                ? `Programa activo. Por cada ${campaign.referral_required_approved_orders || 15} compras aprobadas, el referido gana 1 código promocional de cortesía.`
                : `El programa de referidos no está activo para esta campaña.`
            }
          </div>

          <div style="margin-top:22px;padding:18px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:16px;">
            <h2 style="margin-top:0;">Crear referido</h2>

            <form method="POST" action="/organizers/${organizer.id}/campanas/${campaign.id}/referidos">
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">
                <div>
                  <label>Nombre completo</label>
                  <input name="full_name" required style="width:100%;padding:12px;border:1px solid #ccc;border-radius:10px;">
                </div>

                <div>
                  <label>Teléfono</label>
                  <input name="phone" required placeholder="Ej: 3001234567" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:10px;">
                </div>

                <div>
                  <label>Código personalizado opcional</label>
                  <input name="referral_code" placeholder="Ej: JUAN123" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:10px;">
                </div>
              </div>

              <button
                type="submit"
                style="margin-top:14px;width:100%;padding:14px;background:#16a34a;color:white;border:none;border-radius:12px;font-weight:bold;cursor:pointer;">
                Crear referido
              </button>
            </form>
          </div>

          <div style="margin-top:26px;overflow:auto;">
            <h2>Referidos registrados</h2>

            <table style="width:100%;min-width:900px;border-collapse:collapse;">
              <thead>
                <tr style="background:#eff6ff;">
                  <th style="padding:12px;text-align:left;">Nombre</th>
                  <th style="padding:12px;text-align:left;">Teléfono</th>
                  <th style="padding:12px;text-align:left;">Código</th>
                  <th style="padding:12px;text-align:left;">Link</th>
                  <th style="padding:12px;text-align:left;">Aprobadas</th>
                  <th style="padding:12px;text-align:left;">Cortesías</th>
                  <th style="padding:12px;text-align:left;">Compartir</th>
                </tr>
              </thead>

              <tbody>
                ${
                  referrers && referrers.length > 0
                    ? referrers.map(referrer => {
                        const approvedCount = referrals.filter(r =>
                          String(r.referrer_id) === String(referrer.id) &&
                          r.status === "approved"
                        ).length;

                        const rewardCount = rewards.filter(r =>
                          String(r.referrer_id) === String(referrer.id)
                        ).length;

                        const link = `${APP_BASE_URL}/campanas/${campaign.slug}?ref=${encodeURIComponent(referrer.referral_code)}`;

                        const shareText = encodeURIComponent(
                          [
                            `Te invito a participar en esta campaña de CampaClick.`,
                            ``,
                            `Campaña: ${campaign.title}`,
                            `Premio: ${campaign.prize || "-"}`,
                            `Valor por código promocional: $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}`,
                            ``,
                            `Link para participar:`,
                            `${link}`,
                            ``,
                            `Los códigos se asignan automáticamente después del pago aprobado.`
                          ].join("\\n")
                        );

                        return `
                          <tr>
                            <td style="padding:12px;border-bottom:1px solid #eee;font-weight:bold;">${escapeHtml(referrer.full_name)}</td>
                            <td style="padding:12px;border-bottom:1px solid #eee;">${escapeHtml(maskPhone(referrer.phone))}</td>
                            <td style="padding:12px;border-bottom:1px solid #eee;">
                              <span style="background:#dbeafe;color:#1e40af;padding:7px 10px;border-radius:999px;font-weight:bold;">
                                ${escapeHtml(referrer.referral_code)}
                              </span>
                            </td>
                            <td style="padding:12px;border-bottom:1px solid #eee;">
                              <input readonly value="${link}" style="width:100%;padding:9px;border:1px solid #ddd;border-radius:8px;">
                            </td>
                            <td style="padding:12px;border-bottom:1px solid #eee;font-weight:bold;">${approvedCount}</td>
                            <td style="padding:12px;border-bottom:1px solid #eee;font-weight:bold;">${rewardCount}</td>
                            <td style="padding:12px;border-bottom:1px solid #eee;">
                              <a
                                target="_blank"
                                href="https://wa.me/?text=${shareText}"
                                style="display:inline-block;padding:9px 12px;background:#22c55e;color:white;text-decoration:none;border-radius:10px;font-weight:bold;">
                                WhatsApp
                              </a>
                            </td>
                          </tr>
                        `;
                      }).join("")
                    : `
                      <tr>
                        <td colspan="7" style="padding:18px;text-align:center;color:#6b7280;">
                          Aún no hay referidos registrados para esta campaña.
                        </td>
                      </tr>
                    `
                }
              </tbody>
            </table>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/organizers/:organizerId/campanas/:rifaId/referidos", async (req, res) => {
  try {
    const { organizerId, rifaId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const fullName = String(req.body.full_name || "").trim();
    const phone = String(req.body.phone || "").replace(/\D/g, "");
    let referralCode = normalizeReferralCode(req.body.referral_code);

    if (!fullName || !phone) {
      return res.status(400).send("Faltan nombre o teléfono del referido.");
    }

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (String(campaign.owner_id) !== String(organizer.profile_id)) {
      return res.status(403).send("No tienes permiso para crear referidos en esta campaña.");
    }

    if (!referralCode) {
      referralCode = generateReferralCode(fullName, phone);
    }

    const { error: insertError } = await supabase
      .from("campaign_referrers")
      .insert({
        rifa_id: campaign.id,
        full_name: fullName,
        phone,
        referral_code: referralCode,
        status: "active"
      });

    if (insertError) {
      return res.status(400).send(`
        No fue posible crear el referido. Puede que el código "${escapeHtml(referralCode)}" ya exista para esta campaña.
        <br/><br/>
        <a href="/organizers/${escapeHtml(encodeURIComponent(String(organizerId || "")))}/campanas/${escapeHtml(encodeURIComponent(String(rifaId || "")))}/referidos">Volver</a>
      `);
    }

    return res.redirect(`/organizers/${organizerId}/campanas/${rifaId}/referidos`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/organizers/:organizerId/verificacion", async (req, res) => {
  try {
    const { organizerId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (error || !organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Verificación del organizador</title>
      </head>
      <body style="font-family: Arial, sans-serif; background:#f5f7fb; padding:40px;">
        <div style="max-width:760px;margin:0 auto;background:#fff;padding:24px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1>Verificación del organizador</h1>

          <div style="margin-bottom:18px;padding:14px;background:#eff6ff;border-radius:12px;color:#1e3a8a;">
            Completa esta información para continuar con el proceso de validación.
          </div>

          <form method="POST" action="/organizers/${organizer.id}/verificacion">
            <div style="margin-bottom:12px;">
              <label>Número de cédula</label><br/>
              <input type="text" name="document_number" required value="${escapeHtml(organizer.document_number || "")}" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

<div style="margin-bottom:16px;padding:14px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;">
  <b>Soportes de identidad</b>

  <p style="margin:8px 0 14px;color:#6b7280;font-size:14px;line-height:1.5;">
    Las fotos deben tomarse directamente desde la cámara en esta página.
    No se permite cargar imágenes desde galería.
  </p>

  <input type="hidden" name="id_front_image" id="id_front_image">
  <input type="hidden" name="id_back_image" id="id_back_image">
  <input type="hidden" name="selfie_id_image" id="selfie_id_image">

  <div style="display:grid;gap:14px;">

    <div style="background:white;border:1px solid #e5e7eb;border-radius:12px;padding:14px;">
      <div style="font-weight:bold;margin-bottom:8px;">Foto cédula frente</div>

      <button
        type="button"
        onclick="openCamera('id_front_image', 'preview_front', 'environment')"
        style="width:100%;padding:13px;background:#2563eb;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
        Tomar foto cédula frente
      </button>

      <div id="preview_front" style="margin-top:10px;color:#166534;font-weight:bold;">
        ${organizer.id_front_url ? "Foto registrada previamente" : "Pendiente por tomar"}
      </div>
    </div>

    <div style="background:white;border:1px solid #e5e7eb;border-radius:12px;padding:14px;">
      <div style="font-weight:bold;margin-bottom:8px;">Foto cédula reverso</div>

      <button
        type="button"
        onclick="openCamera('id_back_image', 'preview_back', 'environment')"
        style="width:100%;padding:13px;background:#2563eb;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
        Tomar foto cédula reverso
      </button>

      <div id="preview_back" style="margin-top:10px;color:#166534;font-weight:bold;">
        ${organizer.id_back_url ? "Foto registrada previamente" : "Pendiente por tomar"}
      </div>
    </div>

    <div style="background:white;border:1px solid #e5e7eb;border-radius:12px;padding:14px;">
      <div style="font-weight:bold;margin-bottom:8px;">Selfie con cédula</div>

      <button
        type="button"
        onclick="openCamera('selfie_id_image', 'preview_selfie', 'user')"
        style="width:100%;padding:13px;background:#16a34a;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
        Tomar selfie con cédula
      </button>

      <div id="preview_selfie" style="margin-top:10px;color:#166534;font-weight:bold;">
        ${organizer.selfie_id_url ? "Foto registrada previamente" : "Pendiente por tomar"}
      </div>
    </div>

  </div>
</div>

<div id="cameraModal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:9999;padding:18px;">
  <div style="max-width:520px;margin:auto;background:white;border-radius:18px;padding:18px;">
    <h2 style="margin-top:0;">Tomar foto</h2>

    <video
      id="cameraVideo"
      autoplay
      playsinline
      style="width:100%;border-radius:14px;background:#111827;">
    </video>

    <canvas id="cameraCanvas" style="display:none;"></canvas>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px;">
      <button
        type="button"
        onclick="capturePhoto()"
        style="padding:13px;background:#16a34a;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
        Capturar
      </button>

      <button
        type="button"
        onclick="closeCamera()"
        style="padding:13px;background:#dc2626;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
        Cancelar
      </button>
    </div>
  </div>
</div>

<script>
  let currentStream = null;
  let currentHiddenInputId = null;
  let currentPreviewId = null;

  async function openCamera(hiddenInputId, previewId, facingMode) {
    try {
      currentHiddenInputId = hiddenInputId;
      currentPreviewId = previewId;

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        alert("Este navegador no permite abrir la cámara directamente. Usa un navegador actualizado en el celular.");
        return;
      }

      currentStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      });

      const video = document.getElementById("cameraVideo");
      video.srcObject = currentStream;

      document.getElementById("cameraModal").style.display = "block";
    } catch (error) {
      console.error(error);
      alert("No fue posible abrir la cámara. Revisa permisos del navegador.");
    }
  }

  function capturePhoto() {
    const video = document.getElementById("cameraVideo");
    const canvas = document.getElementById("cameraCanvas");

    if (!video || !currentHiddenInputId || !currentPreviewId) {
      alert("No hay cámara activa.");
      return;
    }

    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;

    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");
    ctx.drawImage(video, 0, 0, width, height);

    const imageBase64 = canvas.toDataURL("image/jpeg", 0.78);

    document.getElementById(currentHiddenInputId).value = imageBase64;
    document.getElementById(currentPreviewId).innerHTML = "Foto tomada y lista para guardar";

    closeCamera();
  }

  function closeCamera() {
    if (currentStream) {
      currentStream.getTracks().forEach(track => track.stop());
      currentStream = null;
    }

    document.getElementById("cameraModal").style.display = "none";
  }
</script>

            <div style="margin-bottom:12px;">
              <label>Método de pago</label><br/>
              <select name="payout_method" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
                <option value="">Seleccionar</option>
                <option value="bank_transfer" ${organizer.payout_method === "bank_transfer" ? "selected" : ""}>Transferencia bancaria</option>
                <option value="nequi" ${organizer.payout_method === "nequi" ? "selected" : ""}>Nequi</option>
                <option value="daviplata" ${organizer.payout_method === "daviplata" ? "selected" : ""}>Daviplata</option>
              </select>
            </div>

            <div style="margin-bottom:12px;">
              <label>Banco</label><br/>
              <input type="text" name="bank_name" value="${escapeHtml(organizer.bank_name || "")}" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:12px;">
              <label>Tipo de cuenta</label><br/>
              <input type="text" name="account_type" value="${escapeHtml(organizer.account_type || "")}" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:12px;">
              <label>Número de cuenta</label><br/>
              <input type="text" name="account_number" value="${escapeHtml(organizer.account_number || "")}" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:12px;">
              <label>Titular de la cuenta</label><br/>
              <input type="text" name="account_holder" value="${escapeHtml(organizer.account_holder || "")}" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:16px;">
              <label>Link soporte del premio</label><br/>
              <input type="url" name="prize_proof_url" value="${escapeHtml(organizer.prize_proof_url || "")}" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:18px;">
              <label style="display:flex;align-items:center;gap:8px;">
                <input type="checkbox" name="terms_accepted" value="true" ${organizer.terms_accepted ? "checked" : ""}>
                Acepto las políticas de uso, comisiones, tratamiento de datos y condiciones de participación de CampaClick. Declaro que conozco que la plataforma cobra una comisión del 5% sobre transacciones exitosas y que Wompi descuenta sus costos propios por procesamiento de pago.
              </label>
            </div>

            <div style="margin-bottom:18px;padding:14px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;color:#1e3a8a;font-size:14px;line-height:1.5;">
  <b>Información importante:</b><br/>
  La comisión de CampaClick es del <b>5%</b> sobre transacciones exitosas. 
  Además, Wompi aplica sus costos propios de procesamiento: <b>2.65% + $700 + IVA</b> por transacción exitosa, según tarifa vigente del proveedor.
  <br/><br/>
  <a href="/terminos-organizadores" target="_blank" style="color:#2563eb;font-weight:bold;">
  Ver políticas completas
</a>
</div>

            <button type="submit" style="width:100%;padding:14px;background:#2563eb;color:#fff;border:none;border-radius:10px;font-weight:700;">
              Guardar verificación
            </button>
          </form>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/organizers/:organizerId/verificacion", async (req, res) => {
  try {
    const { organizerId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const documentNumber = String(req.body.document_number || "").trim();
    const idFrontImage = String(req.body.id_front_image || "").trim();
    const idBackImage = String(req.body.id_back_image || "").trim();
    const selfieIdImage = String(req.body.selfie_id_image || "").trim();
    const payoutMethod = String(req.body.payout_method || "").trim();
    const bankName = String(req.body.bank_name || "").trim();
    const accountType = String(req.body.account_type || "").trim();
    const accountNumber = String(req.body.account_number || "").trim();
    const accountHolder = String(req.body.account_holder || "").trim();
    const prizeProofUrl = String(req.body.prize_proof_url || "").trim();
    const termsAccepted = req.body.terms_accepted === "true";

    if (!documentNumber) {
      return res.status(400).send("Falta el número de cédula");
    }

    if (!termsAccepted) {
  return res.status(400).send("Debes aceptar las políticas de uso, comisiones, tratamiento de datos y condiciones de participación de CampaClick.");
}

const { data: currentOrganizer, error: currentOrganizerError } = await supabase
  .from("organizers")
  .select("id_front_url,id_back_url,selfie_id_url")
  .eq("id", organizerId)
  .single();

if (currentOrganizerError) throw currentOrganizerError;

const finalIdFrontUrl = idFrontImage
  ? await uploadOrganizerSupport(idFrontImage, organizerId, "cedula-frente")
  : currentOrganizer?.id_front_url;

const finalIdBackUrl = idBackImage
  ? await uploadOrganizerSupport(idBackImage, organizerId, "cedula-reverso")
  : currentOrganizer?.id_back_url;

const finalSelfieIdUrl = selfieIdImage
  ? await uploadOrganizerSupport(selfieIdImage, organizerId, "selfie-cedula")
  : currentOrganizer?.selfie_id_url;

if (!finalIdFrontUrl || !finalIdBackUrl || !finalSelfieIdUrl) {
    return res.status(400).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Soportes obligatorios</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Soportes obligatorios</h1>
        <p>
          Para enviar la verificación debes cargar todos los soportes:
        </p>

        <div style="text-align:left;display:inline-block;line-height:1.8;">
          <div>✅ Link foto cédula frente</div>
          <div>✅ Link foto cédula reverso</div>
          <div>✅ Link selfie con cédula</div>
          </div>

        <br/>

        <a
          href="/organizers/${escapeHtml(encodeURIComponent(String(organizerId || "")))}/verificacion"
          style="display:inline-block;margin-top:22px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Volver a completar verificación
        </a>
      </div>
    </body>
    </html>
  `);
}

    const { error } = await supabase
      .from("organizers")
      .update({
        document_number: documentNumber,
        id_front_url: finalIdFrontUrl || null,
        id_back_url: finalIdBackUrl || null,
        selfie_id_url: finalSelfieIdUrl || null,
        payout_method: payoutMethod || null,
        bank_name: bankName || null,
        account_type: accountType || null,
        account_number: accountNumber || null,
        account_holder: accountHolder || null,
        prize_proof_url: prizeProofUrl || null,
        terms_accepted: termsAccepted,
        terms_accepted_at: termsAccepted ? new Date().toISOString() : null,
        terms_accepted_ip: termsAccepted ? (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "") : null,
        terms_accepted_user_agent: termsAccepted ? String(req.headers["user-agent"] || "") : null,
        verification_status: "pending"
      })
      .eq("id", organizerId);

    if (error) throw error;

    await recordLegalConsent({
      req,
      actorType: "organizer",
      actorId: organizerId,
      source: "organizer_verification",
      purposes: [
        "verificacion_de_identidad",
        "validacion_de_soportes",
        "gestion_de_pagos_y_liquidaciones",
        "aceptacion_de_terminos_para_organizadores"
      ]
    });

    return res.redirect(`/organizers/${organizerId}/panel`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/organizers/:organizerId/campanas/nueva", async (req, res) => {
  try {
    const { organizerId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (error || !organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

    if (organizer.verification_status !== "verified") {
      const rejected = organizer.verification_status === "rejected";
      const title = rejected
        ? "Tu verificación necesita correcciones"
        : "Tu cuenta está pendiente de aprobación";
      const explanation = rejected
        ? "El equipo administrador ha solicitado correcciones en tu verificación. Revisa el motivo y actualiza los documentos necesarios."
        : "Tu cuenta ya fue creada, pero necesitas la aprobación del administrador para crear campañas. Puedes consultar o completar tu verificación mientras esperas.";
      const organizerPath = `/organizers/${encodeURIComponent(String(organizer.id))}`;
      const reasonHtml = rejected && organizer.rejection_reason
        ? `<div class="reason"><strong>Motivo de revisión</strong><p>${escapeHtml(organizer.rejection_reason)}</p></div>`
        : "";

      return res.status(403).type("html").send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>${escapeHtml(title)} | CampaClick</title>
          <style>
            * { box-sizing: border-box; }
            body {
              margin: 0;
              min-height: 100vh;
              padding: 24px;
              display: flex;
              justify-content: center;
              align-items: center;
              font-family: Arial, Helvetica, sans-serif;
              color: #f8fafc;
              background: radial-gradient(circle at 15% 12%,rgba(59,130,246,.34),transparent 38%),
                          radial-gradient(circle at 83% 85%,rgba(34,197,94,.14),transparent 36%),
                          linear-gradient(145deg,#020617,#0f172a 55%,#1e3a8a);
            }
            .card {
              width: 100%;
              max-width: 620px;
              padding: 38px;
              border-radius: 26px;
              background: rgba(255,255,255,.09);
              border: 1px solid rgba(255,255,255,.22);
              box-shadow: 0 24px 70px rgba(0,0,0,.34);
            }
            .brand { font-weight: 800; letter-spacing: .08em; color: #bfdbfe; }
            .icon {
              display: grid;
              place-items: center;
              width: 62px; height: 62px; margin: 22px 0 16px;
              border-radius: 18px; font-size: 28px;
              background: rgba(251,191,36,.17);
              border: 1px solid rgba(251,191,36,.36);
            }
            h1 { margin: 0 0 15px; font-size: clamp(27px,5vw,36px); line-height: 1.2; }
            p { margin: 0; color: #cbd5e1; line-height: 1.65; }
            .notice, .reason {
              margin-top: 22px; padding: 15px 17px;
              border-radius: 14px; line-height: 1.5;
            }
            .notice { background: rgba(251,191,36,.1); border: 1px solid rgba(251,191,36,.35); color: #fef3c7; }
            .reason { background: rgba(239,68,68,.13); border: 1px solid rgba(248,113,113,.35); }
            .reason strong { color: #fecaca; }
            .reason p { margin-top: 8px; color: #fee2e2; overflow-wrap: anywhere; }
            .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 26px; }
            a {
              display: inline-block; padding: 13px 18px; border-radius: 12px;
              background: #2563eb; color: white; text-decoration: none; font-weight: 800;
              text-align: center;
            }
            a.secondary { background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.24); }
            a:focus-visible { outline: 3px solid #fbbf24; outline-offset: 3px; }
            @media (max-width: 540px) {
              body { padding: 14px; align-items: flex-start; }
              .card { padding: 27px 22px; }
              .actions { flex-direction: column; }
              .actions a { width: 100%; }
            }
          </style>
        </head>
        <body>
          <main class="card">
            <div class="brand">CAMPACLICK · ORGANIZADORES</div>
            <div class="icon" aria-hidden="true">⏳</div>
            <h1>${escapeHtml(title)}</h1>
            <p>${escapeHtml(explanation)}</p>
            ${reasonHtml}
            <div class="notice" role="status">La opción de crear campañas estará disponible únicamente después de la aprobación de tu cuenta.</div>
            <nav class="actions" aria-label="Opciones de tu cuenta">
              <a href="${organizerPath}/verificacion">Mi verificación</a>
              <a class="secondary" href="${organizerPath}/panel">Volver al panel</a>
            </nav>
          </main>
        </body>
        </html>
      `);
    }

   
    if (!organizer.terms_accepted) {
  return res.status(403).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Políticas pendientes</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Debes aceptar las políticas</h1>

        <p style="line-height:1.6;color:#374151;">
          Para crear campañas en CampaClick, primero debes aceptar las políticas,
          términos, condiciones y costos aplicables de la plataforma.
        </p>

        <a
          href="/organizers/${organizer.id}/verificacion"
          style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Ir a mi verificación
        </a>

        <a
          href="/terminos-organizadores"
          target="_blank"
          style="display:inline-block;margin-top:18px;margin-left:8px;padding:14px 18px;background:#111827;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Ver políticas
        </a>
      </div>
    </body>
    </html>
  `);
}

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Nueva campaña</title>
      </head>
      <body style="font-family: Arial, sans-serif; background:#f5f7fb; padding:40px;">
        <div style="max-width:760px;margin:0 auto;background:#fff;padding:24px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
         
          <h1>Crear nueva campaña</h1>

          <div style="margin-bottom:18px;padding:16px;background:#fff7ed;border:1px solid #fed7aa;border-radius:14px;color:#9a3412;line-height:1.5;">
  <b>Información importante sobre comisiones:</b><br/><br/>

  Al crear esta campaña aceptas que CampaClick cobrará una comisión del
  <b>5% sobre las ventas aprobadas</b> por el uso de la plataforma.

  <br/><br/>

  Además, Wompi cobra sus propios costos de procesamiento por transacción exitosa,
  que actualmente pueden ser aproximadamente <b>2.65% + $700 + IVA</b>.
  Esta comisión corresponde a la pasarela de pagos, no a CampaClick.

  <br/><br/>

  <a href="/terminos-organizadores" target="_blank" style="color:#2563eb;font-weight:bold;">
    Ver términos y condiciones para organizadores
  </a>
</div>

          <form method="POST" action="/organizers/${organizer.id}/campanas/nueva">
            <div style="margin-bottom:12px;">
              <label>Título</label><br/>
              <input type="text" name="title" required style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:12px;">
              <label>Premio</label><br/>
              <input type="text" name="prize" required style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:12px;">
  <label>Tipo de premio</label><br/>
  <select
    name="prize_type"
    required
    style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;"
  >
    <option value="physical">Premio físico / especie</option>
    <option value="money">Premio en dinero</option>
  </select>

  <div style="margin-top:6px;color:#6b7280;font-size:13px;line-height:1.4;">
    Si el premio es en dinero, CampaClick descontará ese valor del recaudo antes de calcular el giro al organizador.
  </div>
</div>

<div style="margin-bottom:12px;">
  <label>Valor del premio en dinero</label><br/>
  <input
    type="number"
    name="prize_cash_amount"
    min="0"
    value="0"
    style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;"
  >

  <div style="margin-top:6px;color:#6b7280;font-size:13px;line-height:1.4;">
    Déjalo en 0 si el premio no es en dinero.
  </div>
</div>

            <div style="margin-bottom:12px;">
              <label>Descripción</label><br/>
              <textarea name="description" style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;min-height:100px;"></textarea>
            </div>

            <div style="margin-bottom:12px;">
  <label>Proveedor de sorteo</label><br/>
  <select
    name="draw_provider"
    id="draw_provider"
    required
    onchange="updateDrawModes()"
    style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;"
  >
    ${generateProviderOptions()}
  </select>
</div>

<div style="margin-bottom:12px;">
  <label>Modalidad</label><br/>
  <select
    name="draw_mode"
    id="draw_mode"
    required
    style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;"
  >
  </select>

  <div style="margin-top:6px;color:#6b7280;font-size:13px;">
    Las modalidades cambian según el proveedor seleccionado.
  </div>
</div>

<script>
  const balotoModes = ${JSON.stringify(BALOTO_DRAW_MODES)};
  const loteriaModes = ${JSON.stringify(LOTERIA_DRAW_MODES)};

  function updateDrawModes() {
    const provider = document.getElementById("draw_provider").value;
    const modeSelect = document.getElementById("draw_mode");

    const modes = provider === "baloto" ? balotoModes : loteriaModes;

    modeSelect.innerHTML = modes.map(item => {
      return '<option value="' + item.value + '">' + item.label + '</option>';
    }).join("");
  }

  updateDrawModes();
</script>

            <div style="margin-bottom:12px;">
              <label>Precio por Código promocional</label><br/>
              <input type="number" name="price_per_ticket" min="1" required style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:16px;">
              <label>Fecha del sorteo</label><br/>
              <input type="date" name="draw_date" required style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;">
            </div>

            <div style="margin-bottom:18px;padding:16px;background:#fff7ed;border:1px solid #fed7aa;border-radius:14px;">
              <h3 style="margin-top:0;color:#9a3412;">Autorización regulatoria</h3>
              <p style="color:#7c2d12;line-height:1.5;">La aprobación de CampaClick no sustituye el permiso de la autoridad competente. Registra exactamente los datos del acto que autoriza la campaña.</p>

              <label>Autoridad que autoriza</label><br/>
              <input type="text" name="regulatory_authority" maxlength="180" required style="width:100%;padding:12px;border:1px solid #fdba74;border-radius:8px;margin:6px 0 12px;">

              <label>Número de resolución, permiso o acto</label><br/>
              <input type="text" name="regulatory_authorization_number" maxlength="120" required style="width:100%;padding:12px;border:1px solid #fdba74;border-radius:8px;margin:6px 0 12px;">

              <label>Fecha de expedición</label><br/>
              <input type="date" name="regulatory_authorization_date" required style="width:100%;padding:12px;border:1px solid #fdba74;border-radius:8px;margin:6px 0 12px;">

              <label>Enlace público del permiso o soporte (opcional)</label><br/>
              <input type="url" name="regulatory_authorization_url" maxlength="1000" placeholder="https://..." style="width:100%;padding:12px;border:1px solid #fdba74;border-radius:8px;margin-top:6px;">
            </div>

            <div style="margin-bottom:18px;padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;">
              <h3 style="margin-top:0;color:#1e3a8a;">Pagos a cuotas</h3>

              <label style="display:flex;align-items:flex-start;gap:10px;line-height:1.5;">
                <input
                  type="checkbox"
                  name="installments_enabled"
                  value="true"
                  style="width:auto;margin-top:4px;"
                >
                <span>
                  Activar pagos a cuotas para esta campaña. El comprador podrá escoger
                  hasta el máximo permitido por el valor del código y el tiempo disponible.
                </span>
              </label>

              <small style="display:block;margin-top:10px;color:#1e3a8a;line-height:1.5;">
                Solo aplica para códigos desde $20.000. La última cuota debe quedar pagada
                un mes antes del sorteo. CampaClick cobra el 5% de cada transacción aprobada
                y Wompi cobra su tarifa por cada cuota procesada.
              </small>
            </div>

            <div style="margin-bottom:18px;padding:16px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:14px;">
  <h3 style="margin-top:0;color:#166534;">Programa de referidos</h3>

  <label style="display:flex;align-items:flex-start;gap:10px;line-height:1.5;">
    <input
      type="checkbox"
      name="referral_program_enabled"
      value="true"
      style="width:auto;margin-top:4px;"
    >
    <span>
      Activar programa de referidos para esta campaña.
      Los referidores podrán recibir códigos promocionales de cortesía según las compras aprobadas que generen.
    </span>
  </label>

  <div style="margin-top:14px;">
    <label>Cantidad de compras aprobadas necesarias para entregar 1 código de cortesía</label>

    <input
      type="number"
      name="referral_required_approved_orders"
      min="5"
      max="50"
      value="15"
      style="width:100%;padding:12px;border-radius:12px;border:1px solid #ddd;"
    >

    <small style="display:block;margin-top:8px;color:#166534;line-height:1.4;">
      Recomendado: 15. Mínimo permitido: 5. Máximo permitido: 50.
      Solo cuentan transacciones aprobadas por Wompi.
    </small>
  </div>
</div>

            <div style="margin-bottom:18px;padding:14px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;">
  <label style="display:flex;gap:10px;align-items:flex-start;line-height:1.5;">
    <input type="checkbox" name="campaign_terms_accepted" value="true" required style="margin-top:4px;">
    <span>
      Declaro que he leído y acepto los términos para organizadores.
      Entiendo que CampaClick cobra una comisión del <b>5%</b> sobre ventas aprobadas
      y que Wompi cobra sus propios costos de procesamiento, aproximadamente
      <b>2.65% + $700 + IVA</b> por transacción exitosa.
    </span>
  </label>
</div>

            <button type="submit" style="width:100%;padding:14px;background:#16a34a;color:#fff;border:none;border-radius:10px;font-weight:700;">
              Guardar campaña
            </button>
          </form>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/organizers/:organizerId/campanas/nueva", async (req, res) => {
  try {
    const { organizerId } = req.params;

    if (!req.session.organizerId) {
      return res.redirect("/organizers/login");
    }

    if (String(req.session.organizerId) !== String(organizerId)) {
      return res.redirect("/organizers/login");
    }

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError || !organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

    if (organizer.verification_status !== "verified") {
      return res.status(403).send("Tu cuenta aún no ha sido aprobada por el administrador.");
    }

    if (!organizer.terms_accepted) {
  return res.status(403).send("Debes aceptar las políticas y condiciones antes de crear campañas.");
}

    const title = String(req.body.title || "").trim();
    const prize = String(req.body.prize || "").trim();
    const description = String(req.body.description || "").trim();
    const prizeType = String(req.body.prize_type || "physical").trim();
    const prizeCashAmount = Number(req.body.prize_cash_amount || 0);
    const drawProvider = String(req.body.draw_provider || "").trim();
    const drawMode = String(req.body.draw_mode || "").trim();
    const pricePerTicket = Number(req.body.price_per_ticket || 0);
    const drawDate = String(req.body.draw_date || "").trim();
    const regulatoryAuthority = String(req.body.regulatory_authority || "").trim();
    const regulatoryAuthorizationNumber = String(
      req.body.regulatory_authorization_number || ""
    ).trim();
    const regulatoryAuthorizationDate = String(
      req.body.regulatory_authorization_date || ""
    ).trim();
    const regulatoryAuthorizationUrl = String(
      req.body.regulatory_authorization_url || ""
    ).trim();
    const campaignTermsAccepted = req.body.campaign_terms_accepted === "true";
    const referralProgramEnabled = req.body.referral_program_enabled === "true";
    const installmentsEnabled = req.body.installments_enabled === "true";

let referralRequiredApprovedOrders = Number(req.body.referral_required_approved_orders || 15);

if (!Number.isInteger(referralRequiredApprovedOrders)) {
  referralRequiredApprovedOrders = 15;
}

if (referralRequiredApprovedOrders < 5) {
  referralRequiredApprovedOrders = 5;
}

if (referralRequiredApprovedOrders > 50) {
  referralRequiredApprovedOrders = 50;
}

    if (!title || !prize || !drawProvider || !drawMode || !drawDate) {
      return res.status(400).send("Faltan campos obligatorios");
    }

    if (
      !regulatoryAuthority ||
      !regulatoryAuthorizationNumber ||
      !parseLocalDate(regulatoryAuthorizationDate)
    ) {
      return res.status(400).send(
        "Debes registrar una autorización regulatoria válida antes de crear la campaña."
      );
    }

    if (regulatoryAuthorizationUrl && safeHttpUrl(regulatoryAuthorizationUrl) === "#") {
      return res.status(400).send("El enlace de la autorización regulatoria no es válido.");
    }

    try {
  validateDrawDate(drawProvider, drawDate);
} catch (dateError) {
  return res.status(400).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Fecha de sorteo inválida</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Fecha de sorteo inválida</h1>

        <p style="line-height:1.6;color:#374151;">
          ${escapeHtml(dateError?.message || "Fecha de sorteo inválida.")}
        </p>

        <a
          href="/organizers/${escapeHtml(encodeURIComponent(String(organizerId || "")))}/campanas/nueva"
          style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Volver a crear campaña
        </a>
      </div>
    </body>
    </html>
  `);
}

    if (!campaignTermsAccepted) {
  return res.status(400).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Aceptación requerida</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Aceptación requerida</h1>
        <p>
          Para crear una campaña debes aceptar los términos para organizadores,
          incluyendo la comisión de CampaClick del 5% y los costos de procesamiento de Wompi.
        </p>

        <a
          href="/organizers/${escapeHtml(encodeURIComponent(String(organizerId || "")))}/campanas/nueva"
          style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Volver a crear campaña
        </a>
      </div>
    </body>
    </html>
  `);
}

    if (!Number.isFinite(pricePerTicket) || pricePerTicket <= 0) {
      return res.status(400).send("Precio inválido");
    }

    if (installmentsEnabled) {
      const installmentConfiguration = getCampaignInstallmentConfiguration({
        installments_enabled: true,
        price_per_ticket: pricePerTicket,
        draw_date: drawDate
      });

      if (pricePerTicket < 20000) {
        return res.status(400).send("Los pagos a cuotas solo están disponibles para códigos desde $20.000.");
      }

      if (!installmentConfiguration.enabled) {
        return res.status(400).send("No hay tiempo suficiente para ofrecer al menos dos cuotas antes del cierre de financiación.");
      }
    }

    if (!["physical", "money"].includes(prizeType)) {
  return res.status(400).send("Tipo de premio inválido");
}

if (prizeType === "money") {
  if (!Number.isFinite(prizeCashAmount) || prizeCashAmount <= 0) {
    return res.status(400).send("Si el premio es en dinero, debes escribir el valor del premio.");
  }
}

if (prizeType === "physical" && prizeCashAmount > 0) {
  return res.status(400).send("Si el premio es físico, el valor del premio en dinero debe quedar en 0.");
}

    if (!validateProviderAndMode(drawProvider, drawMode)) {
  return res.status(400).send("La modalidad no corresponde al proveedor seleccionado");
}

const maxTickets = getMaxTicketsByDrawMode(drawMode);

if (maxTickets <= 0) {
  return res.status(400).send("Modalidad inválida");
}

    let slug = slugify(title);
    if (!slug) {
      slug = `campana-${Date.now()}`;
    }

    const { data: existingSlug } = await supabase
      .from("rifas")
      .select("id")
      .eq("slug", slug)
      .maybeSingle();

    if (existingSlug) {
      slug = `${slug}-${Date.now().toString().slice(-6)}`;
    }

    const { error: insertError } = await supabase
      .from("rifas")
      .insert({
        owner_id: organizer.profile_id,
        title,
        prize,
        description,
        draw_provider: drawProvider,
        draw_mode: drawMode,
        modality: drawMode,
        price_per_ticket: pricePerTicket,
        max_tickets: maxTickets,
        sold_tickets: 0,
        available_tickets: maxTickets,
        draw_date: drawDate,
        regulatory_authority: regulatoryAuthority,
        regulatory_authorization_number: regulatoryAuthorizationNumber,
        regulatory_authorization_date: regulatoryAuthorizationDate,
        regulatory_authorization_url: regulatoryAuthorizationUrl || null,
        status: "pending",
        slug,
        prize_type: prizeType,
prize_cash_amount: prizeType === "money" ? prizeCashAmount : 0,
prize_delivery_status: "pending",
payout_status: "pending",
        platform_fee_percent: 5,
        installments_enabled: installmentsEnabled,

referral_program_enabled: referralProgramEnabled,
referral_required_approved_orders: referralRequiredApprovedOrders,
referral_reward_qty: 1,

campaign_terms_accepted: true,
        campaign_terms_accepted_at: new Date().toISOString(),
        payment_gateway_fee_note: "Wompi cobra costos propios de procesamiento, aproximadamente 2.65% + $700 + IVA por transacción exitosa."
      });

    if (insertError) throw insertError;

    await recordLegalConsent({
      req,
      actorType: "organizer",
      actorId: organizer.id,
      source: "campaign_creation",
      purposes: [
        "aceptacion_de_terminos_para_organizadores",
        "creacion_y_revision_de_campana",
        "comision_plataforma_5_por_ciento"
      ]
    });

    return res.redirect(`/organizers/${organizerId}/panel`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/campanas/:slug", async (req, res) => {
  try {
    const { slug } = req.params;

    const referralCode = normalizeReferralCode(req.query.ref);

    const { data: campaign, error } = await supabase
      .from("rifas")
      .select("*")
      .eq("slug", slug)
      .single();

    if (error || !campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    // The exceptional daily campaign is a private preparation fixture.
    // Its details must not be discoverable through a guessed/shared slug.
    // Admins can still preview it while signed in; commerce is separately blocked.
    if (!canViewCampaignDetails({ campaign, isAdmin: req.session?.isAdmin })) {
      return res.status(404).send("Campaña no encontrada");
    }

const { data: campaignOrganizer } = await supabase
  .from("organizers")
  .select("full_name, phone")
  .eq("profile_id", campaign.owner_id)
  .maybeSingle();

const organizerPhoneClean = String(campaignOrganizer?.phone || "").replace(/\D/g, "");
const organizerWhatsAppPhone = organizerPhoneClean
  ? organizerPhoneClean.startsWith("57")
    ? organizerPhoneClean
    : `57${organizerPhoneClean}`
  : "";

const contactOrganizerMessage = encodeURIComponent(
  [
    `Hola, estoy interesado(a) en esta campaña de CampaClick.`,
    ``,
    `Campaña: ${campaign.title || "-"}`,
    `Premio: ${campaign.prize || "-"}`,
    `Valor por código promocional: $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}`,
    ``,
    `Necesito ayuda o más información sobre la campaña.`,
    ``,
    `Link de la campaña:`,
    `${APP_BASE_URL}/campanas/${campaign.slug}`
  ].join("\n")
);
    
    const totalCoupons = Number(campaign.max_tickets || 0);
    const soldCoupons = Number(campaign.sold_tickets || 0);
    
    const soldPercentage = totalCoupons > 0
      ? Math.min(100, Math.round((soldCoupons / totalCoupons) * 100))
      : 0;

    let publicStatusLabel = "Pendiente";
    let publicStatusColor = "#f59e0b";

    if (campaign.status === "active") {
      publicStatusLabel = "Activa";
      publicStatusColor = "#16a34a";
    }

    if (campaign.status === "finished") {
      publicStatusLabel = "Finalizada";
      publicStatusColor = "#111827";
    }

    if (campaign.status === "cancelled") {
      publicStatusLabel = "Cancelada";
      publicStatusColor = "#dc2626";
    }

    const baseUrl = APP_BASE_URL;
    const campaignPublicUrl = `${baseUrl}/campanas/${encodeURIComponent(campaign.slug || "")}`;
    
   const whatsappShareMessage = [
  `Te invito a participar en esta campaña de CampaClick.`,
  ``,
  `Campaña: ${campaign.title}`,
  `Premio: ${campaign.prize || "-"}`,
  `Valor por código promocional: $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}`,
  `Sorteo: ${getDrawProviderLabel(campaign.draw_provider)}`,
  `Modalidad: ${getDrawModeLabel(campaign.draw_mode)}`,
  `Fecha del sorteo: ${campaign.draw_date || "-"}`,
  ``,
  `Link para participar:`,
  `${campaignPublicUrl}`,
  ``,
  `Los códigos promocionales se asignan automáticamente después del pago aprobado.`
].join("\n");

const whatsappShareText = encodeURIComponent(whatsappShareMessage);
    
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>

<title>${escapeHtml(campaign.title)}</title>


<meta property="og:title" content="${escapeHtml(campaign.title)} | CampaClick" />
<meta property="og:description" content="Premio: ${escapeHtml(campaign.prize || "-")} · Valor por código: $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")} · Fecha del sorteo: ${escapeHtml(campaign.draw_date || "-")}" />
<meta property="og:url" content="${escapeHtml(campaignPublicUrl)}" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="CampaClick" />
<meta property="og:image" content="${APP_BASE_URL}/campaclick-share.jpg" />

<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtml(campaign.title)} | CampaClick" />
<meta name="twitter:description" content="Premio: ${escapeHtml(campaign.prize || "-")} · Valor por código: $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}" />
<meta name="twitter:image" content="${APP_BASE_URL}/campaclick-share.jpg" />
<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  font-family: Arial, sans-serif;
  color: #111827;
  min-height: 100vh;
  background:
    radial-gradient(circle at 12% 18%, rgba(37,99,235,.35), transparent 28%),
    radial-gradient(circle at 88% 12%, rgba(34,197,94,.22), transparent 24%),
    radial-gradient(circle at 50% 90%, rgba(255,255,255,.70), transparent 30%),
    linear-gradient(135deg, #dbeafe 0%, #eef4ff 45%, #f8fafc 100%);
}

.header {
  position: relative;
  overflow: hidden;
  background: linear-gradient(135deg, rgba(29,78,216,.82), rgba(37,99,235,.62));
  padding: 58px 20px 70px;
  color: white;
  text-align: center;
  border-bottom: 1px solid rgba(255,255,255,.28);
  box-shadow: 0 22px 60px rgba(37,99,235,.22);
  backdrop-filter: blur(22px) saturate(160%);
  -webkit-backdrop-filter: blur(22px) saturate(160%);
}

.header::before {
  content: "";
  position: absolute;
  inset: 0;
  background:
    linear-gradient(120deg, rgba(255,255,255,.24), transparent 38%),
    radial-gradient(circle at top right, rgba(255,255,255,.20), transparent 28%);
  pointer-events: none;
}

.header h1,
.header p {
  position: relative;
  z-index: 1;
}

.header h1 {
  margin: 0;
  font-size: 44px;
  font-weight: 900;
  letter-spacing: .5px;
}

.header p {
  margin-top: 12px;
  font-size: 18px;
  opacity: .95;
}

.container {
  max-width: 1050px;
  margin: -45px auto 0;
  padding: 0 20px 35px;
  position: relative;
  z-index: 2;
}

.card {
  position: relative;
  overflow: hidden;
  background: rgba(255,255,255,.38);
  border: 1px solid rgba(255,255,255,.48);
  border-radius: 26px;
  padding: 28px;
  box-shadow:
    0 22px 55px rgba(15,23,42,.12),
    inset 0 1px 0 rgba(255,255,255,.55);
  margin-bottom: 24px;
  backdrop-filter: blur(24px) saturate(170%);
  -webkit-backdrop-filter: blur(24px) saturate(170%);
}

.card::before {
  content: "";
  position: absolute;
  top: 0;
  left: 18px;
  right: 18px;
  height: 1px;
  background: rgba(255,255,255,.75);
}

.progress-card {
  background: rgba(255,255,255,.28);
  border: 1px solid rgba(255,255,255,.42);
  border-radius: 22px;
  padding: 26px;
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.58),
    0 14px 38px rgba(30,41,59,.08);
  backdrop-filter: blur(20px) saturate(160%);
  -webkit-backdrop-filter: blur(20px) saturate(160%);
}

.progress-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}

.progress-title {
  margin: 0;
  font-size: 25px;
  color: #111827;
}

.progress-description {
  margin-top: 7px;
  color: #4b5563;
  font-size: 15px;
}

.progress-right {
  text-align: right;
}

.progress-percent {
  font-size: 42px;
  font-weight: 900;
  color: #2563eb;
  line-height: 1;
}

.status-chip {
  display: inline-block;
  margin-top: 8px;
  padding: 8px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: bold;
  background: ${publicStatusColor};
  color: white;
  box-shadow:
    0 8px 20px rgba(15,23,42,.12),
    inset 0 1px 0 rgba(255,255,255,.35);
}

.progress-bar-wrap {
  width: 100%;
  height: 20px;
  background: rgba(255,255,255,.42);
  border-radius: 999px;
  overflow: hidden;
  margin-bottom: 16px;
  border: 1px solid rgba(255,255,255,.45);
  box-shadow: inset 0 2px 8px rgba(15,23,42,.08);
}

.progress-bar {
  height: 100%;
  width: ${soldPercentage}%;
  background: linear-gradient(90deg, rgba(22,163,74,.95), rgba(34,197,94,.85));
  border-radius: 999px;
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.55),
    0 0 18px rgba(34,197,94,.35);
}

.info-grid {
  display: grid;
  grid-template-columns: 420px 1fr;
  gap: 26px;
  align-items: stretch;
}

/* Información de campaña a la derecha */
.info-grid > .card:first-child {
  order: 2;
}

/* Precio y botones a la izquierda */
.info-grid > .card:last-child {
  order: 1;
}

.section-title {
  margin: 0 0 14px;
  font-size: 24px;
  color: #111827;
}

.description {
  color: #374151;
  line-height: 1.6;
  margin: 0;
  font-size: 16px;
}

.price-card {
  background: rgba(255,255,255,.30);
  border: 1px solid rgba(255,255,255,.46);
  border-radius: 22px;
  padding: 28px;
  min-height: 360px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.58),
    0 16px 36px rgba(30,41,59,.10);
  backdrop-filter: blur(22px) saturate(170%);
  -webkit-backdrop-filter: blur(22px) saturate(170%);
}

.price-label {
  color: #4b5563;
  font-size: 15px;
  margin-bottom: 8px;
}

.price {
  font-size: 44px;
  font-weight: 900;
  color: #16a34a;
  margin-bottom: 18px;
}


.button {
  position: relative;
  overflow: hidden;
  display: block;
  width: 100%;
  padding: 17px;
  color: white;
  text-decoration: none;
  text-align: center;
  border-radius: 17px;
  font-size: 19px;
  font-weight: 900;
  background: linear-gradient(135deg, rgba(37,99,235,.86), rgba(59,130,246,.68));
  border: 1px solid rgba(255,255,255,.32);
  box-shadow:
    0 13px 28px rgba(37,99,235,.25),
    inset 0 1px 0 rgba(255,255,255,.38);
  backdrop-filter: blur(16px) saturate(160%);
  -webkit-backdrop-filter: blur(16px) saturate(160%);
  transition: transform .18s ease, box-shadow .18s ease, opacity .18s ease;
}

.button-main {
  padding: 26px 18px !important;
  font-size: 25px !important;
  letter-spacing: 1.3px !important;
  text-transform: uppercase;
  background:
    linear-gradient(135deg, #00c853 0%, #2563eb 48%, #7c3aed 100%) !important;
  border: 2px solid rgba(255,255,255,.78) !important;
  border-radius: 22px !important;
  box-shadow:
    0 28px 60px rgba(37,99,235,.46),
    0 0 0 9px rgba(34,197,94,.13),
    inset 0 1px 0 rgba(255,255,255,.72) !important;
  animation: pulseButton 1.7s infinite;
}

@keyframes pulseButton {
  0% {
    transform: scale(1);
    box-shadow:
      0 22px 48px rgba(34,197,94,.35),
      0 0 0 6px rgba(34,197,94,.12),
      inset 0 1px 0 rgba(255,255,255,.55);
  }

  50% {
    transform: scale(1.025);
    box-shadow:
      0 26px 58px rgba(37,99,235,.45),
      0 0 0 10px rgba(37,99,235,.14),
      inset 0 1px 0 rgba(255,255,255,.60);
  }

  100% {
    transform: scale(1);
    box-shadow:
      0 22px 48px rgba(34,197,94,.35),
      0 0 0 6px rgba(34,197,94,.12),
      inset 0 1px 0 rgba(255,255,255,.55);
  }
}

.button::before {
  content: "";
  position: absolute;
  top: 1px;
  left: 1px;
  right: 1px;
  height: 48%;
  border-radius: 16px;
  background: linear-gradient(to bottom, rgba(255,255,255,.34), rgba(255,255,255,.07));
  pointer-events: none;
}

.button:hover {
  transform: translateY(-2px);
  opacity: .98;
  box-shadow:
    0 18px 38px rgba(37,99,235,.32),
    inset 0 1px 0 rgba(255,255,255,.42);
}

.button-dark {
  background: linear-gradient(135deg, rgba(17,24,39,.90), rgba(31,41,55,.76));
}

.button-secondary {
  background: linear-gradient(135deg, rgba(17,24,39,.90), rgba(31,41,55,.76));
  margin-top: 12px;
}

.button-whatsapp {
  background: linear-gradient(135deg, rgba(22,163,74,.90), rgba(34,197,94,.70));
  margin-top: 12px;
}

.finished-box {
  margin-top: 15px;
  padding: 16px;
  background: rgba(255,255,255,.38);
  color: #991b1b;
  border: 1px solid rgba(248,113,113,.32);
  border-radius: 16px;
  font-weight: bold;
  text-align: center;
  line-height: 1.4;
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
}

.small-note {
  margin-top: 12px;
  color: #4b5563;
  font-size: 13px;
  text-align: center;
}

.footer {
  text-align: center;
  padding: 28px;
  color: #6b7280;
  font-size: 14px;
}

@media (max-width: 800px) {
  .header h1 {
    font-size: 34px;
  }

  .container {
    margin-top: -35px;
  }

  .info-grid {
    grid-template-columns: 1fr;
  }

  .info-grid > .card:first-child {
  order: 2;
}

.info-grid > .card:last-child {
  order: 1;
}

  .progress-right {
    text-align: left;
  }

  .progress-percent {
    font-size: 36px;
  }

  .price {
    font-size: 38px;
  }
}

/* Vista pública compacta e intuitiva */
body.public-campaign-page {
  background:#f3f6fb;
  color:#0f172a;
}
.public-hero{padding:38px 20px 46px;background:linear-gradient(135deg,#12326d,#2563eb);color:#fff;text-align:center;box-shadow:0 12px 34px rgba(37,99,235,.20)}
.public-hero h1{margin:0;font-size:clamp(28px,5vw,44px);line-height:1.12}.public-hero p{margin:9px 0 0;color:#dbeafe;font-size:15px}
.public-shell{width:min(1120px,calc(100% - 28px));margin:-22px auto 0;position:relative;z-index:2;padding-bottom:30px}
.campaign-summary-card,.campaign-details{background:#fff;border:1px solid #dbe3ef;border-radius:22px;box-shadow:0 14px 36px rgba(15,23,42,.09)}
.campaign-summary-card{padding:22px}.campaign-summary-head{display:flex;justify-content:space-between;align-items:center;gap:14px;margin-bottom:16px}.campaign-summary-head h2{margin:0;font-size:20px}.campaign-status{display:inline-flex;padding:7px 12px;border-radius:999px;background:${publicStatusColor};color:#fff;font-size:12px;font-weight:900}
.campaign-facts{display:grid;grid-template-columns:1.35fr repeat(4,minmax(0,1fr));gap:10px}.campaign-fact{min-width:0;padding:13px;border-radius:14px;background:#f8fafc;border:1px solid #e2e8f0}.campaign-fact span{display:block;margin-bottom:5px;color:#64748b;font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:.03em}.campaign-fact b{display:block;color:#0f172a;font-size:14px;line-height:1.35;overflow-wrap:anywhere}.campaign-fact.price-fact{background:#ecfdf5;border-color:#bbf7d0}.campaign-fact.price-fact b{color:#15803d;font-size:22px}
.campaign-actions{display:grid;grid-template-columns:2fr 1fr 1fr;gap:10px;margin-top:16px}.campaign-action{display:flex;align-items:center;justify-content:center;min-height:50px;padding:12px;border-radius:13px;color:#fff;text-decoration:none;text-align:center;font-weight:900;font-size:14px}.campaign-action.primary{background:linear-gradient(135deg,#16a34a,#2563eb)}.campaign-action.contact{background:#0f172a}.campaign-action.share{background:#16a34a}.campaign-payment-note{margin:12px 0 0;padding:11px 13px;border-radius:12px;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;font-size:12px;line-height:1.45;text-align:center}
.campaign-details{margin-top:13px;overflow:hidden}.campaign-details summary{list-style:none;cursor:pointer;padding:17px 20px;color:#1e3a8a;font-weight:900;display:flex;align-items:center;justify-content:space-between}.campaign-details summary::-webkit-details-marker{display:none}.campaign-details summary::after{content:'＋';font-size:20px}.campaign-details[open] summary::after{content:'−'}.campaign-details-body{padding:0 20px 20px;border-top:1px solid #e2e8f0}.campaign-details-body .description{padding-top:16px;color:#334155;line-height:1.65}.detail-note{margin-top:12px;padding:13px;border-radius:13px;background:#f8fafc;border:1px solid #e2e8f0;color:#334155;font-size:13px;line-height:1.55}.detail-note.green{background:#ecfdf5;border-color:#bbf7d0;color:#166534}.detail-note.blue{background:#eff6ff;border-color:#bfdbfe;color:#1e3a8a}.public-footer{text-align:center;padding:20px;color:#64748b;font-size:12px}
@media(max-width:820px){.campaign-facts{grid-template-columns:repeat(2,minmax(0,1fr))}.campaign-fact:first-child{grid-column:1/-1}.campaign-actions{grid-template-columns:1fr 1fr}.campaign-action.primary{grid-column:1/-1}.public-shell{width:min(100% - 20px,1120px)}.campaign-summary-card{padding:15px}}
@media(max-width:480px){.public-hero{padding:28px 14px 38px}.campaign-facts{grid-template-columns:1fr 1fr}.campaign-fact{padding:11px}.campaign-fact b{font-size:12px}.campaign-fact.price-fact b{font-size:19px}.campaign-actions{grid-template-columns:1fr}.campaign-action.primary{grid-column:auto}.campaign-summary-head{align-items:flex-start}.campaign-summary-head h2{font-size:17px}}
</style>
</head>

<body class="public-campaign-page">
<header class="public-hero">
  <h1>${escapeHtml(campaign.title)}</h1>
  <p>Información clara para participar con confianza</p>
</header>

<main class="public-shell">
  <section class="campaign-summary-card">
    <div class="campaign-summary-head">
      <h2>Resumen de la campaña</h2>
      <span class="campaign-status">${publicStatusLabel}</span>
    </div>

    <div class="campaign-facts">
      <div class="campaign-fact"><span>Premio</span><b>${escapeHtml(campaign.prize || "-")}</b></div>
      <div class="campaign-fact"><span>Lotería</span><b>${getDrawProviderLabel(campaign.draw_provider)}</b></div>
      <div class="campaign-fact"><span>Modalidad</span><b>${getDrawModeLabel(campaign.draw_mode)}</b></div>
      <div class="campaign-fact"><span>Fecha del sorteo</span><b>${escapeHtml(formatDateForDisplay(campaign.draw_date))}</b></div>
      <div class="campaign-fact price-fact"><span>Valor por código</span><b>$${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}</b></div>
    </div>

    ${campaign.regulatory_authorization_number ? `
      <div style="margin-top:16px;padding:14px;border:1px solid rgba(255,255,255,.18);border-radius:14px;background:rgba(255,255,255,.07);line-height:1.5;">
        <b>Autorización regulatoria:</b>
        ${escapeHtml(campaign.regulatory_authorization_number)} ·
        ${escapeHtml(campaign.regulatory_authority || "Autoridad competente")}
        ${campaign.regulatory_authorization_url ? `
          · <a href="${escapeHtml(safeHttpUrl(campaign.regulatory_authorization_url))}" target="_blank" rel="noopener noreferrer" style="color:#93c5fd;font-weight:bold;">Ver soporte</a>
        ` : ""}
      </div>
    ` : ""}

    ${campaign.status === "active" ? `
      <div class="campaign-actions">
        <a class="campaign-action primary" href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar${referralCode ? `?ref=${encodeURIComponent(referralCode)}` : ""}">Participar ahora</a>
        ${organizerWhatsAppPhone ? `<a class="campaign-action contact" target="_blank" rel="noopener noreferrer" href="https://wa.me/${organizerWhatsAppPhone}?text=${contactOrganizerMessage}">Contactar</a>` : ""}
        <a class="campaign-action share" target="_blank" rel="noopener noreferrer" href="https://wa.me/?text=${whatsappShareText}">Compartir</a>
      </div>
      ${getCampaignInstallmentConfiguration(campaign).enabled ? `<p class="campaign-payment-note">Puedes pagar hasta en <b>${getCampaignInstallmentConfiguration(campaign).maximumInstallments} cuotas</b>. Escoges la forma de pago antes de continuar.</p>` : `<p class="campaign-payment-note">Tu código se asigna cuando el pago sea aprobado.</p>`}
    ` : campaign.status === "finished" ? `
      <div class="campaign-actions"><a class="campaign-action contact" href="/resultado/${campaign.id}">Ver resultado</a></div>
    ` : `<p class="campaign-payment-note">Esta campaña no está disponible para nuevas compras.</p>`}
  </section>

  <details class="campaign-details">
    <summary>Ver información completa</summary>
    <div class="campaign-details-body">
      <p class="description">${escapeHtml(campaign.description || "Campaña promocional disponible para participar de forma rápida y segura.")}</p>
      ${campaign.draw_provider === "baloto" ? `<div class="detail-note blue"><b>Regla Baloto:</b><br/>Se toman únicamente las cinco balotas principales del resultado oficial, sin incluir la súper balota. Se organizan de menor a mayor y se validan de acuerdo con la modalidad seleccionada.</div>` : ""}
      ${campaign.referral_program_enabled ? `<div class="detail-note green"><b>Programa de referidos:</b><br/>Por cada ${campaign.referral_required_approved_orders || 15} compras aprobadas mediante un enlace válido, la persona referidora podrá recibir un código promocional de cortesía para esta campaña. No es canjeable por dinero.</div>` : ""}
      <div class="detail-note"><b>Asignación:</b> el código promocional queda confirmado únicamente después de la aprobación del pago.</div>
    </div>
  </details>
</main>

<footer class="public-footer">© CampaClick — Plataforma de campañas promocionales</footer>

</body>
</html>
`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/r/:slug", async (req, res) => {
  return res.redirect(`/campanas/${req.params.slug}`);
});

app.get("/campanas", async (req, res) => {
  try {
    const { data: campaigns, error } = await supabase
  .from("rifas")
  .select("*")
  .eq("status", "active")
  .eq("is_public", true)
  .order("created_at", { ascending: false });

    if (error) throw error;

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">

<title>Campañas activas - CampaClick</title>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  font-family: Arial, sans-serif;
  color: white;
  background:
    radial-gradient(circle at 15% 12%, rgba(37,99,235,.62), transparent 34%),
    radial-gradient(circle at 85% 20%, rgba(124,58,237,.50), transparent 34%),
    radial-gradient(circle at 50% 90%, rgba(22,163,74,.22), transparent 35%),
    linear-gradient(135deg, #020617, #0f172a 48%, #111827);
  padding: 0;
}

body::before {
  content: "";
  position: fixed;
  inset: 0;
  background:
    linear-gradient(120deg, rgba(255,255,255,.10), transparent 35%),
    radial-gradient(circle at 55% 35%, rgba(255,255,255,.07), transparent 34%);
  pointer-events: none;
}

.header {
  position: relative;
  z-index: 1;
  padding: 58px 20px 88px;
  text-align: center;
}

.brand {
  width: 74px;
  height: 74px;
  margin: 0 auto 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 26px;
  background: rgba(255,255,255,.14);
  border: 1px solid rgba(255,255,255,.30);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  box-shadow:
    0 18px 48px rgba(0,0,0,.28),
    inset 0 1px 0 rgba(255,255,255,.30);
  font-size: 34px;
}

.header h1 {
  margin: 0;
  font-size: 48px;
  font-weight: 900;
  letter-spacing: .4px;
  text-shadow: 0 10px 28px rgba(0,0,0,.35);
}

.header p {
  margin: 12px auto 0;
  max-width: 720px;
  font-size: 18px;
  color: rgba(255,255,255,.80);
  line-height: 1.5;
}

.container {
  position: relative;
  z-index: 1;
  max-width: 1160px;
  margin: -48px auto 0;
  padding: 0 20px 44px;
}

.glass-card {
  background: rgba(255,255,255,.13);
  backdrop-filter: blur(24px);
  -webkit-backdrop-filter: blur(24px);
  border: 1px solid rgba(255,255,255,.28);
  border-radius: 32px;
  padding: 28px;
  box-shadow:
    0 30px 90px rgba(0,0,0,.36),
    inset 0 1px 0 rgba(255,255,255,.25);
}

.top-actions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 24px;
}

.top-actions a {
  text-decoration: none;
  padding: 13px 18px;
  border-radius: 16px;
  font-weight: 900;
  color: white;
  transition: transform .2s ease, opacity .2s ease;
  border: 1px solid rgba(255,255,255,.18);
}

.top-actions a:hover {
  transform: translateY(-2px);
  opacity: .92;
}

.btn-home {
  background: rgba(15,23,42,.72);
}

.btn-consult {
  background: linear-gradient(135deg, rgba(37,99,235,.95), rgba(124,58,237,.82));
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 18px;
}

.campaign {
  min-height: 330px;
  padding: 24px;
  border-radius: 28px;
  background: rgba(255,255,255,.12);
  border: 1px solid rgba(255,255,255,.24);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  box-shadow:
    0 22px 60px rgba(0,0,0,.28),
    inset 0 1px 0 rgba(255,255,255,.18);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  transition: transform .22s ease, box-shadow .22s ease, background .22s ease;
}

.campaign:hover {
  transform: translateY(-4px);
  background: rgba(255,255,255,.16);
  box-shadow:
    0 28px 72px rgba(0,0,0,.35),
    inset 0 1px 0 rgba(255,255,255,.24);
}

.campaign h2 {
  margin: 0 0 12px;
  font-size: 23px;
  color: white;
  line-height: 1.2;
  text-shadow: 0 8px 22px rgba(0,0,0,.25);
}

.description {
  color: rgba(255,255,255,.78);
  line-height: 1.55;
  font-size: 14px;
  margin-bottom: 16px;
}

.info {
  color: rgba(255,255,255,.82);
  font-size: 14px;
  line-height: 1.8;
  margin-bottom: 18px;
}

.info b {
  color: white;
}

.price {
  display: inline-block;
  font-size: 32px;
  font-weight: 900;
  color: #4ade80;
  margin-bottom: 16px;
  text-shadow: 0 10px 26px rgba(0,0,0,.32);
}

.btn {
  display: block;
  width: 100%;
  text-align: center;
  padding: 15px;
  color: white;
  text-decoration: none;
  border-radius: 18px;
  font-weight: 900;
  transition: transform .2s ease, opacity .2s ease;
}

.btn:hover {
  transform: translateY(-2px);
  opacity: .93;
}

.btn-primary {
  background: linear-gradient(135deg, rgba(37,99,235,.98), rgba(124,58,237,.86));
  box-shadow: 0 18px 40px rgba(37,99,235,.25);
}

.btn-secondary {
  background: rgba(15,23,42,.78);
  border: 1px solid rgba(255,255,255,.18);
  margin-top: 10px;
}

.empty {
  padding: 24px;
  background: rgba(245,158,11,.18);
  border: 1px solid rgba(253,230,138,.35);
  color: #fef3c7;
  border-radius: 22px;
  text-align: center;
  font-weight: 900;
}

.footer {
  position: relative;
  z-index: 1;
  text-align: center;
  padding: 26px;
  color: rgba(255,255,255,.62);
  font-size: 14px;
}

@media (max-width: 720px) {
  .header {
    padding: 38px 16px 72px;
  }

  .header h1 {
    font-size: 36px;
  }

  .header p {
    font-size: 15px;
  }

  .container {
    margin-top: -42px;
    padding: 0 14px 34px;
  }

  .glass-card {
    padding: 20px;
    border-radius: 28px;
  }

  .campaign {
    min-height: auto;
  }
}
</style>
</head>

<body>

<div class="header">
  <div class="brand">🎯</div>
  <h1>Campañas activas</h1>
  <p>Consulta las campañas disponibles y participa de forma segura con códigos asignados automáticamente.</p>
</div>

<div class="container">
  <div class="glass-card">

    <div class="top-actions">
      <a class="btn-home" href="/">Inicio</a>
      <a class="btn-consult" href="/consultar">Consultar mis códigos</a>
    </div>

    ${
      campaigns && campaigns.length > 0
        ? `
          <div class="grid">
            ${campaigns.map(campaign => `
              <div class="campaign">
                <div>
                  <h2>${escapeHtml(campaign.title || "Campaña")}</h2>

                  <div class="description">
                    ${escapeHtml(campaign.description || "Campaña promocional disponible para participar.")}
                  </div>

                  <div class="info">
                    <div><b>Premio:</b> ${escapeHtml(campaign.prize || "-")}</div>
                    <div><b>Fecha del sorteo:</b> ${escapeHtml(campaign.draw_date || "-")}</div>
                    <div><b>Sorteo:</b> ${getDrawProviderLabel(campaign.draw_provider)}</div>
                    <div><b>Modalidad:</b> ${getDrawModeLabel(campaign.draw_mode)}</div>
                  </div>

                  <div class="price">
                    $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}
                  </div>
                </div>

                <div>
                  <a class="btn btn-primary" href="/campanas/${encodeURIComponent(campaign.slug || "")}">
                    Ver campaña
                  </a>

                  <a class="btn btn-secondary" href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar">
                    Participar ahora
                  </a>
                </div>
              </div>
            `).join("")}
          </div>
        `
        : `
          <div class="empty">
            En este momento no hay campañas activas disponibles.
          </div>
        `
    }

  </div>
</div>

<div class="footer">
  © CampaClick — Plataforma de campañas promocionales
</div>

</body>
</html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/consultar", publicLookupLimiter, async (req, res) => {
  try {
    const phone = String(req.query.phone || "").trim();
    const orderReference = String(req.query.order_reference || "").trim();
    const orderIdMatch = orderReference.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i
    );
    const referenceId = orderIdMatch ? orderIdMatch[0] : "";

    let orders = [];

    if (phone && referenceId) {
      const cleanPhone = phone.replace(/\D/g, "");

      const { data: buyer, error: buyerError } = await supabase
        .from("buyers")
        .select("*")
        .eq("phone", cleanPhone)
        .maybeSingle();

      if (buyerError) throw buyerError;

      if (buyer) {
        let { data: ordersData, error: ordersError } = await supabase
          .from("orders")
          .select(`
            *,
            rifas(*),
            tickets(*),
            installment_plans(*)
          `)
          .eq("buyer_id", buyer.id)
          .eq("id", referenceId)
          .maybeSingle();

        if (ordersError) throw ordersError;

        // Los enlaces de pago por cuotas contienen el public_token del plan,
        // no el id de la orden. Si la referencia no identifica una orden,
        // resolvemos el plan y volvemos a validar que pertenezca al comprador.
        if (!ordersData) {
          const { data: installmentPlan, error: installmentPlanError } = await supabase
            .from("installment_plans")
            .select("order_id")
            .eq("public_token", referenceId)
            .maybeSingle();

          if (installmentPlanError) throw installmentPlanError;

          if (installmentPlan?.order_id) {
            const orderLookup = await supabase
              .from("orders")
              .select(`
                *,
                rifas(*),
                tickets(*),
                installment_plans(*)
              `)
              .eq("buyer_id", buyer.id)
              .eq("id", installmentPlan.order_id)
              .maybeSingle();

            if (orderLookup.error) throw orderLookup.error;
            ordersData = orderLookup.data;
          }
        }

        orders = ordersData ? [ordersData] : [];
      }
    }

    const baseUrl = APP_BASE_URL;

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Consultar mis códigos - CampaClick</title>

        <style>
          * {
            box-sizing: border-box;
          }

          body {
            margin: 0;
            min-height: 100vh;
            font-family: Arial, sans-serif;
            color: white;
            background:
              radial-gradient(circle at 15% 15%, rgba(37,99,235,.55), transparent 32%),
              radial-gradient(circle at 85% 20%, rgba(124,58,237,.45), transparent 34%),
              radial-gradient(circle at 50% 88%, rgba(22,163,74,.24), transparent 34%),
              linear-gradient(135deg, #020617, #0f172a 45%, #111827);
            padding: 26px;
          }

          body::before {
            content: "";
            position: fixed;
            inset: 0;
            background:
              linear-gradient(120deg, rgba(255,255,255,.10), transparent 38%),
              radial-gradient(circle at 50% 50%, rgba(255,255,255,.07), transparent 36%);
            pointer-events: none;
          }

          .container {
            position: relative;
            z-index: 1;
            width: 100%;
            max-width: 980px;
            margin: 0 auto;
            padding-top: 30px;
          }

          .glass-card {
            background: rgba(255,255,255,.13);
            backdrop-filter: blur(24px);
            -webkit-backdrop-filter: blur(24px);
            border: 1px solid rgba(255,255,255,.28);
            border-radius: 30px;
            padding: 34px;
            box-shadow:
              0 30px 90px rgba(0,0,0,.36),
              inset 0 1px 0 rgba(255,255,255,.25);
          }

          .brand {
            width: 70px;
            height: 70px;
            margin-bottom: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            border-radius: 24px;
            background: rgba(255,255,255,.16);
            border: 1px solid rgba(255,255,255,.32);
            box-shadow:
              0 16px 40px rgba(0,0,0,.22),
              inset 0 1px 0 rgba(255,255,255,.35);
            font-size: 32px;
          }

          h1 {
            margin: 0;
            font-size: 38px;
            font-weight: 900;
            letter-spacing: .2px;
            text-shadow: 0 8px 24px rgba(0,0,0,.24);
          }

          .subtitle {
            margin: 12px 0 26px;
            color: rgba(255,255,255,.78);
            line-height: 1.5;
            font-size: 16px;
          }

          label {
            display: block;
            margin-bottom: 8px;
            color: rgba(255,255,255,.88);
            font-weight: 800;
            font-size: 14px;
          }

          input {
            width: 100%;
            padding: 16px;
            border-radius: 16px;
            border: 1px solid rgba(255,255,255,.25);
            background: rgba(255,255,255,.13);
            color: white;
            outline: none;
            font-size: 16px;
            backdrop-filter: blur(12px);
            -webkit-backdrop-filter: blur(12px);
            box-shadow: inset 0 1px 0 rgba(255,255,255,.18);
            transition: border .2s ease, background .2s ease, box-shadow .2s ease;
          }

          input::placeholder {
            color: rgba(255,255,255,.48);
          }

          input:focus {
            border: 1px solid rgba(96,165,250,.85);
            background: rgba(255,255,255,.18);
            box-shadow:
              0 0 0 4px rgba(37,99,235,.22),
              inset 0 1px 0 rgba(255,255,255,.22);
          }

          .btn {
            display: block;
            width: 100%;
            margin-top: 16px;
            padding: 16px;
            border: none;
            border-radius: 18px;
            color: white;
            font-size: 17px;
            font-weight: 900;
            text-align: center;
            text-decoration: none;
            cursor: pointer;
            transition: transform .2s ease, opacity .2s ease, box-shadow .2s ease;
          }

          .btn:hover {
            transform: translateY(-2px);
            opacity: .94;
          }

          .btn-primary {
            background: linear-gradient(135deg, rgba(37,99,235,.98), rgba(124,58,237,.88));
            box-shadow: 0 18px 40px rgba(37,99,235,.28);
          }

          .btn-green {
            background: linear-gradient(135deg, rgba(22,163,74,.96), rgba(37,99,235,.80));
            box-shadow: 0 18px 40px rgba(22,163,74,.25);
          }

          .btn-dark {
            background: rgba(15,23,42,.72);
            border: 1px solid rgba(255,255,255,.18);
          }

          .btn-blue {
            background: rgba(37,99,235,.78);
            border: 1px solid rgba(255,255,255,.18);
          }

          .back-link {
            display: inline-block;
            margin-top: 18px;
            color: rgba(255,255,255,.82);
            font-weight: 800;
            text-decoration: none;
          }

          .back-link:hover {
            color: white;
          }

          .alert {
            margin-top: 24px;
            padding: 16px;
            border-radius: 18px;
            font-weight: 800;
            background: rgba(245,158,11,.20);
            border: 1px solid rgba(253,230,138,.35);
            color: #fef3c7;
          }

          .orders-title {
            margin: 30px 0 16px;
            font-size: 24px;
            font-weight: 900;
          }

          .orders-grid {
            display: grid;
            gap: 16px;
          }

          .order-card {
            background: rgba(255,255,255,.12);
            backdrop-filter: blur(20px);
            -webkit-backdrop-filter: blur(20px);
            border: 1px solid rgba(255,255,255,.22);
            border-radius: 24px;
            padding: 20px;
            box-shadow:
              0 18px 50px rgba(0,0,0,.24),
              inset 0 1px 0 rgba(255,255,255,.18);
          }

          .order-title {
            font-size: 20px;
            font-weight: 900;
            margin-bottom: 12px;
          }

          .info-line {
            margin-top: 8px;
            color: rgba(255,255,255,.82);
            line-height: 1.4;
          }

          .info-line b {
            color: white;
          }

          .coupon-wrap {
            margin-top: 14px;
          }

          .coupon-list {
            margin-top: 10px;
            display: flex;
            gap: 9px;
            flex-wrap: wrap;
          }

          .coupon {
            background: rgba(37,99,235,.85);
            color: white;
            padding: 9px 13px;
            border-radius: 999px;
            font-weight: 900;
            border: 1px solid rgba(255,255,255,.22);
            box-shadow: 0 10px 24px rgba(37,99,235,.20);
          }

          .pending-text {
            margin-top: 12px;
            color: #fef3c7;
            line-height: 1.5;
            font-weight: 700;
          }

          .actions {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
            gap: 10px;
            margin-top: 18px;
          }

          .actions .btn {
            margin-top: 0;
            padding: 14px;
            font-size: 14px;
          }

          @media (max-width: 720px) {
            body {
              padding: 14px;
            }

            .container {
              padding-top: 10px;
            }

            .glass-card {
              padding: 26px 20px;
              border-radius: 26px;
            }

            h1 {
              font-size: 30px;
            }

            .subtitle {
              font-size: 14px;
            }
          }
        </style>
      </head>

      <body>
        <main class="container">
          <section class="glass-card">
            <div class="brand">🔎</div>

            <h1>Consultar mis códigos</h1>

            <p class="subtitle">
              Por seguridad, ingresa el teléfono usado en la compra y pega el enlace
              de la orden o del plan de cuotas que recibiste por WhatsApp.
            </p>

            <form method="GET" action="/consultar">
              <label>Teléfono</label>

              <input
                type="text"
                name="phone"
                value="${escapeHtml(phone)}"
                placeholder="Ej: 3238123392"
                required
              />

              <label style="margin-top:14px;">Enlace de la orden o de cuotas</label>

              <input
                type="text"
                name="order_reference"
                value="${escapeHtml(orderReference)}"
                placeholder="Pega aquí el enlace recibido por WhatsApp"
                required
              />

              <button class="btn btn-primary" type="submit">
                Consultar códigos
              </button>
            </form>

            <a class="back-link" href="/">
              ← Volver al inicio
            </a>

            ${
              phone && orderReference && orders.length === 0
                ? `
                  <div class="alert">
                    No encontramos una orden que coincida con esos datos.
                  </div>
                `
                : ""
            }

            ${
              orders.length > 0
                ? `
                  <h2 class="orders-title">Órdenes encontradas</h2>

                  <div class="orders-grid">
                    ${orders.map(order => {
                     const visibleTickets = (order.tickets || [])
  .filter(t => ["active", "reserved_installment"].includes(String(t.status || "active")))
  .sort((a, b) => {
    const codeA = String(a.ticket_code || "");
    const codeB = String(b.ticket_code || "");
    return codeA.localeCompare(codeB, "es", { numeric: true });
  });

const coupons = visibleTickets
  .map(t => t.combination || t.ticket_code || "-")
  .join(", ");

                      const installmentPlan = Array.isArray(order.installment_plans)
                        ? order.installment_plans[0]
                        : order.installment_plans;

                      const paid = order.payment_status === "paid";

                      let paymentStatusLabel = order.payment_status || "created";

                      if (order.payment_status === "paid") {
                        paymentStatusLabel = "Pago aprobado";
                      }

                      if (order.payment_status === "created") {
                        paymentStatusLabel = "Pago pendiente";
                      }

                      if (order.payment_status === "failed") {
                        paymentStatusLabel = "Pago fallido";
                      }

                      if (order.payment_status === "partially_paid") {
                        paymentStatusLabel = "Plan de cuotas activo";
                      }

                      if (order.payment_status === "defaulted") {
                        paymentStatusLabel = "Plan incumplido - código liberado";
                      }

                      const shareText = encodeURIComponent(
                        `Hola, estos son mis códigos promocionales de la campaña ${order.rifas?.title || ""}: ${coupons || "pendientes"}. Consulta la orden aquí: ${baseUrl}${buildPublicOrderPath(order.id)}`
                      );

                      return `
                        <div class="order-card">
                          <div class="order-title">
                            ${escapeHtml(order.rifas?.title || "Campaña")}
                          </div>

                          <div class="info-line">
                            <b>Estado:</b> ${escapeHtml(paymentStatusLabel)}
                          </div>

                          <div class="info-line">
                            <b>Cantidad:</b> ${Number(order.qty || 0)}
                          </div>

                          <div class="info-line">
                            <b>Valor de la compra:</b> $${Number(order.subtotal || 0).toLocaleString("es-CO")}
                          </div>

                          ${order.payment_mode === "installments" ? `
                            <div class="info-line"><b>Pagado:</b> ${moneyCOP(order.amount_paid || 0)}</div>
                            <div class="info-line"><b>Saldo:</b> ${moneyCOP(order.balance_due || 0)}</div>
                          ` : ""}

                          ${
                            coupons
                              ? `
                                <div class="coupon-wrap">
                                  <b>${paid ? "Códigos asignados:" : "Códigos reservados:"}</b>

                                  <div class="coupon-list">
                                    ${visibleTickets.map(t => `
                                    <span class="coupon">
                                    ${escapeHtml(t.combination || t.ticket_code || "-")}
                                    </span>
                                    `).join("")}
                                  </div>
                                </div>
                              `
                              : `
                                <div class="pending-text">
                                  Aún no hay códigos promocionales asignados. Si ya pagaste,
                                  espera unos segundos y vuelve a consultar.
                                </div>
                              `
                          }

                          <div class="actions">
                            <a class="btn btn-green" href="${order.payment_mode === "installments" && installmentPlan?.public_token ? `/cuotas/${encodeURIComponent(installmentPlan.public_token)}` : buildPublicOrderPath(order.id)}">
                              ${paid ? "Ver orden" : order.payment_mode === "installments" ? "Ver y pagar cuotas" : "Continuar pago"}
                            </a>

                            <a class="btn btn-dark" href="/campanas/${encodeURIComponent(order.rifas?.slug || "")}">
                              Ver campaña
                            </a>

                            ${
                              coupons && paid
                                ? `
                                  <a
                                    class="btn btn-blue"
                                    target="_blank"
                                    href="https://wa.me/?text=${shareText}">
                                    Compartir códigos
                                  </a>
                                `
                                : ""
                            }
                          </div>
                        </div>
                      `;
                    }).join("")}
                  </div>
                `
                : ""
            }
          </section>
        </main>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/campanas/:slug/comprar", publicLookupLimiter, async (req, res) => {
  try {
    const { slug } = req.params;

    const referralCode = normalizeReferralCode(req.query.ref);

    const { data: campaign, error } = await supabase
      .from("rifas")
      .select("*")
      .eq("slug", slug)
      .single();

    if (error || !campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (campaign.status !== "active") {
      if (campaign.status === "finished") {
        return res.redirect(`/resultado/${campaign.id}`);
      }

      return res.status(403).send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="utf-8"/>
          <meta name="viewport" content="width=device-width, initial-scale=1"/>
          <title>Campaña no disponible</title>
        </head>
        <body style="font-family:Arial;background:#020617;color:white;padding:40px;">
          <div style="max-width:620px;margin:auto;background:rgba(255,255,255,.12);backdrop-filter:blur(20px);padding:30px;border-radius:28px;text-align:center;">
            <h1>Campaña no disponible</h1>
            <p>Esta campaña aún no está habilitada para compras.</p>

            <a
              href="/campanas/${encodeURIComponent(campaign.slug || "")}"
              style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:14px;font-weight:bold;">
              Volver a la campaña
            </a>
          </div>
        </body>
        </html>
      `);
    }

    const minimumQty = getMinimumQtyByPrice(campaign.price_per_ticket);
    const installmentConfiguration = getCampaignInstallmentConfiguration(campaign);
    const installmentPlanOptions = installmentConfiguration.enabled
      ? Array.from(
          { length: installmentConfiguration.maximumInstallments - 1 },
          (_, index) => index + 2
        ).map(count => ({
          count,
          schedule: buildInstallmentSchedule(campaign, count, 1)
        }))
      : [];

const isLottery = isLotteryCampaign(campaign);

let usedLotteryNumbers = [];
let availableLotteryNumbers = [];

if (isLottery) {
  await releaseExpiredLotteryReservations();

  const existingTickets = await fetchAllSupabaseRows((from, to) =>
  supabase
    .from("tickets")
    .select("combination")
    .eq("rifa_id", campaign.id)
    .in("status", ["active", "reserved_installment"])
    .range(from, to)
);

 
  const { data: activeReservations, error: reservationsError } = await supabase
    .from("lottery_number_reservations")
    .select("selected_number")
    .eq("rifa_id", campaign.id)
    .eq("status", "reserved")
    .gt("expires_at", new Date().toISOString());

  if (reservationsError) throw reservationsError;

  const soldNumbers = (existingTickets || [])
    .map(t => String(t.combination || ""))
    .filter(Boolean);

  const reservedNumbers = (activeReservations || [])
    .map(r => String(r.selected_number || ""))
    .filter(Boolean);

  usedLotteryNumbers = [...soldNumbers, ...reservedNumbers];

  const usedSet = new Set(usedLotteryNumbers);

  availableLotteryNumbers = getAllLotteryNumbersByDrawMode(campaign.draw_mode)
    .filter(number => !usedSet.has(number));
}
    
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0"/>

        <title>Comprar - ${escapeHtml(campaign.title)}</title>

        <style>
          * {
            box-sizing: border-box;
          }

          body {
            margin: 0;
            min-height: 100vh;
            font-family: Arial, sans-serif;
            color: white;
            background:
              radial-gradient(circle at 15% 12%, rgba(37,99,235,.62), transparent 32%),
              radial-gradient(circle at 85% 18%, rgba(124,58,237,.52), transparent 34%),
              radial-gradient(circle at 45% 92%, rgba(16,185,129,.18), transparent 34%),
              linear-gradient(135deg, #020617, #0f172a 48%, #111827);
            padding: 24px;
            display: flex;
            align-items: center;
            justify-content: center;
            overflow-x: hidden;
          }

          body::before {
            content: "";
            position: fixed;
            inset: 0;
            background:
              linear-gradient(120deg, rgba(255,255,255,.10), transparent 35%),
              radial-gradient(circle at 55% 35%, rgba(255,255,255,.08), transparent 34%);
            pointer-events: none;
          }

          .glass-card {
            position: relative;
            z-index: 1;
            width: 100%;
            max-width: 820px;
            background: rgba(255,255,255,.13);
            backdrop-filter: blur(24px);
            -webkit-backdrop-filter: blur(24px);
            border: 1px solid rgba(255,255,255,.28);
            border-radius: 34px;
            padding: 34px;
            box-shadow:
              0 30px 90px rgba(0,0,0,.36),
              inset 0 1px 0 rgba(255,255,255,.24);
          }

          .top-badge {
            width: 76px;
            height: 76px;
            margin: 0 auto 18px;
            display: flex;
            align-items: center;
            justify-content: center;
            border-radius: 28px;
            background: rgba(255,255,255,.14);
            border: 1px solid rgba(255,255,255,.30);
            backdrop-filter: blur(18px);
            -webkit-backdrop-filter: blur(18px);
            box-shadow:
              0 18px 48px rgba(0,0,0,.28),
              inset 0 1px 0 rgba(255,255,255,.30);
            font-size: 36px;
          }

          h1 {
            margin: 0;
            text-align: center;
            font-size: 38px;
            font-weight: 900;
            letter-spacing: .3px;
            line-height: 1.15;
            text-shadow: 0 10px 28px rgba(0,0,0,.35);
          }

          .price {
            margin: 18px auto 24px;
            width: fit-content;
            padding: 12px 22px;
            border-radius: 999px;
            background: rgba(34,197,94,.16);
            border: 1px solid rgba(134,239,172,.38);
            color: #86efac;
            font-size: 32px;
            font-weight: 900;
            box-shadow: inset 0 1px 0 rgba(255,255,255,.18);
          }

          .form-grid {
            display: grid;
            grid-template-columns: repeat(2,minmax(0,1fr));
            gap: 16px;
          }

          .purchase-main-section { grid-column:1 / -1; }

          .purchase-summary {
            display:grid;
            grid-template-columns:repeat(4,minmax(0,1fr));
            gap:8px;
            margin:0 0 18px;
          }

          .purchase-summary div {
            min-width:0;
            padding:11px;
            border-radius:13px;
            background:rgba(255,255,255,.09);
            border:1px solid rgba(255,255,255,.17);
          }

          .purchase-summary span {
            display:block;
            margin-bottom:4px;
            color:#93c5fd;
            font-size:10px;
            font-weight:900;
            text-transform:uppercase;
          }

          .purchase-summary b {
            display:block;
            color:#fff;
            font-size:12px;
            line-height:1.35;
            overflow-wrap:anywhere;
          }

          label {
            display: block;
            margin-bottom: 8px;
            color: rgba(255,255,255,.86);
            font-weight: bold;
          }

          input {
            width: 100%;
            padding: 15px 16px;
            border-radius: 17px;
            border: 1px solid rgba(255,255,255,.26);
            background: rgba(255,255,255,.12);
            color: white;
            outline: none;
            font-size: 16px;
            backdrop-filter: blur(12px);
            -webkit-backdrop-filter: blur(12px);
            box-shadow: inset 0 1px 0 rgba(255,255,255,.16);
          }

          input::placeholder {
            color: rgba(255,255,255,.48);
          }

          input:focus {
            border-color: rgba(96,165,250,.85);
            box-shadow:
              0 0 0 4px rgba(37,99,235,.22),
              inset 0 1px 0 rgba(255,255,255,.18);
          }

          select {
            width: 100%;
            padding: 15px 16px;
            border-radius: 17px;
            border: 1px solid rgba(255,255,255,.26);
            background: #172033;
            color: white;
            outline: none;
            font-size: 16px;
          }

          .installment-box {
            margin-top: 16px;
            padding: 16px;
            border-radius: 20px;
            background: rgba(16,185,129,.14);
            border: 1px solid rgba(110,231,183,.34);
          }

          .installment-preview {
            margin-top: 12px;
            display: grid;
            gap: 7px;
          }

          .installment-row {
            display: flex;
            justify-content: space-between;
            gap: 12px;
            padding: 9px 11px;
            border-radius: 12px;
            background: rgba(255,255,255,.10);
          }

          .info-box {
            margin-top: 6px;
            padding: 15px;
            border-radius: 20px;
            background: rgba(255,255,255,.11);
            border: 1px solid rgba(255,255,255,.22);
            color: rgba(255,255,255,.82);
            line-height: 1.5;
            box-shadow: inset 0 1px 0 rgba(255,255,255,.12);
          }

          .rule-box {
            margin-top: 12px;
            padding: 16px;
            border-radius: 22px;
            background: rgba(37,99,235,.20);
            border: 1px solid rgba(147,197,253,.35);
            color: rgba(255,255,255,.88);
            line-height: 1.5;
          }

          .pay-button {
            width: 100%;
            margin-top: 22px;
            padding: 18px;
            border: none;
            border-radius: 20px;
            background: linear-gradient(135deg, #2563eb, #7c3aed);
            color: white;
            font-size: 19px;
            font-weight: 900;
            cursor: pointer;
            box-shadow:
              0 18px 42px rgba(37,99,235,.34),
              inset 0 1px 0 rgba(255,255,255,.20);
            transition: transform .2s ease, opacity .2s ease;
          }

          .pay-button:hover {
            transform: translateY(-2px);
            opacity: .94;
          }

          .back {
            display: block;
            margin-top: 18px;
            text-align: center;
            color: rgba(255,255,255,.78);
            font-weight: bold;
            text-decoration: none;
          }

          .back:hover {
            color: white;
          }

          .small-note {
            margin-top: 14px;
            text-align: center;
            color: rgba(255,255,255,.62);
            font-size: 13px;
            line-height: 1.4;
          }

          .lottery-board-box {
  margin-top: 18px;
  padding: 18px;
  border-radius: 22px;
  background: rgba(255,255,255,.11);
  border: 1px solid rgba(255,255,255,.24);
  color: rgba(255,255,255,.88);
}

.lottery-board-box h3 {
  margin: 0 0 8px;
  color: white;
  font-size: 21px;
}

.lottery-board-box p {
  margin: 0 0 12px;
  line-height: 1.5;
  color: rgba(255,255,255,.76);
}

.selected-counter {
  margin: 12px 0;
  padding: 12px;
  border-radius: 15px;
  background: rgba(37,99,235,.20);
  border: 1px solid rgba(147,197,253,.30);
  font-weight: bold;
  text-align: center;
}

.lottery-search {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 10px;
  margin: 14px 0 10px;
}

.lottery-search input {
  min-width: 0;
}

.lottery-search button {
  padding: 0 18px;
  border: none;
  border-radius: 16px;
  background: linear-gradient(135deg, #22c55e, #2563eb);
  color: white;
  font-size: 15px;
  font-weight: 900;
  cursor: pointer;
}

.lottery-search button.random-number-button {
  background: linear-gradient(135deg, #f59e0b, #ea580c);
}

.lottery-search-status {
  min-height: 22px;
  margin: 0 0 10px;
  color: rgba(255,255,255,.82);
  font-size: 13px;
  font-weight: bold;
}

.lottery-search-status.success {
  color: #86efac;
}

.lottery-search-status.error {
  color: #fca5a5;
}

.random-selection-box {
  margin: 0 0 14px;
  padding: 13px;
  border-radius: 17px;
  background: rgba(245,158,11,.14);
  border: 1px solid rgba(253,230,138,.34);
}

.random-selection-box[hidden] {
  display: none;
}

.random-selection-toggle {
  width: 100%;
  padding: 11px 14px;
  border: none;
  border-radius: 13px;
  background: rgba(255,255,255,.14);
  color: #fef3c7;
  font-size: 14px;
  font-weight: 900;
  cursor: pointer;
}

.random-selection-values {
  margin-top: 11px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}

.random-selection-values[hidden] {
  display: none;
}

.random-selection-value {
  min-width: 54px;
  padding: 9px 11px;
  border-radius: 12px;
  background: linear-gradient(135deg, #f59e0b, #ea580c);
  color: white;
  text-align: center;
  font-weight: 900;
}

.lottery-board {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(64px, 1fr));
  gap: 9px;
  max-height: 360px;
  overflow-y: auto;
  padding: 6px;
}

.lottery-number {
  cursor: pointer;
}

.lottery-number input {
  display: none;
}

.lottery-number span {
  display: block;
  padding: 11px 8px;
  border-radius: 14px;
  text-align: center;
  font-weight: 900;
  background: rgba(255,255,255,.14);
  color: white;
  border: 1px solid rgba(255,255,255,.24);
  transition: transform .15s ease, background .15s ease, border .15s ease;
}

.lottery-number input:checked + span {
  background: linear-gradient(135deg, #22c55e, #2563eb);
  border-color: rgba(255,255,255,.65);
  transform: scale(1.04);
}

.lottery-number.search-highlight span {
  outline: 4px solid rgba(250,204,21,.88);
  outline-offset: 2px;
  box-shadow: 0 0 24px rgba(250,204,21,.48);
}

.lottery-board::-webkit-scrollbar {
  width: 10px;
}

.lottery-board::-webkit-scrollbar-track {
  background: rgba(255,255,255,.10);
  border-radius: 999px;
}

.lottery-board::-webkit-scrollbar-thumb {
  background: rgba(255,255,255,.36);
  border-radius: 999px;
}

.number-browser {
  margin-top:12px;
  border:1px solid rgba(147,197,253,.30);
  border-radius:16px;
  background:rgba(37,99,235,.12);
  overflow:hidden;
}

.number-browser summary {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  padding:14px;
  color:#dbeafe;
  font-weight:900;
  cursor:pointer;
  list-style:none;
}

.number-browser summary::-webkit-details-marker { display:none; }
.number-browser summary::after { content:'＋';font-size:20px; }
.number-browser[open] summary::after { content:'−'; }
.number-browser-content { padding:0 10px 10px; }

body.purchase-page {
  display:block;
  min-height:100vh;
  padding:24px;
  background:#0b1220;
}

body.purchase-page::before { display:none; }

body.purchase-page .glass-card {
  margin:0 auto;
  max-width:780px;
  background:#111827;
  border-color:#334155;
  backdrop-filter:none;
  -webkit-backdrop-filter:none;
}

body.purchase-page .top-badge {
  width:58px;
  height:58px;
  margin-bottom:12px;
  border-radius:20px;
  font-size:27px;
}

body.purchase-page h1 {
  font-size:30px;
  line-height:1.12;
}

body.purchase-page .price {
  margin:13px auto 18px;
  padding:9px 18px;
  font-size:25px;
}

.purchase-section-title {
  margin:4px 0 12px;
  color:#fff;
  font-size:18px;
  font-weight:900;
}

.quantity-control-row {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:14px;
}

.quantity-control-row label {
  margin:0;
  font-size:16px;
}

.quantity-label-helper {
  margin-left:4px;
  color:#94a3b8;
  font-size:12px;
  font-weight:700;
}

.quantity-stepper {
  display:grid;
  grid-template-columns:48px 62px 48px;
  align-items:stretch;
  flex:0 0 auto;
  overflow:hidden;
  border:1px solid #475569;
  border-radius:999px;
  background:#1e293b;
}

.quantity-stepper button {
  border:0;
  background:transparent;
  color:#fff;
  font-size:26px;
  font-weight:900;
  cursor:pointer;
}

.quantity-stepper button:first-child { border-right:1px solid #475569; }
.quantity-stepper button:last-child { border-left:1px solid #475569; }
.quantity-stepper button:disabled { opacity:.35;cursor:not-allowed; }

.quantity-stepper input {
  min-width:0;
  padding:12px 8px;
  border:0;
  border-radius:0;
  background:transparent;
  text-align:center;
  font-size:18px;
  font-weight:900;
  box-shadow:none;
}

.quantity-stepper input::-webkit-outer-spin-button,
.quantity-stepper input::-webkit-inner-spin-button {
  margin:0;
  -webkit-appearance:none;
}

.quantity-stepper input[type=number] { -moz-appearance:textfield; }

.reservation-details {
  margin-top:12px;
  border:1px solid rgba(253,230,138,.32);
  border-radius:15px;
  background:rgba(245,158,11,.12);
  overflow:hidden;
}

.reservation-details summary {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  padding:12px 13px;
  color:#fef3c7;
  font-size:13px;
  font-weight:900;
  cursor:pointer;
  list-style:none;
}

.reservation-details summary::-webkit-details-marker { display:none; }
.reservation-details summary::after { content:'＋';font-size:18px; }
.reservation-details[open] summary::after { content:'−'; }
.reservation-details p {
  margin:0;
  padding:0 13px 13px;
  color:#fde68a;
  font-size:12px;
  line-height:1.45;
}

.terms-box {
  margin-top:15px;
  padding:13px;
  border-radius:16px;
  background:#1e293b;
  border:1px solid #475569;
  color:#e2e8f0;
  line-height:1.4;
  font-size:13px;
}

.installment-help {
  margin-top:10px;
  border-top:1px solid rgba(110,231,183,.25);
}

.installment-help summary {
  display:flex;
  justify-content:space-between;
  gap:10px;
  padding-top:10px;
  color:#bfdbfe;
  font-size:13px;
  font-weight:900;
  cursor:pointer;
  list-style:none;
}

.installment-help summary::-webkit-details-marker { display:none; }
.installment-help summary::after { content:'＋';font-size:17px; }
.installment-help[open] summary::after { content:'−'; }
.installment-help p {
  margin:8px 0 0;
  color:#d1fae5;
  font-size:12px;
  line-height:1.45;
}
.installment-help a {
  display:inline-block;
  margin-top:7px;
  color:#bfdbfe;
  font-size:12px;
  font-weight:900;
}


          @media (max-width: 700px) {
            body {
              align-items: flex-start;
              padding: 16px;
            }

            .glass-card {
              padding: 20px;
              border-radius: 30px;
            }

            h1 {
              font-size: 29px;
            }

          .price {
              font-size: 28px;
            }

            .lottery-search {
              grid-template-columns: 1fr;
            }

            .lottery-search button {
              min-height: 50px;
            }

            .form-grid { grid-template-columns:1fr; }

            .purchase-summary {
              grid-template-columns:repeat(2,minmax(0,1fr));
              gap:7px;
            }

            .purchase-summary div { padding:10px; }

            body.purchase-page {
              padding:10px;
            }

            body.purchase-page .glass-card {
              padding:18px 16px;
              border-radius:24px;
            }

            body.purchase-page h1 { font-size:25px; }
            body.purchase-page .price { font-size:23px; }

            .lottery-board-box {
              padding:14px;
              border-radius:18px;
            }

            .lottery-search {
              grid-template-columns:1fr 1fr;
              gap:8px;
            }

            .lottery-search input { grid-column:1 / -1; }

            .lottery-search button {
              padding:10px 8px;
              min-height:46px;
              font-size:13px;
            }

            .installment-box { padding:14px; }
            .pay-button { margin-top:15px; }

            .purchase-main-section { grid-column:auto; }
          }
        </style>
      </head>

      <body class="purchase-page">
        <div class="glass-card">
          <div class="top-badge">🎯</div>

          <h1>${escapeHtml(campaign.title)}</h1>

          <div class="price">
            $${Number(campaign.price_per_ticket || 0).toLocaleString("es-CO")}
          </div>

          <div class="purchase-summary">
            <div><span>Premio</span><b>${escapeHtml(campaign.prize || "-")}</b></div>
            <div><span>Lotería</span><b>${getDrawProviderLabel(campaign.draw_provider)}</b></div>
            <div><span>Modalidad</span><b>${getDrawModeLabel(campaign.draw_mode)}</b></div>
            <div><span>Fecha del sorteo</span><b>${escapeHtml(formatDateForDisplay(campaign.draw_date))}</b></div>
          </div>

          <form method="POST" action="/campanas/${escapeHtml(campaign.slug)}/comprar">
          <input type="hidden" name="referral_code" value="${escapeHtml(referralCode)}">
            <div class="form-grid">

              <div class="purchase-main-section purchase-section-title">Tus datos</div>

              <div>
                <label>Nombre completo</label>
                <input
                  type="text"
                  name="buyer_name"
                  required
                  placeholder="Escribe tu nombre completo"
                >
              </div>

              <div>
                <label>Teléfono</label>
                <input
                  type="text"
                  name="buyer_phone"
                  required
                  placeholder="Ej: 3238123392"
                >
              </div>

              
              <div class="purchase-main-section">
                <div class="purchase-section-title">Tu compra</div>
                <div class="quantity-control-row">
                  <label for="qty">
                    Cantidad de códigos <span class="quantity-label-helper">(boletas)</span>
                  </label>

                  <div class="quantity-stepper" aria-label="Selector de cantidad de códigos">
                    <button type="button" id="decreaseQty" aria-label="Disminuir cantidad">−</button>
                    <input
                      type="number"
                      id="qty"
                      name="qty"
                      min="${minimumQty}"
                      max="${Math.min(20, Number(campaign.available_tickets || 0))}"
                      value="${minimumQty}"
                      readonly
                      required
                      aria-live="polite"
                    >
                    <button type="button" id="increaseQty" aria-label="Aumentar cantidad">＋</button>
                  </div>
                </div>

                ${
                  installmentConfiguration.enabled
                    ? `
                      <div class="installment-box">
                        <label for="installmentCount">Forma de pago</label>

                        <select id="installmentCount" name="installment_count">
                          <option value="1">Pago completo</option>
                          ${installmentPlanOptions.map(option => `
                            <option value="${option.count}">
                              ${option.count} cuotas
                            </option>
                          `).join("")}
                        </select>

                        <div id="installmentPreview" class="installment-preview"></div>

                        <details class="installment-help">
                          <summary>¿Cómo funcionan las cuotas?</summary>
                          <p>
                            Puedes pagar hasta en <b>${installmentConfiguration.maximumInstallments} cuotas</b>.
                            El número queda reservado cuando Wompi aprueba la primera.
                          </p>
                          <a
                            href="/politica-campanas#pagos-cuotas"
                            target="_blank"
                            rel="noopener noreferrer"
                          >Ver condiciones completas</a>
                        </details>
                      </div>
                    `
                    : ""
                }

${
  isLottery
    ? `
      <div class="lottery-board-box">
        <h3>Elige tus números</h3>

        <p>
          Busca uno específico o deja que el sistema elija por ti.
        </p>

        <div class="selected-counter">
          Seleccionados: <b id="selectedCount">0</b> / <b id="requiredCount">${minimumQty}</b>
        </div>

        <div class="lottery-search">
          <input
            type="text"
            id="lotteryNumberSearch"
            inputmode="numeric"
            autocomplete="off"
            maxlength="${getLotteryDigitsByDrawMode(campaign.draw_mode)}"
            placeholder="Busca un número que te guste"
            aria-label="Buscar un número disponible"
          >

          <button type="button" id="lotteryNumberSearchButton">
            Buscar y seleccionar
          </button>

          <button
            type="button"
            id="randomLotteryNumberButton"
            class="random-number-button"
          >
            Seleccionar al azar
          </button>
        </div>

        <div
          id="lotteryNumberSearchStatus"
          class="lottery-search-status"
          role="status"
          aria-live="polite"
        ></div>

        <div id="randomSelectionBox" class="random-selection-box" hidden>
          <button
            type="button"
            id="randomSelectionToggle"
            class="random-selection-toggle"
            aria-expanded="false"
            aria-controls="randomSelectionValues"
          >
            Ver números elegidos por el sistema
          </button>

          <div
            id="randomSelectionValues"
            class="random-selection-values"
            hidden
          ></div>
        </div>

        <details class="number-browser" id="numberBrowser">
          <summary>Ver todos los números disponibles</summary>
          <div class="number-browser-content">
            <div class="lottery-board" id="lotteryBoard">
              ${
                availableLotteryNumbers.map(number => `
      <label class="lottery-number">
        <input
          type="checkbox"
          name="selected_numbers"
          value="${number}"
        >
        <span>${number}</span>
      </label>
    `).join("")
              }
            </div>
          </div>
        </details>

        <details class="reservation-details">
          <summary>¿Cómo se reservan mis números?</summary>
          <p>
            Los números elegidos se reservan temporalmente mientras realizas el pago.
            La asignación definitiva se confirma cuando Wompi aprueba la transacción.
          </p>
        </details>
      </div>
    `
    : ""
}
                
              </div>

            </div>
<div class="terms-box">
  <label style="display:flex;gap:10px;align-items:flex-start;margin:0;">
    <input
      type="checkbox"
      name="terms_accepted"
      value="true"
      required
      style="width:auto;margin-top:4px;"
    >

    <span>
      Acepto los
      <a href="/terminos-y-condiciones" target="_blank" style="color:#93c5fd;font-weight:bold;">
        términos y condiciones
      </a>,
      la
      <a href="/politica-privacidad" target="_blank" style="color:#93c5fd;font-weight:bold;">
        política de privacidad
      </a>
      y la
      <a href="/politica-campanas" target="_blank" style="color:#93c5fd;font-weight:bold;">
        política de campañas promocionales
      </a>.
      Autorizo el tratamiento de mis datos exclusivamente para tramitar esta compra,
      asignar los códigos, prevenir fraude y atender reclamaciones.
    </span>
  </label>

  <label style="display:flex;gap:10px;align-items:flex-start;margin:14px 0 0;">
    <input
      type="checkbox"
      name="whatsapp_operational_authorized"
      value="true"
      required
      style="width:auto;margin-top:4px;"
    >
    <span>
      Autorizo mensajes operativos por WhatsApp sobre esta orden, pagos, códigos,
      vencimientos y resultado. Esta autorización no incluye publicidad.
    </span>
  </label>
</div>
            <button class="pay-button" type="submit">
              Continuar al pago
            </button>
          </form>

          <a class="back" href="/campanas/${encodeURIComponent(campaign.slug || "")}">
            Volver a la campaña
          </a>
        </div>

<script>
  const lotteryDigits = ${isLottery ? getLotteryDigitsByDrawMode(campaign.draw_mode) : 0};
  const installmentPlanOptions = ${JSON.stringify(installmentPlanOptions)};
  const pricePerTicket = ${Math.round(Number(campaign.price_per_ticket || 0))};

  function formatMoney(value) {
    return "$" + Math.round(Number(value || 0)).toLocaleString("es-CO");
  }

  function updateInstallmentPreview() {
    const installmentSelect = document.getElementById("installmentCount");
    const preview = document.getElementById("installmentPreview");
    const qtyInput = document.getElementById("qty");

    if (!installmentSelect || !preview || !qtyInput) return;

    const count = Number(installmentSelect.value || 1);
    const qty = Math.max(1, Number(qtyInput.value || 1));

    if (count === 1) {
      preview.innerHTML = '<div class="installment-row"><span>Pago único</span><b>' +
        formatMoney(pricePerTicket * qty) + '</b></div>';
      return;
    }

    const plan = installmentPlanOptions.find(item => item.count === count);

    if (!plan) {
      preview.innerHTML = "";
      return;
    }

    preview.innerHTML = plan.schedule.map(item => {
      return '<div class="installment-row">' +
        '<span>Cuota ' + item.installmentNumber + ' · ' + item.dueDate + '</span>' +
        '<b>' + formatMoney(item.amount * qty) + '</b>' +
      '</div>';
    }).join("");
  }

  function syncQuantityButtons() {
    const qtyInput = document.getElementById("qty");
    const decreaseButton = document.getElementById("decreaseQty");
    const increaseButton = document.getElementById("increaseQty");

    if (!qtyInput) return;

    const minimum = Number(qtyInput.min || 1);
    const maximum = Number(qtyInput.max || minimum);
    const current = Number(qtyInput.value || minimum);

    if (decreaseButton) decreaseButton.disabled = current <= minimum;
    if (increaseButton) increaseButton.disabled = current >= maximum;
  }

  function changeQuantity(delta) {
    const qtyInput = document.getElementById("qty");

    if (!qtyInput) return;

    const minimum = Number(qtyInput.min || 1);
    const maximum = Number(qtyInput.max || minimum);
    const current = Number(qtyInput.value || minimum);
    const next = Math.min(maximum, Math.max(minimum, current + delta));

    if (next === current) {
      syncQuantityButtons();
      return;
    }

    qtyInput.value = String(next);
    qtyInput.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function syncSelectedCount(changedCheckbox = null) {
    const qtyInput = document.getElementById("qty");
    const requiredCount = document.getElementById("requiredCount");
    const selectedCount = document.getElementById("selectedCount");

    const qty = Number(qtyInput?.value || 0);
    let selectedNumbers = document.querySelectorAll('input[name="selected_numbers"]:checked');

    if (selectedNumbers.length > qty && changedCheckbox) {
      changedCheckbox.checked = false;
      alert("Solo puedes seleccionar la misma cantidad de números que vas a comprar.");
      selectedNumbers = document.querySelectorAll('input[name="selected_numbers"]:checked');
    }

    if (requiredCount && qtyInput) {
      requiredCount.textContent = qtyInput.value || "0";
    }

    if (selectedCount) {
      selectedCount.textContent = selectedNumbers.length;
    }
  }

  function setLotterySearchStatus(message, type = "") {
    const status = document.getElementById("lotteryNumberSearchStatus");

    if (!status) return;

    status.textContent = message;
    status.className = "lottery-search-status" + (type ? " " + type : "");
  }

  function resetRandomSelectionBox() {
    const box = document.getElementById("randomSelectionBox");
    const values = document.getElementById("randomSelectionValues");
    const toggle = document.getElementById("randomSelectionToggle");

    if (box) box.hidden = true;

    if (values) {
      values.hidden = true;
      values.innerHTML = "";
    }

    if (toggle) {
      toggle.setAttribute("aria-expanded", "false");
      toggle.textContent = "Ver números elegidos por el sistema";
    }
  }

  function showRandomSelectionBox(numbers) {
    const box = document.getElementById("randomSelectionBox");
    const values = document.getElementById("randomSelectionValues");
    const toggle = document.getElementById("randomSelectionToggle");

    if (!box || !values || !toggle) return;

    values.innerHTML = numbers.map(number => {
      return '<span class="random-selection-value">' + number + '</span>';
    }).join("");

    box.hidden = false;
    values.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = "Ver números elegidos por el sistema";
  }

  function toggleRandomSelectionBox() {
    const values = document.getElementById("randomSelectionValues");
    const toggle = document.getElementById("randomSelectionToggle");

    if (!values || !toggle) return;

    const shouldShow = values.hidden;
    values.hidden = !shouldShow;
    toggle.setAttribute("aria-expanded", String(shouldShow));
    toggle.textContent = shouldShow
      ? "Ocultar números elegidos por el sistema"
      : "Ver números elegidos por el sistema";
  }

  function searchAndSelectLotteryNumber() {
    const searchInput = document.getElementById("lotteryNumberSearch");
    const qtyInput = document.getElementById("qty");

    if (!searchInput || !lotteryDigits) return;

    const digitsOnly = String(searchInput.value || "").replace(/\\D/g, "");

    if (!digitsOnly) {
      setLotterySearchStatus("Escribe el número que quieres buscar.", "error");
      searchInput.focus();
      return;
    }

    if (digitsOnly.length > lotteryDigits) {
      setLotterySearchStatus(
        "Para esta modalidad el número debe tener máximo " + lotteryDigits + " cifras.",
        "error"
      );
      searchInput.focus();
      return;
    }

    const normalizedNumber = digitsOnly.padStart(lotteryDigits, "0");
    searchInput.value = normalizedNumber;

    const matchingInput = Array.from(
      document.querySelectorAll('input[name="selected_numbers"]')
    ).find(input => input.value === normalizedNumber);

    if (!matchingInput) {
      setLotterySearchStatus(
        "El número " + normalizedNumber + " ya fue vendido o está reservado temporalmente.",
        "error"
      );
      return;
    }

    const selectedNumbers = document.querySelectorAll(
      'input[name="selected_numbers"]:checked'
    );
    const qty = Number(qtyInput?.value || 0);

    if (!matchingInput.checked && selectedNumbers.length >= qty) {
      setLotterySearchStatus(
        "Ya seleccionaste la cantidad de números que vas a comprar. Desmarca uno para cambiarlo.",
        "error"
      );
      return;
    }

    matchingInput.checked = true;
    resetRandomSelectionBox();
    syncSelectedCount(matchingInput);

    const numberLabel = matchingInput.closest(".lottery-number");

    if (numberLabel) {
      const numberBrowser = document.getElementById("numberBrowser");
      if (numberBrowser) numberBrowser.open = true;

      document.querySelectorAll(".lottery-number.search-highlight").forEach(item => {
        item.classList.remove("search-highlight");
      });

      numberLabel.classList.add("search-highlight");
      numberLabel.scrollIntoView({ behavior: "smooth", block: "center" });

      window.setTimeout(() => {
        numberLabel.classList.remove("search-highlight");
      }, 2200);
    }

    setLotterySearchStatus(
      "Número " + normalizedNumber + " disponible y seleccionado.",
      "success"
    );
  }

  function getSecureRandomIndex(maxExclusive) {
    const maximumUint32 = 0x100000000;
    const unbiasedLimit = maximumUint32 - (maximumUint32 % maxExclusive);
    const randomValues = new Uint32Array(1);

    do {
      window.crypto.getRandomValues(randomValues);
    } while (randomValues[0] >= unbiasedLimit);

    return randomValues[0] % maxExclusive;
  }

  function selectRandomLotteryNumber() {
    const qtyInput = document.getElementById("qty");
    const qty = Number(qtyInput?.value || 0);
    const availableInputs = Array.from(
      document.querySelectorAll('input[name="selected_numbers"]')
    );

    if (!Number.isInteger(qty) || qty <= 0 || availableInputs.length < qty) {
      setLotterySearchStatus(
        "No hay suficientes números disponibles para la cantidad que quieres comprar.",
        "error"
      );
      return;
    }

    availableInputs.forEach(input => {
      input.checked = false;
    });

    for (let index = availableInputs.length - 1; index > 0; index -= 1) {
      const randomIndex = getSecureRandomIndex(index + 1);
      [availableInputs[index], availableInputs[randomIndex]] =
        [availableInputs[randomIndex], availableInputs[index]];
    }

    const randomSelection = availableInputs.slice(0, qty);

    randomSelection.forEach(input => {
      input.checked = true;
    });

    syncSelectedCount();
    showRandomSelectionBox(randomSelection.map(input => input.value));

    const selectedLabels = randomSelection
      .map(input => input.closest(".lottery-number"))
      .filter(Boolean);

    document.querySelectorAll(".lottery-number.search-highlight").forEach(item => {
      item.classList.remove("search-highlight");
    });

    selectedLabels.forEach(label => {
      label.classList.add("search-highlight");
    });

    if (selectedLabels[0]) {
      selectedLabels[0].scrollIntoView({ behavior: "smooth", block: "center" });

      window.setTimeout(() => {
        selectedLabels.forEach(label => {
          label.classList.remove("search-highlight");
        });
      }, 2200);
    }

    setLotterySearchStatus(
      "El sistema seleccionó al azar " + qty +
        (qty === 1 ? " número disponible." : " números disponibles."),
      "success"
    );
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll('input[name="selected_numbers"]').forEach(input => {
      input.addEventListener("change", function () {
        resetRandomSelectionBox();
        syncSelectedCount(this);
      });
    });

    const qtyInput = document.getElementById("qty");
    const decreaseQtyButton = document.getElementById("decreaseQty");
    const increaseQtyButton = document.getElementById("increaseQty");

    if (qtyInput) {
      qtyInput.addEventListener("change", () => {
        document.querySelectorAll('input[name="selected_numbers"]').forEach(input => {
          input.checked = false;
        });

        resetRandomSelectionBox();
        setLotterySearchStatus("");
        syncSelectedCount();
        updateInstallmentPreview();
        syncQuantityButtons();
      });
    }

    if (decreaseQtyButton) {
      decreaseQtyButton.addEventListener("click", () => changeQuantity(-1));
    }

    if (increaseQtyButton) {
      increaseQtyButton.addEventListener("click", () => changeQuantity(1));
    }

    const installmentSelect = document.getElementById("installmentCount");

    if (installmentSelect) {
      installmentSelect.addEventListener("change", updateInstallmentPreview);
    }

    const lotterySearchInput = document.getElementById("lotteryNumberSearch");
    const lotterySearchButton = document.getElementById("lotteryNumberSearchButton");
    const randomLotteryNumberButton = document.getElementById("randomLotteryNumberButton");
    const randomSelectionToggle = document.getElementById("randomSelectionToggle");

    if (lotterySearchInput) {
      lotterySearchInput.addEventListener("input", function () {
        this.value = this.value.replace(/\\D/g, "").slice(0, lotteryDigits);
        setLotterySearchStatus("");
      });

      lotterySearchInput.addEventListener("keydown", event => {
        if (event.key === "Enter") {
          event.preventDefault();
          searchAndSelectLotteryNumber();
        }
      });
    }

    if (lotterySearchButton) {
      lotterySearchButton.addEventListener("click", searchAndSelectLotteryNumber);
    }

    if (randomLotteryNumberButton) {
      randomLotteryNumberButton.addEventListener("click", selectRandomLotteryNumber);
    }

    if (randomSelectionToggle) {
      randomSelectionToggle.addEventListener("click", toggleRandomSelectionBox);
    }

    syncSelectedCount();
    updateInstallmentPreview();
    syncQuantityButtons();
  });
</script>
        
      </body>
      </html>
    `);

  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/campanas/:slug/comprar", purchaseLimiter, async (req, res) => {
  try {
    const { slug } = req.params;

    const buyerName = String(req.body.buyer_name || "").trim();
    const buyerPhone = String(req.body.buyer_phone || "").trim();
    const cleanBuyerPhone = buyerPhone.replace(/\D/g, "");
    const buyerEmail = String(req.body.buyer_email || "").trim();
    const qty = Number(req.body.qty || 0);
    const requestedInstallmentCount = Number(req.body.installment_count || 1);
    const referralCode = normalizeReferralCode(req.body.referral_code);

    const termsAccepted = req.body.terms_accepted === "true";
    const whatsappOperationalAuthorized =
      req.body.whatsapp_operational_authorized === "true";

if (!termsAccepted) {
  return res.status(400).send("Debes aceptar los términos, condiciones y política de privacidad para continuar.");
}

if (!whatsappOperationalAuthorized) {
  return res.status(400).send(
    "Debes autorizar los mensajes operativos de esta orden para recibir pagos, códigos y resultados."
  );
}

    let selectedNumbers = req.body.selected_numbers || [];

if (!Array.isArray(selectedNumbers)) {
  selectedNumbers = selectedNumbers ? [selectedNumbers] : [];
}

    if (!buyerName || !cleanBuyerPhone) {
  return res.status(400).send("Faltan nombre o teléfono");
}

    if (cleanBuyerPhone.length < 10 || cleanBuyerPhone.length > 15) {
      return res.status(400).send("El teléfono del comprador no es válido.");
    }

    if (buyerEmail && !isValidEmailAddress(buyerEmail)) {
      return res.status(400).send("El correo electrónico no es válido.");
    }

    if (!Number.isInteger(qty) || qty <= 0 || qty > 20) {
      return res.status(400).send("Cantidad inválida");
    }

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("slug", slug)
      .single();

    if (campaignError || !campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

if (campaign.status !== "active") {
  return res.status(403).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Campaña no disponible</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Campaña no disponible</h1>
        <p>Esta campaña no está habilitada para compras en este momento.</p>

        ${
          campaign.status === "finished"
            ? `
              <a
                href="/resultado/${campaign.id}"
                style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
                Ver resultado
              </a>
            `
            : `
              <a
                href="/campanas/${encodeURIComponent(campaign.slug || "")}"
                style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
                Volver a la campaña
              </a>
            `
        }
      </div>
    </body>
    </html>
  `);
}

const installmentConfiguration = getCampaignInstallmentConfiguration(campaign);

if (!Number.isInteger(requestedInstallmentCount) || requestedInstallmentCount < 1) {
  return res.status(400).send("Cantidad de cuotas inválida.");
}

if (requestedInstallmentCount > 1) {
  if (!installmentConfiguration.enabled) {
    return res.status(400).send("Esta campaña no tiene habilitados los pagos a cuotas.");
  }

  if (requestedInstallmentCount > installmentConfiguration.maximumInstallments) {
    return res.status(400).send("La cantidad de cuotas supera el máximo disponible para esta campaña.");
  }
}

    const minimumQty = getMinimumQtyByPrice(campaign.price_per_ticket);

if (qty < minimumQty) {
  return res.status(400).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Cantidad mínima</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Cantidad mínima requerida</h1>

        <p>
          Para esta campaña, el valor del código promocional exige una compra mínima de
          <b>${minimumQty} cupones</b>.
        </p>

        <a
          href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar"
          style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Volver a comprar
        </a>
      </div>
    </body>
    </html>
  `);
}    

let finalSelectedNumbers = [];

if (isLotteryCampaign(campaign)) {
  try {
    finalSelectedNumbers = validateManualLotterySelection(
      campaign.draw_mode,
      selectedNumbers,
      qty
    );
  } catch (selectionError) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Selección inválida</title>
      </head>
      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
          <h1>Selección inválida</h1>

          <p>
            ${selectionError.message}
          </p>

          <a
            href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar"
            style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
            Volver a escoger números
          </a>
        </div>
      </body>
      </html>
    `);
  }

  const { data: existingTickets, error: existingTicketsError } = await supabase
  .from("tickets")
  .select("combination")
  .eq("rifa_id", campaign.id)
  .in("status", ["active", "reserved_installment"])
  .in("combination", finalSelectedNumbers);

  if (existingTicketsError) throw existingTicketsError;

  if (existingTickets && existingTickets.length > 0) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Número no disponible</title>
      </head>
      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
          <h1>Número no disponible</h1>

          <p>
            Uno o varios números seleccionados ya fueron vendidos.
            Por favor vuelve a escoger números disponibles.
          </p>

          <a
            href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar"
            style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
            Volver a escoger números
          </a>
        </div>
      </body>
      </html>
    `);
  }
}

const availableTickets = Number(campaign.available_tickets || 0);

if (qty > availableTickets) {
  return res.status(400).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Cantidad no disponible</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>No fue posible procesar la cantidad solicitada</h1>

        <p>
          En este momento no es posible asignar esa cantidad de códigos promocionales.
          Intenta con una cantidad menor.
        </p>

        <a
          href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar"
          style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Volver a comprar
        </a>
      </div>
    </body>
    </html>
  `);
}

const manualLotteryCombinations = finalSelectedNumbers;
    
    let referrerId = null;

if (campaign.referral_program_enabled && referralCode) {
  const { data: referrer, error: referrerError } = await supabase
    .from("campaign_referrers")
    .select("*")
    .eq("rifa_id", campaign.id)
    .eq("referral_code", referralCode)
    .eq("status", "active")
    .maybeSingle();

  if (referrerError) throw referrerError;

  if (referrer) {
    const referrerPhone = String(referrer.phone || "").replace(/\D/g, "");

    if (referrerPhone !== cleanBuyerPhone) {
      referrerId = referrer.id;
    }
  }
}
    
    let buyer = null;

    const { data: existingBuyer, error: existingBuyerError } = await supabase
      .from("buyers")
      .select("*")
      .eq("phone", cleanBuyerPhone)
      .maybeSingle();

    if (existingBuyerError) throw existingBuyerError;

    if (existingBuyer) {
      buyer = existingBuyer;
    } else {
      const { data: newBuyer, error: newBuyerError } = await supabase
        .from("buyers")
        .insert({
          full_name: buyerName,
          phone: cleanBuyerPhone,
          email: buyerEmail || null
        })
        .select()
        .single();

      if (newBuyerError) throw newBuyerError;
      buyer = newBuyer;
    }

const subtotal = qty * Number(campaign.price_per_ticket || 0);
    const isInstallmentOrder = requestedInstallmentCount > 1;
    const installmentSchedule = isInstallmentOrder
      ? buildInstallmentSchedule(campaign, requestedInstallmentCount, qty)
      : [];
    const firstPaymentAmount = isInstallmentOrder
      ? Number(installmentSchedule[0]?.amount || 0)
      : subtotal;
    // Una orden nueva no representa dinero recibido. El valor pagado solo se
    // registra despues de que Wompi confirme la transaccion.
    const totalPaid = 0;
    const commission = 0;

    const { data: order, error: orderError } = await supabase
  .from("orders")
  .insert({
    rifa_id: campaign.id,
    buyer_id: buyer.id,
    qty,
    subtotal,
    total_paid: totalPaid,
    amount_paid: 0,
    balance_due: subtotal,
    commission,
    payment_status: "created",
    payment_mode: isInstallmentOrder ? "installments" : "full",
    installment_count: isInstallmentOrder ? requestedInstallmentCount : 1,
    referral_code: referralCode || null,
    referrer_id: referrerId,
    selected_numbers: manualLotteryCombinations.length > 0 ? manualLotteryCombinations : null
  })
  .select()
  .single();

if (orderError) throw orderError;

await recordLegalConsent({
  req,
  actorType: "buyer",
  actorId: buyer.id,
  orderId: order.id,
  source: "public_purchase",
  purposes: [
    "tramitar_compra",
    "procesar_pagos",
    "asignar_codigos",
    "prevenir_fraude",
    "atender_reclamaciones",
    "mensajes_operativos_whatsapp"
  ]
});


if (isLotteryCampaign(campaign) && manualLotteryCombinations.length > 0) {
  try {
    await reserveLotteryNumbersForOrder({
      rifaId: campaign.id,
      orderId: order.id,
      phone: cleanBuyerPhone,
      selectedNumbers: manualLotteryCombinations
    });
  } catch (reservationError) {
    await supabase
      .from("orders")
      .update({
        payment_status: "failed",
        archived_at: new Date().toISOString(),
        archive_reason: "number_reservation_failed"
      })
      .eq("id", order.id);

    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Número no disponible</title>
      </head>
      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
          <h1>Número no disponible</h1>

          <p style="line-height:1.6;color:#374151;">
            ${reservationError.message}
          </p>

          <p style="line-height:1.6;color:#374151;">
            Por favor vuelve a escoger números disponibles.
          </p>

          <a
            href="/campanas/${encodeURIComponent(campaign.slug || "")}/comprar"
            style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
            Volver a escoger números
          </a>
        </div>
      </body>
      </html>
    `);
  }
}

    if (isInstallmentOrder) {
      const finalInstallment = installmentSchedule[installmentSchedule.length - 1];

      const { data: plan, error: planError } = await supabase
        .from("installment_plans")
        .insert({
          order_id: order.id,
          total_amount: subtotal,
          installment_count: requestedInstallmentCount,
          paid_installments: 0,
          amount_paid: 0,
          balance_due: subtotal,
          status: "pending_first",
          final_due_date: finalInstallment.dueDate,
          grace_days: 5
        })
        .select()
        .single();

      if (planError) throw planError;

      const scheduleRows = installmentSchedule.map(item => ({
        plan_id: plan.id,
        order_id: order.id,
        installment_number: item.installmentNumber,
        amount: item.amount,
        due_date: item.dueDate,
        grace_deadline: item.graceDeadline,
        status: "pending"
      }));

      const { data: insertedSchedules, error: scheduleError } = await supabase
        .from("installment_schedules")
        .insert(scheduleRows)
        .select();

      if (scheduleError) throw scheduleError;

      const firstInstallment = (insertedSchedules || []).find(
        item => Number(item.installment_number) === 1
      );

      if (!firstInstallment) {
        throw new Error("No fue posible crear la primera cuota.");
      }

      await ensurePendingPaymentForInstallment(firstInstallment);

      return res.redirect(`/cuotas/${plan.public_token}`);
    }

    const externalReference = `ord_${Date.now()}_${order.id.slice(0, 8)}`;

    const { error: paymentError } = await supabase
      .from("payments")
      .insert({
        order_id: order.id,
        provider: "manual",
        external_reference: externalReference,
        amount: firstPaymentAmount,
        platform_fee: 0,
        status: "pending"
      });

    if (paymentError) throw paymentError;

    return res.redirect(buildPublicOrderPath(order.id));
  } catch (error) {
    return sendServerError(res, error);
  }
});

async function finalizePaidOrder(orderId) {
  const { data: orderData, error: orderError } = await supabase
    .from("orders")
    .select(`
      *,
      rifas(*)
    `)
    .eq("id", orderId)
    .single();

  if (orderError) throw orderError;
  if (!orderData) throw new Error("Orden no encontrada para finalizar pago.");

  // Only the exceptional daily provider uses the atomic Wompi/ticket/activation
  // finalizer. The feature remains OFF; traditional campaigns keep this path.
  const dailySettlement = await finalizeDailyPaidOrderIfEnabled({
    order: orderData,
    supabase
  });
  if (dailySettlement) return dailySettlement;

  const expectedTicketsCount = Number(orderData.qty || 0);

  const { data: existingTickets, error: ticketsError } = await supabase
    .from("tickets")
    .select("id")
    .eq("order_id", orderId)
    .eq("status", "active");

  if (ticketsError) throw ticketsError;

  const activeTicketsCount = existingTickets ? existingTickets.length : 0;

if (activeTicketsCount === 0) {
  await assignTicketsToOrder(orderId);

  if (isLotteryCampaign(orderData.rifas)) {
    await markLotteryReservationsAsCompleted(orderId);
  }
} else if (activeTicketsCount !== expectedTicketsCount) {
  
    console.log("Orden pagada con códigos incompletos", {
      orderId,
      activeTicketsCount,
      expectedTicketsCount
    });

    throw new Error("La orden presenta códigos incompletos. Contacta soporte para validación.");
  }

  const { error: paidOrderUpdateError } = await supabase
    .from("orders")
    .update({
      payment_status: "paid",
      total_paid: Number(orderData.subtotal || orderData.total_paid || 0),
      amount_paid: Number(orderData.subtotal || orderData.total_paid || 0),
      balance_due: 0,
      commission: Math.round(Number(orderData.subtotal || orderData.total_paid || 0) * 0.05),
      archived_at: null,
      archive_reason: null
    })
    .eq("id", orderId);

  if (paidOrderUpdateError) throw paidOrderUpdateError;

  const counters = await reconcileCampaignCounters(orderData.rifa_id);

  await markLotteryReservationsAsCompleted(orderId);

  return {
    ok: true,
    orderId,
    expectedTicketsCount,
    realSoldTickets: counters.soldTickets
  };
}

async function removeReferralCreditForVoidedOrder(orderId) {
  const { error } = await supabase
    .from("campaign_referrals")
    .delete()
    .eq("order_id", orderId);

  if (error) throw error;
}

async function reverseVoidedFullPayment({ payment, transactionId }) {
  const approvedTransactionId = String(payment.provider_transaction_id || "");

  if (!matchesApprovedWompiTransaction({
    approvedTransactionId,
    incomingTransactionId: transactionId
  })) {
    console.log("VOIDED ignorado porque no corresponde a la transaccion aprobada", {
      paymentId: payment.id,
      approvedTransactionId,
      receivedTransactionId: transactionId
    });

    return { ok: true, skipped: true, reason: "transaction_id_mismatch" };
  }

  const order = payment.orders || null;
  const orderId = payment.order_id;
  const nowIso = new Date().toISOString();

  if (!orderId) {
    throw new Error("El pago anulado no tiene una orden asociada.");
  }

  const { error: paymentUpdateError } = await supabase
    .from("payments")
    .update({
      status: "failed",
      provider: "wompi",
      provider_transaction_id: transactionId,
      platform_fee: 0
    })
    .eq("id", payment.id)
    .eq("provider_transaction_id", transactionId);

  if (paymentUpdateError) throw paymentUpdateError;

  const { error: ticketUpdateError } = await supabase
    .from("tickets")
    .update({ status: "released" })
    .eq("order_id", orderId)
    .in("status", ["active", "reserved_installment"]);

  if (ticketUpdateError) throw ticketUpdateError;

  await releaseLotteryReservationsForOrder(orderId);

  const subtotal = Number(order?.subtotal || payment.amount || 0);
  const { error: orderUpdateError } = await supabase
    .from("orders")
    .update({
      payment_status: "failed",
      total_paid: 0,
      amount_paid: 0,
      balance_due: subtotal,
      commission: 0,
      archived_at: nowIso,
      archive_reason: "wompi_voided"
    })
    .eq("id", orderId);

  if (orderUpdateError) throw orderUpdateError;

  await removeReferralCreditForVoidedOrder(orderId);

  if (order?.rifa_id) {
    await reconcileCampaignCounters(order.rifa_id);
  }

  return { ok: true, reversed: true };
}

async function reverseVoidedInstallmentPayment({ payment, transactionId }) {
  const approvedTransactionId = String(payment.provider_transaction_id || "");

  if (!matchesApprovedWompiTransaction({
    approvedTransactionId,
    incomingTransactionId: transactionId
  })) {
    console.log("VOIDED de cuota ignorado porque no corresponde a la transaccion aprobada", {
      paymentId: payment.id,
      approvedTransactionId,
      receivedTransactionId: transactionId
    });

    return { ok: true, skipped: true, reason: "transaction_id_mismatch" };
  }

  const { data: installment, error: installmentError } = await supabase
    .from("installment_schedules")
    .select("*")
    .eq("id", payment.installment_id)
    .single();

  if (installmentError) throw installmentError;

  const { data: plan, error: planError } = await supabase
    .from("installment_plans")
    .select("*")
    .eq("id", installment.plan_id)
    .single();

  if (planError) throw planError;

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("*")
    .eq("id", plan.order_id)
    .single();

  if (orderError) throw orderError;

  const nowIso = new Date().toISOString();

  const { error: paymentUpdateError } = await supabase
    .from("payments")
    .update({
      status: "failed",
      provider: "wompi",
      provider_transaction_id: transactionId,
      platform_fee: 0
    })
    .eq("id", payment.id)
    .eq("provider_transaction_id", transactionId);

  if (paymentUpdateError) throw paymentUpdateError;

  const { error: installmentUpdateError } = await supabase
    .from("installment_schedules")
    .update({
      status: "pending",
      paid_at: null,
      updated_at: nowIso
    })
    .eq("id", installment.id);

  if (installmentUpdateError) throw installmentUpdateError;

  const { data: schedules, error: schedulesError } = await supabase
    .from("installment_schedules")
    .select("*")
    .eq("plan_id", plan.id)
    .order("installment_number", { ascending: true });

  if (schedulesError) throw schedulesError;

  const reversalState = buildInstallmentReversalState({
    schedules,
    totalAmount: plan.total_amount
  });
  const {
    approvedInstallments,
    amountPaid,
    balanceDue,
    hasApprovedInstallments,
    planStatus,
    orderStatus
  } = reversalState;

  const { error: planUpdateError } = await supabase
    .from("installment_plans")
    .update({
      status: planStatus,
      paid_installments: approvedInstallments,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      completed_at: null,
      updated_at: nowIso
    })
    .eq("id", plan.id);

  if (planUpdateError) throw planUpdateError;

  const { error: orderUpdateError } = await supabase
    .from("orders")
    .update({
      payment_status: orderStatus,
      total_paid: amountPaid,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      commission: Math.round(amountPaid * 0.05),
      archived_at: null,
      archive_reason: hasApprovedInstallments ? "wompi_installment_voided" : null
    })
    .eq("id", plan.order_id);

  if (orderUpdateError) throw orderUpdateError;

  if (hasApprovedInstallments) {
    const { error: ticketReserveError } = await supabase
      .from("tickets")
      .update({ status: "reserved_installment" })
      .eq("order_id", plan.order_id)
      .eq("status", "active");

    if (ticketReserveError) throw ticketReserveError;
  } else {
    const { error: ticketReleaseError } = await supabase
      .from("tickets")
      .update({ status: "released" })
      .eq("order_id", plan.order_id)
      .in("status", ["active", "reserved_installment"]);

    if (ticketReleaseError) throw ticketReleaseError;
    await releaseLotteryReservationsForOrder(plan.order_id);
  }

  await removeReferralCreditForVoidedOrder(plan.order_id);
  await reconcileCampaignCounters(order.rifa_id);

  return { ok: true, reversed: true, approvedInstallments };
}

app.get("/cuotas/:publicToken", async (req, res) => {
  try {
    const publicToken = String(req.params.publicToken || "").trim();

    const { data: plan, error: planError } = await supabase
      .from("installment_plans")
      .select("*")
      .eq("public_token", publicToken)
      .single();

    if (planError || !plan) {
      return res.status(404).send("Plan de cuotas no encontrado.");
    }

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("*, buyers(*), rifas(*)")
      .eq("id", plan.order_id)
      .single();

    if (orderError || !order) {
      return res.status(404).send("Orden no encontrada.");
    }

    let { data: schedules, error: schedulesError } = await supabase
      .from("installment_schedules")
      .select("*")
      .eq("plan_id", plan.id)
      .order("installment_number", { ascending: true });

    if (schedulesError) throw schedulesError;

    const wompiTransactionId = String(req.query.id || "").trim();

    if (wompiTransactionId) {
      if (!WOMPI_PRIVATE_KEY) {
        return res.status(500).send("Falta WOMPI_PRIVATE_KEY");
      }

      const wompiBaseUrl = WOMPI_PUBLIC_KEY?.startsWith("pub_test_")
        ? "https://sandbox.wompi.co/v1"
        : "https://production.wompi.co/v1";

      const wompiResponse = await fetch(
        `${wompiBaseUrl}/transactions/${encodeURIComponent(wompiTransactionId)}`,
        { headers: { Authorization: `Bearer ${WOMPI_PRIVATE_KEY}` } }
      );
      const wompiJson = await readWompiTransactionResponse(wompiResponse);
      const transaction = wompiJson?.data;
      const reference = String(transaction?.reference || "");

      const { data: payment, error: paymentError } = await supabase
        .from("payments")
        .select("*")
        .eq("external_reference", reference)
        .eq("order_id", order.id)
        .maybeSingle();

      if (paymentError) throw paymentError;

      if (!payment || !payment.installment_id) {
        return res.status(400).send("El pago no corresponde a este plan de cuotas.");
      }

      const belongsToPlan = (schedules || []).some(
        item => String(item.id) === String(payment.installment_id)
      );

      if (!belongsToPlan) {
        return res.status(400).send("La cuota no corresponde a este plan.");
      }

      const transactionAmountInCents = Number(transaction?.amount_in_cents || 0);
      const expectedAmountInCents = Math.round(Number(payment.amount || 0) * 100);

      if (
        transactionAmountInCents !== expectedAmountInCents ||
        String(transaction?.currency || "") !== "COP"
      ) {
        return res.status(400).send("El valor o la moneda del pago no corresponde a la cuota.");
      }

      const transactionStatus = String(transaction?.status || "");

      if (transactionStatus === "VOIDED" && payment.status === "approved") {
        await reverseVoidedInstallmentPayment({
          payment,
          transactionId: wompiTransactionId
        });

        return res.redirect(`/cuotas/${encodeURIComponent(publicToken)}`);
      }

      if (transactionStatus === "APPROVED") {
        await supabase
          .from("payments")
          .update({
            status: "approved",
            provider: "wompi",
            provider_transaction_id: wompiTransactionId,
            platform_fee: Math.round(Number(payment.amount || 0) * 0.05)
          })
          .eq("id", payment.id);

        await processApprovedInstallmentPayment({
          ...payment,
          status: "approved",
          provider_transaction_id: wompiTransactionId
        });

        return res.redirect(`/cuotas/${encodeURIComponent(publicToken)}`);
      }

      if (["DECLINED", "ERROR", "VOIDED"].includes(transactionStatus)) {
        await supabase
          .from("payments")
          .update({
            status: "failed",
            provider: "wompi",
            provider_transaction_id: wompiTransactionId
          })
          .eq("id", payment.id);

        return res.redirect(`/cuotas/${encodeURIComponent(publicToken)}`);
      }
    }

    const { data: freshPlan, error: freshPlanError } = await supabase
      .from("installment_plans")
      .select("*")
      .eq("id", plan.id)
      .single();

    if (freshPlanError) throw freshPlanError;

    const { data: freshSchedules, error: freshSchedulesError } = await supabase
      .from("installment_schedules")
      .select("*")
      .eq("plan_id", plan.id)
      .order("installment_number", { ascending: true });

    if (freshSchedulesError) throw freshSchedulesError;
    schedules = freshSchedules || [];

    const reservedCodeLabels = await getReservedCodeLabelsForOrder(order.id);
    const reservedCodeTitle = isLoteriaProvider(order.rifas?.draw_provider)
      ? reservedCodeLabels.length === 1
        ? "Número reservado"
        : "Números reservados"
      : reservedCodeLabels.length === 1
        ? "Código reservado"
        : "Códigos reservados";

    const nextInstallment = schedules.find(item =>
      ["pending", "overdue"].includes(item.status)
    );
    let pendingPayment = null;

    if (nextInstallment && ["pending_first", "active"].includes(freshPlan.status)) {
      pendingPayment = await ensurePendingPaymentForInstallment(nextInstallment);
    }

    let wompiForm = "";

    if (pendingPayment && WOMPI_PUBLIC_KEY && WOMPI_INTEGRITY_SECRET) {
      const currency = "COP";
      const amountInCents = Math.round(Number(pendingPayment.amount || 0) * 100).toString();
      const signature = generateWompiIntegritySignature(
        pendingPayment.external_reference,
        amountInCents,
        currency,
        WOMPI_INTEGRITY_SECRET
      );

      wompiForm = `
        <form action="https://checkout.wompi.co/p/" method="GET">
          <input type="hidden" name="public-key" value="${escapeHtml(WOMPI_PUBLIC_KEY)}">
          <input type="hidden" name="currency" value="COP">
          <input type="hidden" name="amount-in-cents" value="${amountInCents}">
          <input type="hidden" name="reference" value="${escapeHtml(pendingPayment.external_reference)}">
          <input type="hidden" name="signature:integrity" value="${escapeHtml(signature)}">
          <input type="hidden" name="redirect-url" value="${escapeHtml(`${APP_BASE_URL}/cuotas/${publicToken}`)}">

          <button type="submit" style="width:100%;padding:17px;background:#2563eb;color:white;border:none;border-radius:14px;font-size:18px;font-weight:900;cursor:pointer;">
            Pagar cuota ${nextInstallment.installment_number}: ${moneyCOP(nextInstallment.amount)}
          </button>
        </form>
      `;
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width,initial-scale=1"/>
        <title>Plan de cuotas - CampaClick</title>
      </head>
      <body style="margin:0;font-family:Arial;background:#f3f6fb;padding:24px;color:#111827;">
        <main style="max-width:760px;margin:auto;background:white;padding:26px;border-radius:20px;box-shadow:0 12px 34px rgba(0,0,0,.10);">
          <h1 style="margin-top:0;">Plan de cuotas</h1>

          <div style="padding:15px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;line-height:1.6;">
            <div><b>Campaña:</b> ${escapeHtml(order.rifas?.title || "-")}</div>
            <div><b>Comprador:</b> ${escapeHtml(order.buyers?.full_name || "-")}</div>
            <div><b>Total:</b> ${moneyCOP(freshPlan.total_amount)}</div>
            <div><b>Pagado:</b> ${moneyCOP(freshPlan.amount_paid)}</div>
            <div><b>Saldo:</b> ${moneyCOP(freshPlan.balance_due)}</div>
          </div>

          ${reservedCodeLabels.length > 0 ? `
            <div style="margin-top:14px;padding:15px;background:#f0fdf4;border:1px solid #86efac;border-radius:14px;line-height:1.6;">
              <div style="font-size:13px;color:#166534;font-weight:700;">${escapeHtml(reservedCodeTitle)}</div>
              <div style="margin-top:3px;font-size:22px;color:#14532d;font-weight:900;word-break:break-word;">
                ${reservedCodeLabels.map(escapeHtml).join(", ")}
              </div>
              <div style="margin-top:5px;font-size:12px;color:#166534;">
                La reserva se mantiene mientras el plan de cuotas permanezca al día.
              </div>
            </div>
          ` : ""}

          <div style="margin-top:18px;display:grid;gap:9px;">
            ${schedules.map(item => `
              <div style="display:flex;justify-content:space-between;gap:12px;padding:13px;border-radius:12px;background:${item.status === "approved" ? "#ecfdf5" : item.status === "overdue" ? "#fef2f2" : "#f9fafb"};border:1px solid #e5e7eb;">
                <span>
                  <b>Cuota ${item.installment_number}</b><br/>
                  <small>Vence: ${escapeHtml(item.due_date || "-")}</small>
                </span>
                <span style="text-align:right;">
                  <b>${moneyCOP(item.amount)}</b><br/>
                  <small>${item.status === "approved" ? "Pagada" : item.status === "overdue" ? "En gracia" : "Pendiente"}</small>
                </span>
              </div>
            `).join("")}
          </div>

          ${freshPlan.status === "paid" ? `
            <div style="margin-top:20px;padding:16px;background:#dcfce7;color:#166534;border-radius:14px;font-weight:bold;text-align:center;">
              Plan pagado completamente. Tus códigos están activos.
            </div>
          ` : freshPlan.status === "defaulted" ? `
            <div style="margin-top:20px;padding:16px;background:#fee2e2;color:#991b1b;border-radius:14px;font-weight:bold;text-align:center;">
              El plan incumplió el plazo de gracia y el código fue liberado. El valor pagado quedó registrado como saldo a favor.
            </div>
          ` : `
            <div style="margin-top:20px;">${wompiForm}</div>
            <div style="margin-top:12px;padding:13px;background:#fff7ed;color:#9a3412;border-radius:12px;font-size:13px;line-height:1.5;">
              Después del vencimiento tienes cinco días calendario de gracia. Si no realizas el pago, el código será liberado.
            </div>
          `}

          <a href="/consultar" style="display:block;margin-top:16px;padding:14px;background:#111827;color:white;text-align:center;text-decoration:none;border-radius:12px;font-weight:bold;">
            Consultar mis órdenes
          </a>
        </main>
      </body>
      </html>
    `);
  } catch (error) {
    console.error("Error mostrando plan de cuotas:", error);
    return sendServerError(res, error);
  }
});

app.get("/orden/:orderId", publicLookupLimiter, async (req, res) => {
  try {
    const { orderId } = req.params;

    if (!hasValidOrderAccess(req, orderId)) {
      return res.status(404).send("Orden no encontrada");
    }

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select(`
        *,
        rifas(*),
        buyers(*)
      `)
      .eq("id", orderId)
      .single();

    if (orderError || !order) {
      return res.status(404).send("Orden no encontrada");
    }

    if (order.payment_mode === "installments") {
      const { data: installmentPlan, error: installmentPlanError } = await supabase
        .from("installment_plans")
        .select("public_token")
        .eq("order_id", order.id)
        .maybeSingle();

      if (installmentPlanError) throw installmentPlanError;

      if (installmentPlan?.public_token) {
        return res.redirect(`/cuotas/${installmentPlan.public_token}`);
      }
    }

    const { data: payment, error: paymentError } = await supabase
      .from("payments")
      .select("*")
      .eq("order_id", orderId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (paymentError) throw paymentError;

    if (!payment) {
      return res.status(404).send("Pago no encontrado");
    }

    const wompiTransactionId = String(req.query.id || "").trim();

    // Daily Wompi confirmations and reversals must be authenticated and
    // committed through the signed webhook ledger, never through a GET
    // order-return URL. Traditional campaigns retain their established flow.
    if (wompiTransactionId && isDailyCampaign(order.rifas)) {
      res.set("Cache-Control","no-store");
      return res.status(202).send("Pago de campaña diaria en verificación. Consulta tu orden cuando Wompi confirme el evento firmado.");
    }

if (wompiTransactionId) {
  if (!WOMPI_PRIVATE_KEY) {
    return res.status(500).send("Falta WOMPI_PRIVATE_KEY");
  }

  const wompiBaseUrl = WOMPI_PUBLIC_KEY?.startsWith("pub_test_")
    ? "https://sandbox.wompi.co/v1"
    : "https://production.wompi.co/v1";

  if (!/^[A-Za-z0-9_-]{1,100}$/.test(wompiTransactionId)) {
    return res.status(400).send("El identificador de la transacción no es válido.");
  }

  const wompiEndpoint = new URL(
    `/v1/transactions/${encodeURIComponent(wompiTransactionId)}`,
    wompiBaseUrl
  );

  const allowedWompiOrigins = new Set([
    "https://sandbox.wompi.co",
    "https://production.wompi.co"
  ]);

  if (!allowedWompiOrigins.has(wompiEndpoint.origin)) {
    return res.status(400).send("El destino de verificación de la transacción no es válido.");
  }

  const wompiResponse = await fetch(wompiEndpoint.toString(), {
    headers: {
      Authorization: `Bearer ${WOMPI_PRIVATE_KEY}`
    }
  });

  const wompiJson = await readWompiTransactionResponse(wompiResponse);
  const transaction = wompiJson?.data;
  const transactionStatus = transaction?.status;

const transactionReference = String(transaction?.reference || "");
const transactionAmountInCents = Number(transaction?.amount_in_cents || 0);
const transactionCurrency = String(transaction?.currency || "");

const expectedReference = String(payment.external_reference || "");
const expectedAmountInCents = Math.round(Number(payment.amount || 0) * 100);

if (transactionReference !== expectedReference) {
  console.log("Referencia Wompi no coincide", {
    transactionReference,
    expectedReference
  });

  return res.status(400).send("La referencia del pago no corresponde a esta orden.");
}

if (transactionAmountInCents !== expectedAmountInCents) {
  console.log("Valor Wompi no coincide", {
    transactionAmountInCents,
    expectedAmountInCents
  });

  return res.status(400).send("El valor pagado no corresponde a esta orden.");
}

if (transactionCurrency !== "COP") {
  console.log("Moneda Wompi no válida", {
    transactionCurrency
  });

  return res.status(400).send("La moneda del pago no corresponde.");
}
  
  if (transactionStatus === "APPROVED") {
  const { data: claimedPayment, error: paymentUpdateError } = await supabase
    .from("payments")
    .update({
      status: "approved",
      provider: "wompi",
      provider_transaction_id: wompiTransactionId,
      platform_fee: Math.round(Number(payment.amount || 0) * 0.05)
    })
    .eq("id", payment.id)
    .neq("status", "approved")
    .select("id")
    .maybeSingle();

  if (paymentUpdateError) {
    console.error(
      "No fue posible actualizar el pago aprobado por Wompi:",
      paymentUpdateError
    );

    throw paymentUpdateError;
  }

  if (!claimedPayment) {
    // Wompi was queried above using server-side credentials, with exact
    // reference, amount and currency verified before entering this branch.
    const recoveryContext = {
      verifiedStatus: String(transactionStatus || ""),
      verifiedTransactionId: wompiTransactionId,
      paymentStatus: payment.status,
      recordedTransactionId: String(payment.provider_transaction_id || ""),
      orderStatus: order.payment_status,
      whatsappSent: order.whatsapp_sent
    };
    if (shouldReconcileVerifiedApprovedPayment(recoveryContext)) {
      await finalizePaidOrder(orderId);
      await sendOrderCouponsWhatsApp(orderId);
      await processReferralReward(orderId);
    } else if (shouldResendVerifiedOrderWhatsApp(recoveryContext)) {
      await sendOrderCouponsWhatsApp(orderId);
    }
    return res.redirect(buildPublicOrderPath(orderId));
  }

  await finalizePaidOrder(orderId);

  await sendOrderCouponsWhatsApp(orderId);
  await processReferralReward(orderId);

  return res.redirect(buildPublicOrderPath(orderId));
}

if (transactionStatus === "VOIDED" && payment.status === "approved") {
  await reverseVoidedFullPayment({
    payment: {
      ...payment,
      orders: order
    },
    transactionId: wompiTransactionId
  });

  return res.redirect(buildPublicOrderPath(orderId));
}
}

    const { data: tickets } = await supabase
  .from("tickets")
  .select("*")
  .eq("order_id", orderId)
  .eq("status", "active")
  .order("ticket_code", { ascending: true });

    if (!WOMPI_PUBLIC_KEY || !WOMPI_INTEGRITY_SECRET) {
      return res.status(500).send("Faltan variables de Wompi");
    }

    const currency = "COP";
    const amountInCents = Math.round(Number(payment.amount || 0) * 100).toString();
    const reference = payment.external_reference;
    const signature = generateWompiIntegritySignature(
      reference,
      amountInCents,
      currency,
      WOMPI_INTEGRITY_SECRET
    );

    const baseUrl = APP_BASE_URL;
    const redirectUrl = `${APP_BASE_URL}${buildPublicOrderPath(order.id)}`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Orden ${escapeHtml(order.id)}</title>
      </head>
      <body style="font-family: Arial, sans-serif; background:#f5f7fb; padding:40px;">
        <div style="max-width:860px;margin:0 auto;background:#fff;padding:24px;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1 style="margin-top:0;">Resumen de tu orden</h1>

          <div style="margin-bottom:10px;"><b>Campaña:</b> ${escapeHtml(order.rifas?.title || "-")}</div>
          <div style="margin-bottom:10px;"><b>Comprador:</b> ${escapeHtml(order.buyers?.full_name || "-")}</div>
          <div style="margin-bottom:10px;"><b>Teléfono:</b> ${escapeHtml(maskPhone(order.buyers?.phone || ""))}</div>
          <div style="margin-bottom:10px;"><b>Cantidad:</b> ${Number(order.qty || 0)}</div>

          ${
  Array.isArray(order.selected_numbers) && order.selected_numbers.length > 0
    ? `
      <div style="margin-bottom:10px;">
        <b>Números escogidos:</b>
        ${escapeHtml(order.selected_numbers.join(", "))}
      </div>
    `
    : ""
}
         <div style="margin-bottom:10px;"><b>Subtotal:</b> $${Number(order.subtotal || 0).toLocaleString("es-CO")}</div>
          <div style="margin-bottom:10px;"><b>Total:</b> $${Number(order.total_paid || 0).toLocaleString("es-CO")}</div>
          <div style="margin-bottom:10px;"><b>Estado de orden:</b> ${escapeHtml(order.payment_status)}</div>
          <div style="margin-bottom:18px;"><b>Estado de pago:</b> ${escapeHtml(payment.status || "-")}</div>

       ${
  tickets && tickets.length
    ? `
    <div style="margin-bottom:18px;">
      <b>Códigos asignados:</b>

      <div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap;">
        ${tickets.map(t => `
          <div style="
            background:#1e3a8a;
            color:white;
            padding:10px 14px;
            border-radius:10px;
            font-weight:bold;
          ">
            ${escapeHtml(t.combination || t.ticket_code || "-")}
          </div>
        `).join("")}
      </div>

      <a
        target="_blank"
        href="https://wa.me/?text=${encodeURIComponent(
  `Hola, estas son mis Códigos de la campaña ${order.rifas?.title || ""}: ${(tickets || []).map(t => t.combination || t.ticket_code).join(", ")}. Consulta la orden aquí: ${baseUrl}${buildPublicOrderPath(order.id)}`
)}"
        style="
          display:block;
          margin-top:18px;
          padding:14px;
          background:#16a34a;
          color:white;
          text-align:center;
          text-decoration:none;
          border-radius:12px;
          font-weight:bold;
        "
      >
        Compartir mis Códigos por WhatsApp
      </a>
    </div>
    `
    : ""
}

          
        ${payment.status !== "approved" ? `
<div style="margin-top:18px;padding:14px;background:#eff6ff;border-radius:12px;color:#1e3a8a;line-height:1.5;">
Ya puedes continuar al pago de forma segura.

${
  Array.isArray(order.selected_numbers) && order.selected_numbers.length > 0
    ? `
      <br/><br/>
      <b>Importante:</b> tus números seleccionados quedan reservados temporalmente.
      La asignación definitiva se confirma únicamente cuando el pago sea aprobado.
    `
    : ""
}
</div>

<form action="https://checkout.wompi.co/p/" method="GET">

  <input type="hidden" name="public-key" value="${WOMPI_PUBLIC_KEY}">
  <input type="hidden" name="currency" value="${currency}">
  <input type="hidden" name="amount-in-cents" value="${amountInCents}">
  <input type="hidden" name="reference" value="${reference}">
  <input type="hidden" name="signature:integrity" value="${signature}">
  <input type="hidden" name="redirect-url" value="${redirectUrl}">

  <button
  type="submit"
  style="
    width:100%;
    padding:20px;
    background:#2563eb;
    color:#fff;
    border:none;
    border-radius:14px;
    font-weight:900;
    font-size:20px;
    cursor:pointer;
    box-shadow:0 10px 24px rgba(37,99,235,.35);
  ">
  Pagar seguro con Nequi, PSE o tarjeta
</button>

</form>
` : `
<div style="
margin-top:20px;
padding:16px;
background:#ecfdf5;
border:1px solid #10b981;
border-radius:12px;
color:#065f46;
font-weight:bold;
text-align:center;
">
✅ Pago aprobado correctamente
</div>
`}

<div style="margin-top:18px;">
  <a
    href="/campanas/${encodeURIComponent(order.rifas?.slug || "")}"
    style="
      display:block;
      padding:14px;
      background:#111827;
      color:white;
      text-align:center;
      text-decoration:none;
      border-radius:12px;
      font-weight:bold;
    "
  >
    Volver a la campaña
  </a>
</div>

<div style="margin-top:12px;">
  <a
    href="/consultar"
    style="
      display:block;
      padding:14px;
      background:#2563eb;
      color:white;
      text-align:center;
      text-decoration:none;
      border-radius:12px;
      font-weight:bold;
    "
  >
    Consultar mis Códigos
  </a>
</div>

        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

const wompiWebhookPaymentsInFlight = new Set();

app.post("/webhooks/wompi", webhookLimiter, async (req, res) => {
  try {
    const payload = req.body || {};
    const event = payload.event;
    const data = payload.data || {};
    const transaction = data.transaction || {};
    const signature = payload.signature || {};

    if (!WOMPI_EVENTS_SECRET) {
      return res.status(500).send("Falta WOMPI_EVENTS_SECRET");
    }

    if (event !== "transaction.updated" || !transaction.id) {
      return res.status(200).send("Evento ignorado");
    }

    const properties = Array.isArray(signature.properties) ? signature.properties : [];
    const bodyChecksum = String(signature.checksum || "").trim().toLowerCase();
    const headerChecksum = String(req.get("X-Event-Checksum") || "").trim().toLowerCase();
    const expectedChecksum = headerChecksum || bodyChecksum;
    const timestamp = String(payload.timestamp || "").trim();

    if (
      properties.length === 0 ||
      properties.some(property => !String(property || "").trim()) ||
      !/^\d+$/.test(timestamp) ||
      !/^[a-f0-9]{64}$/.test(expectedChecksum) ||
      (headerChecksum && bodyChecksum && !safeCompare(headerChecksum, bodyChecksum))
    ) {
      return res.status(401).send("Firma inválida");
    }

    const expectedEnvironment = WOMPI_PUBLIC_KEY?.startsWith("pub_test_") ? "test" : "prod";
    const eventEnvironment = String(payload.environment || "").trim().toLowerCase();

    if (eventEnvironment !== expectedEnvironment) {
      console.log("Ambiente Wompi no coincide", {
        eventEnvironment,
        expectedEnvironment
      });
      return res.status(401).send("Ambiente Wompi no válido");
    }

    const getValue = (base, property) => {
      const path = String(property || "").split(".");
      let current = base;

      for (const key of path) {
        if (current && typeof current === "object" && key in current) {
          current = current[key];
        } else {
          return "";
        }
      }

      return String(current ?? "");
    };

    const valuesFromData = properties.map((p) => getValue(data, p)).join("");

    const checksumFromData = crypto
      .createHash("sha256")
      .update(`${valuesFromData}${timestamp}${WOMPI_EVENTS_SECRET}`)
      .digest("hex")
      .toLowerCase();

    const validSignature = safeCompare(checksumFromData, expectedChecksum);

    if (!validSignature) {
      console.log("Firma Wompi inválida");
      console.log("properties:", properties);
      console.log("timestamp:", timestamp);
      return res.status(401).send("Firma inválida");
    }

    const reference = String(transaction.reference || "");
    const transactionStatus = String(transaction.status || "");
    const transactionId = String(transaction.id || "");
    const transactionAmountInCents = Number(transaction.amount_in_cents || 0);
    const transactionCurrency = String(transaction.currency || "");

    if (!reference) {
      return res.status(200).send("Sin referencia");
    }

    const { data: payment, error: paymentLookupError } = await supabase
      .from("payments")
      .select(`
        *,
        orders(*)
      `)
      .eq("external_reference", reference)
      .maybeSingle();

    if (paymentLookupError) throw paymentLookupError;

    if (!payment) {
      return res.status(200).send("Pago no encontrado");
    }

    if (wompiWebhookPaymentsInFlight.has(payment.id)) {
      return res.status(200).send("Evento de pago ya está siendo procesado");
    }

    wompiWebhookPaymentsInFlight.add(payment.id);
    const releasePaymentLock = () => wompiWebhookPaymentsInFlight.delete(payment.id);
    res.once("finish", releasePaymentLock);
    res.once("close", releasePaymentLock);

    const expectedAmountInCents = Math.round(Number(payment.amount || 0) * 100);

    if (transactionAmountInCents !== expectedAmountInCents) {
      console.log("Webhook Wompi con valor diferente", {
        reference,
        transactionAmountInCents,
        expectedAmountInCents
      });

      return res.status(400).send("Valor de transacción no coincide");
    }

    if (transactionCurrency !== "COP") {
      console.log("Webhook Wompi con moneda diferente", {
        reference,
        transactionCurrency
      });

      return res.status(400).send("Moneda no válida");
    }

    // Only Wompi-signed and amount-matched callbacks reach this stage.
    // Legacy campaigns retain their original processing logic.
    const dailyEvent = await handleSignedDailyWompiEvent({
      supabase, payment, status:transactionStatus, transactionId,
      checksum:expectedChecksum, environment:eventEnvironment,
      timestamp:Number(timestamp)
    });
    if (dailyEvent?.handled) {
      if (dailyEvent.denied) return res.status(403).send("Venta diaria no habilitada");
      if (dailyEvent.voided) return res.status(200).send("Anulación diaria conciliada");
      if (dailyEvent.ignored) return res.status(200).send("Evento diario no aplicable");
      // APPROVED is recorded. Normal webhook finalization now invokes the
      // daily-only atomic RPC when the two commerce controls are enabled.
    }

    if (payment.installment_id) {
      if (transactionStatus === "VOIDED" && payment.status === "approved") {
        const reversal = await reverseVoidedInstallmentPayment({
          payment,
          transactionId
        });

        return res.status(200).send(
          reversal.skipped
            ? "Anulacion ignorada: corresponde a otra transaccion"
            : "Cuota anulada y saldos actualizados"
        );
      }

      if (payment.status === "approved") {
        await processApprovedInstallmentPayment(payment);
        return res.status(200).send("Cuota ya aprobada");
      }

      if (transactionStatus === "APPROVED") {
        const { data: claimedInstallmentPayment, error: installmentPaymentUpdateError } = await supabase
          .from("payments")
          .update({
            status: "approved",
            provider: "wompi",
            provider_transaction_id: transactionId,
            platform_fee: Math.round(Number(payment.amount || 0) * 0.05)
          })
          .eq("id", payment.id)
          .neq("status", "approved")
          .select("id")
          .maybeSingle();

        if (installmentPaymentUpdateError) throw installmentPaymentUpdateError;

        if (!claimedInstallmentPayment) {
          return res.status(200).send("Cuota ya está siendo procesada");
        }

        await processApprovedInstallmentPayment({
          ...payment,
          status: "approved",
          provider_transaction_id: transactionId
        });

        return res.status(200).send("Cuota aprobada");
      }

      if (["DECLINED", "ERROR", "VOIDED"].includes(transactionStatus)) {
        await supabase
          .from("payments")
          .update({
            status: "failed",
            provider: "wompi",
            provider_transaction_id: transactionId
          })
          .eq("id", payment.id);

        return res.status(200).send("Intento de cuota fallido");
      }

      await supabase
        .from("payments")
        .update({
          status: "pending",
          provider: "wompi",
          provider_transaction_id: transactionId
        })
        .eq("id", payment.id);

      return res.status(200).send("Cuota pendiente");
    }

    if (
      transactionStatus === "VOIDED" &&
      (payment.status === "approved" || payment.orders?.payment_status === "paid")
    ) {
      const reversal = await reverseVoidedFullPayment({ payment, transactionId });

      return res.status(200).send(
        reversal.skipped
          ? "Anulacion ignorada: corresponde a otra transaccion"
          : "Pago anulado y codigos liberados"
      );
    }

    if (payment.status === "approved" || payment.orders?.payment_status === "paid") {
      console.log("Pago ya aprobado. Se valida consistencia sin degradar:", reference);

      if (payment.orders?.payment_status !== "paid") {
        await finalizePaidOrder(payment.order_id);
        await sendOrderCouponsWhatsApp(payment.order_id);
        await processReferralReward(payment.order_id);
      }

      return res.status(200).send("Pago ya aprobado");
    }

    if (transactionStatus === "APPROVED") {
      const { data: claimedPayment, error: updatePaymentError } = await supabase
        .from("payments")
        .update({
          status: "approved",
          provider: "wompi",
          provider_transaction_id: transactionId,
          platform_fee: Math.round(Number(payment.amount || 0) * 0.05)
        })
        .eq("id", payment.id)
        .neq("status", "approved")
        .select("id")
        .maybeSingle();

      if (updatePaymentError) throw updatePaymentError;

      if (!claimedPayment) {
        return res.status(200).send("Pago ya está siendo procesado");
      }

      await finalizePaidOrder(payment.order_id);
      await sendOrderCouponsWhatsApp(payment.order_id);
      await processReferralReward(payment.order_id);

      return res.status(200).send("ok");
    }

    if (["DECLINED", "ERROR", "VOIDED"].includes(transactionStatus)) {
      const { data: existingTicketsForFailed, error: failedTicketsError } = await supabase
        .from("tickets")
        .select("id")
        .eq("order_id", payment.order_id)
        .eq("status", "active")
        .limit(1);

      if (failedTicketsError) throw failedTicketsError;

      if (existingTicketsForFailed && existingTicketsForFailed.length > 0) {
        console.log("Intento de marcar failed una orden con códigos activos. Se conserva como paid:", payment.order_id);

        await supabase
          .from("payments")
          .update({
            status: "approved",
            provider: "wompi",
            provider_transaction_id: transactionId
          })
          .eq("id", payment.id);

        await finalizePaidOrder(payment.order_id);

        return res.status(200).send("Orden conservada como aprobada por tener códigos activos");
      }

      await supabase
        .from("payments")
        .update({
          status: "failed",
          provider: "wompi",
          provider_transaction_id: transactionId
        })
        .eq("id", payment.id);

await supabase
  .from("orders")
  .update({
    payment_status: "failed",
    archived_at: new Date().toISOString(),
    archive_reason: `wompi_${transactionStatus.toLowerCase()}`
  })
  .eq("id", payment.order_id);

await releaseLotteryReservationsForOrder(payment.order_id);

return res.status(200).send("Pago fallido registrado");
    }

    await supabase
      .from("payments")
      .update({
        status: "pending",
        provider: "wompi",
        provider_transaction_id: transactionId
      })
      .eq("id", payment.id);

    return res.status(200).send("Pago pendiente registrado");
  } catch (error) {
    console.error("Webhook Wompi error:", error);
    return sendServerError(res, error);
  }
});

app.post("/internal/cuotas/procesar", async (req, res) => {
  try {
    if (!INSTALLMENT_CRON_SECRET) {
      return res.status(503).json({ ok: false, error: "Falta INSTALLMENT_CRON_SECRET" });
    }

    const authorization = String(req.headers.authorization || "");
    const providedSecret = authorization.startsWith("Bearer ")
      ? authorization.slice(7).trim()
      : String(req.headers["x-cron-secret"] || "").trim();

    if (!safeCompare(providedSecret, INSTALLMENT_CRON_SECRET)) {
      return res.status(401).json({ ok: false, error: "No autorizado" });
    }

    const results = await processInstallmentReminders();

    return res.json({ ok: true, processed: results.length, results });
  } catch (error) {
    console.error("Error procesando recordatorios de cuotas:", error);
    return res.status(500).json({ ok: false, error: "Error interno" });
  }
});


app.get("/resultado/:rifaId", async (req, res) => {
  try {
    const { rifaId } = req.params;

    const { data: rifa, error } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (error || !rifa) {
      return res.status(404).send("Resultado no encontrado");
    }

    let winnerHtml = "";
    let statusBoxHtml = "";

    if (!rifa.result_value) {
      statusBoxHtml = `
        <div class="status-box pending-box">
          <div class="status-icon">⏳</div>
          <h2>Resultado pendiente</h2>
          <p>
            El resultado oficial aún no ha sido cargado por el administrador.
            Cuando esté disponible, podrás consultarlo en esta misma página.
          </p>
        </div>
      `;
    } else if (rifa.winner_ticket_id) {
      const { data: ticket } = await supabase
        .from("tickets")
        .select(`
          *,
          buyers(*)
        `)
        .eq("id", rifa.winner_ticket_id)
        .single();

      if (ticket) {
        statusBoxHtml = `
          <div class="status-box winner-box">
            <div class="status-icon">🎉</div>
            <h2>¡Tenemos ganador!</h2>
            <p>La campaña ya cuenta con un código promocional ganador registrado.</p>
          </div>
        `;

        winnerHtml = `
          <div class="winner-card">
            <h3>Información del ganador</h3>

            <div class="winner-row">
              <span>Nombre</span>
              <strong>${escapeHtml(ticket.buyers?.full_name || "-")}</strong>
            </div>

            <div class="winner-row">
  <span>Teléfono</span>
  <strong>${maskPhone(ticket.buyers?.phone)}</strong>
</div>

            <div class="winner-row">
              <span>Código promocional ganador</span>
              <strong class="ticket-badge">${escapeHtml(ticket.combination || ticket.ticket_code || "-")}</strong>
            </div>
          </div>
        `;
      }
    } else {
      statusBoxHtml = `
        <div class="status-box no-winner-box">
          <div class="status-icon">🔎</div>
          <h2>No hubo ganador</h2>
          <p>
            El resultado fue cargado correctamente, pero ningún código vendido
            coincide con el resultado oficial.
          </p>
        </div>
      `;
    }

    const publicCampaignUrl = rifa.slug ? `/campanas/${encodeURIComponent(rifa.slug)}` : "/";
    const shareText = encodeURIComponent(
      `Resultado de la campaña ${rifa.title}: ${rifa.result_value || "pendiente"}`
    );

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>

        <title>Resultado - ${escapeHtml(rifa.title)}</title>

        <style>
          * {
            box-sizing: border-box;
          }

          body {
            margin: 0;
            font-family: Arial, sans-serif;
            background: #f3f6fb;
            color: #111827;
          }

          .hero {
            background: linear-gradient(135deg, #1d4ed8, #2563eb);
            color: white;
            padding: 50px 20px;
            text-align: center;
          }

          .hero h1 {
            margin: 0;
            font-size: 38px;
          }

          .hero p {
            margin: 10px 0 0;
            opacity: .9;
            font-size: 17px;
          }

          .container {
            max-width: 850px;
            margin: -35px auto 0;
            padding: 0 20px 40px;
          }

          .main-card {
            background: white;
            border-radius: 22px;
            padding: 30px;
            box-shadow: 0 14px 40px rgba(0,0,0,.10);
          }

          .campaign-title {
            margin: 0 0 8px;
            font-size: 28px;
            color: #111827;
          }

          .campaign-subtitle {
            margin: 0 0 24px;
            color: #6b7280;
          }

          .result-box {
            background: #eff6ff;
            border: 1px solid #bfdbfe;
            border-radius: 18px;
            padding: 24px;
            text-align: center;
            margin-bottom: 24px;
          }

          .result-label {
            color: #1e3a8a;
            font-weight: bold;
            font-size: 14px;
            text-transform: uppercase;
            letter-spacing: .08em;
          }

          .result-value {
            margin-top: 10px;
            font-size: 46px;
            color: #2563eb;
            font-weight: 900;
          }

          .status-box {
            border-radius: 18px;
            padding: 24px;
            margin-bottom: 24px;
            text-align: center;
          }

          .status-icon {
            font-size: 42px;
            margin-bottom: 8px;
          }

          .status-box h2 {
            margin: 0 0 8px;
            font-size: 26px;
          }

          .status-box p {
            margin: 0;
            line-height: 1.5;
          }

          .winner-box {
            background: #dcfce7;
            color: #166534;
            border: 1px solid #86efac;
          }

          .no-winner-box {
            background: #fee2e2;
            color: #991b1b;
            border: 1px solid #fecaca;
          }

          .pending-box {
            background: #fef3c7;
            color: #92400e;
            border: 1px solid #fde68a;
          }

          .winner-card {
            background: #f9fafb;
            border: 1px solid #e5e7eb;
            border-radius: 18px;
            padding: 22px;
            margin-bottom: 24px;
          }

          .winner-card h3 {
            margin-top: 0;
            color: #111827;
          }

          .winner-row {
            display: flex;
            justify-content: space-between;
            gap: 12px;
            padding: 13px 0;
            border-bottom: 1px solid #e5e7eb;
          }

          .winner-row:last-child {
            border-bottom: none;
          }

          .winner-row span {
            color: #6b7280;
          }

          .winner-row strong {
            color: #111827;
            text-align: right;
          }

          .ticket-badge {
            background: #1d4ed8;
            color: white !important;
            padding: 8px 12px;
            border-radius: 999px;
            display: inline-block;
          }

          .actions {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
            gap: 12px;
            margin-top: 20px;
          }

          .btn {
            display: block;
            padding: 15px;
            border-radius: 14px;
            text-align: center;
            text-decoration: none;
            font-weight: bold;
          }

          .btn-primary {
            background: #2563eb;
            color: white;
          }

          .btn-whatsapp {
            background: #16a34a;
            color: white;
          }

          .footer {
            text-align: center;
            color: #6b7280;
            padding: 24px;
            font-size: 14px;
          }

          @media (max-width: 600px) {
            .hero h1 {
              font-size: 30px;
            }

            .result-value {
              font-size: 38px;
            }

            .winner-row {
              flex-direction: column;
            }

            .winner-row strong {
              text-align: left;
            }
          }
        </style>
      </head>

      <body>

        <div class="hero">
          <h1>Resultado de la campaña</h1>
          <p>CampaClick — Consulta oficial del resultado</p>
        </div>

        <div class="container">
          <div class="main-card">

            <h2 class="campaign-title">${escapeHtml(rifa.title)}</h2>
            <p class="campaign-subtitle">
              Premio: ${escapeHtml(rifa.prize || "-")}
            </p>

            <div class="result-box">
              <div class="result-label">Resultado oficial</div>
              <div class="result-value">${escapeHtml(rifa.result_value || "Pendiente")}</div>
            </div>

            ${statusBoxHtml}

            ${winnerHtml}

            <div class="actions">
              <a class="btn btn-primary" href="${publicCampaignUrl}">
                Volver a la campaña
              </a>

              <a
                class="btn btn-whatsapp"
                target="_blank"
                href="https://wa.me/?text=${shareText}"
              >
                Compartir por WhatsApp
              </a>
            </div>

          </div>
        </div>

        <div class="footer">
          © CampaClick — Plataforma de campañas promocionales
        </div>

      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/admin/login", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Ingreso administrador - CampaClick</title>

      <style>
        * {
          box-sizing: border-box;
        }

        body {
          margin: 0;
          min-height: 100vh;
          font-family: Arial, sans-serif;
          color: white;
          background:
            radial-gradient(circle at 18% 15%, rgba(37,99,235,.62), transparent 34%),
            radial-gradient(circle at 82% 20%, rgba(124,58,237,.50), transparent 34%),
            radial-gradient(circle at 50% 90%, rgba(14,165,233,.18), transparent 35%),
            linear-gradient(135deg, #020617, #0f172a 48%, #111827);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 24px;
          overflow: hidden;
        }

        body::before {
          content: "";
          position: fixed;
          inset: 0;
          background:
            linear-gradient(120deg, rgba(255,255,255,.10), transparent 35%),
            radial-gradient(circle at 55% 35%, rgba(255,255,255,.08), transparent 34%);
          pointer-events: none;
        }

        .glass-card {
          position: relative;
          z-index: 1;
          width: 100%;
          max-width: 520px;
          background: rgba(255,255,255,.13);
          backdrop-filter: blur(24px);
          -webkit-backdrop-filter: blur(24px);
          border: 1px solid rgba(255,255,255,.28);
          border-radius: 32px;
          padding: 34px;
          box-shadow:
            0 30px 90px rgba(0,0,0,.36),
            inset 0 1px 0 rgba(255,255,255,.25);
        }

        .brand {
          width: 72px;
          height: 72px;
          margin: 0 auto 18px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 26px;
          background: rgba(255,255,255,.14);
          border: 1px solid rgba(255,255,255,.30);
          backdrop-filter: blur(18px);
          -webkit-backdrop-filter: blur(18px);
          box-shadow:
            0 18px 48px rgba(0,0,0,.28),
            inset 0 1px 0 rgba(255,255,255,.30);
          font-size: 34px;
        }

        h1 {
          margin: 0 0 8px;
          text-align: center;
          font-size: 36px;
          font-weight: 900;
          letter-spacing: .3px;
          text-shadow: 0 10px 28px rgba(0,0,0,.35);
        }

        .subtitle {
          text-align: center;
          margin: 0 0 26px;
          color: rgba(255,255,255,.74);
          line-height: 1.5;
          font-size: 15px;
        }

        label {
          display: block;
          margin-bottom: 8px;
          color: rgba(255,255,255,.86);
          font-weight: bold;
        }

        input {
          width: 100%;
          padding: 15px 16px;
          border-radius: 16px;
          border: 1px solid rgba(255,255,255,.26);
          background: rgba(255,255,255,.12);
          color: white;
          outline: none;
          font-size: 16px;
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          box-shadow: inset 0 1px 0 rgba(255,255,255,.16);
        }

        input:focus {
          border-color: rgba(96,165,250,.85);
          box-shadow:
            0 0 0 4px rgba(37,99,235,.22),
            inset 0 1px 0 rgba(255,255,255,.18);
        }

        button {
          width: 100%;
          margin-top: 20px;
          padding: 16px;
          border: none;
          border-radius: 18px;
          background: linear-gradient(135deg, #2563eb, #7c3aed);
          color: white;
          font-size: 17px;
          font-weight: 900;
          cursor: pointer;
          box-shadow: 0 18px 40px rgba(37,99,235,.30);
          transition: transform .2s ease, opacity .2s ease;
        }

        button:hover {
          transform: translateY(-2px);
          opacity: .94;
        }

        .back {
          display: block;
          margin-top: 18px;
          text-align: center;
          color: rgba(255,255,255,.78);
          font-weight: bold;
          text-decoration: none;
        }

        .back:hover {
          color: white;
        }

        @media (max-width: 600px) {
          body {
            align-items: flex-start;
            padding-top: 34px;
          }

          .glass-card {
            padding: 26px;
            border-radius: 28px;
          }

          h1 {
            font-size: 30px;
          }
        }
      </style>
    </head>

    <body>
      <div class="glass-card">
        <div class="brand">🛡️</div>

        <h1>Ingreso administrador</h1>

        <p class="subtitle">
          Accede al panel de control para revisar organizadores, campañas, resultados y liquidaciones.
        </p>

        <form method="POST" action="/admin/login">
          <label>Clave administrador</label>

          <input
            type="password"
            name="password"
            required
            placeholder="Ingresa la clave de administrador"
          />

          <button type="submit">
            Ingresar
          </button>
        </form>

        <a class="back" href="/">
          Volver al inicio
        </a>
      </div>
    </body>
    </html>
  `);
});

app.post("/admin/login", adminLoginLimiter, async (req, res) => {
  const password = String(req.body.password || "").trim();

  let adminPasswordOk = false;

  try {
    adminPasswordOk = await bcrypt.compare(password, ADMIN_PASSWORD_HASH);
  } catch (error) {
    console.error("La credencial administrativa no tiene un formato válido:", error);
    return res.status(500).send("La credencial administrativa requiere revisión.");
  }

  if (!adminPasswordOk) {
    return res.status(401).send("Clave incorrecta");
  }

  try {
    await new Promise((resolve, reject) => {
      req.session.regenerate(error => error ? reject(error) : resolve());
    });
  } catch (error) {
    console.error("No se pudo renovar la sesión administrativa:", error);
    return res.status(500).send("No fue posible iniciar sesión. Inténtalo nuevamente.");
  }

  req.session.isAdmin = true;
  return res.redirect("/admin/resultados");
});

app.post("/admin/logout", (req, res) => {
  return closeSession(req, res, "/admin/login");
});

app.get("/admin/organizadores", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { data: organizers, error } = await supabase
      .from("organizers")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) throw error;

    const organizersWithSignedSupports = await Promise.all(
      (organizers || []).map(async organizer => {
        const [idFrontSignedUrl, idBackSignedUrl, selfieIdSignedUrl] =
          await Promise.all([
            createOrganizerSupportSignedUrl(organizer.id_front_url),
            createOrganizerSupportSignedUrl(organizer.id_back_url),
            createOrganizerSupportSignedUrl(organizer.selfie_id_url)
          ]);

        return {
          ...organizer,
          id_front_signed_url: idFrontSignedUrl,
          id_back_signed_url: idBackSignedUrl,
          selfie_id_signed_url: selfieIdSignedUrl
        };
      })
    );

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Admin - Organizadores</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:1200px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);overflow-x:auto;">

          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:20px;">
            <div>
              <h1 style="margin:0;">Administrador de organizadores</h1>
              <p style="margin:8px 0 0;color:#6b7280;">
                Revisa el estado de verificación de los organizadores registrados.
              </p>
            </div>

            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              <a
                href="/admin/resultados"
                style="background:#2563eb;color:white;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:bold;">
                Campañas
              </a>

              <form action="/admin/logout" method="POST" style="margin:0;display:inline;">
                <button
                  type="submit"
                  style="background:#111827;color:white;border:none;padding:12px 16px;border-radius:12px;font-weight:bold;cursor:pointer;font:inherit;">
                  Cerrar sesión
                </button>
              </form>
            </div>
          </div>

          <table style="width:100%;min-width:1000px;border-collapse:collapse;">
            <thead>
              <tr style="background:#eff6ff;">
                <th style="padding:12px;text-align:left;">Nombre</th>
                <th style="padding:12px;text-align:left;">Correo</th>
                <th style="padding:12px;text-align:left;">Teléfono</th>
                <th style="padding:12px;text-align:left;">Documento</th>
                <th style="padding:12px;text-align:left;">Método pago</th>
                <th style="padding:12px;text-align:left;">Soportes</th>
                <th style="padding:12px;text-align:left;">Estado</th>
                <th style="padding:12px;text-align:left;">Acción</th>
              </tr>
            </thead>

            <tbody>
              ${(organizersWithSignedSupports || []).map(o => {
                let statusLabel = "Pendiente";
                let statusStyle = "background:#fef3c7;color:#92400e;";

                if (o.verification_status === "verified") {
                  statusLabel = "Aprobado";
                  statusStyle = "background:#dcfce7;color:#166534;";
                }

                if (o.verification_status === "rejected") {
                  statusLabel = "Rechazado";
                  statusStyle = "background:#fee2e2;color:#991b1b;";
                }

                return `
                  <tr>
                    <td style="padding:12px;border-bottom:1px solid #eee;font-weight:bold;">
                      ${escapeHtml(o.full_name || "-")}
                    </td>

                    <td style="padding:12px;border-bottom:1px solid #eee;">
                      ${escapeHtml(o.email || "-")}
                    </td>

                    <td style="padding:12px;border-bottom:1px solid #eee;">
                      ${escapeHtml(maskPhone(o.phone || ""))}
                    </td>

                    <td style="padding:12px;border-bottom:1px solid #eee;">
                      ${escapeHtml(o.document_number || "-")}
                    </td>

                    <td style="padding:12px;border-bottom:1px solid #eee;">
  ${escapeHtml(o.payout_method || "-")}
</td>

<td style="padding:12px;border-bottom:1px solid #eee;">
  <div style="display:flex;flex-direction:column;gap:6px;min-width:140px;">
    ${
      o.id_front_signed_url
        ? `<a href="${escapeHtml(o.id_front_signed_url)}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:bold;">Cédula frente</a>`
        : `<span style="color:#9ca3af;">Sin cédula frente</span>`
    }

    ${
      o.id_back_signed_url
        ? `<a href="${escapeHtml(o.id_back_signed_url)}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:bold;">Cédula reverso</a>`
        : `<span style="color:#9ca3af;">Sin cédula reverso</span>`
    }

    ${
      o.selfie_id_signed_url
        ? `<a href="${escapeHtml(o.selfie_id_signed_url)}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:bold;">Selfie</a>`
        : `<span style="color:#9ca3af;">Sin selfie</span>`
    }

    ${
      o.prize_proof_url
        ? `<a href="${escapeHtml(safeHttpUrl(o.prize_proof_url))}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:bold;">Soporte premio</a>`
        : `<span style="color:#9ca3af;">Sin soporte premio</span>`
    }
  </div>
</td>

<td style="padding:12px;border-bottom:1px solid #eee;">
  <span style="display:inline-block;padding:7px 11px;border-radius:999px;font-weight:bold;font-size:12px;${statusStyle}">
    ${statusLabel}
  </span>
</td>

                    <td style="padding:12px;border-bottom:1px solid #eee;">
  <div style="display:flex;flex-direction:column;gap:8px;min-width:150px;">

    ${
      o.verification_status !== "verified"
        ? `
          <form method="POST" action="/admin/organizadores/${o.id}/aprobar">
            <button
              type="submit"
              style="width:100%;padding:9px;background:#16a34a;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
              Aprobar
            </button>
          </form>
        `
        : ""
    }

    ${
      o.verification_status === "verified"
        ? `
          <form method="POST" action="/admin/organizadores/${o.id}/reenviar-aprobacion">
            <button
              type="submit"
              style="width:100%;padding:9px;background:#2563eb;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
              Reenviar aprobación
            </button>
          </form>
        `
        : ""
    }

    ${
      o.verification_status !== "rejected"
        ? `
          <form method="POST" action="/admin/organizadores/${o.id}/rechazar">
  <textarea
    name="rejection_reason"
    placeholder="Motivo del rechazo"
    required
    style="width:100%;min-height:70px;padding:9px;border:1px solid #fecaca;border-radius:10px;font-family:Arial;font-size:13px;margin-bottom:6px;"
  ></textarea>

  <button
    type="submit"
    style="width:100%;padding:9px;background:#dc2626;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
    Rechazar
  </button>
</form>
        `
        : ""
    }

  </div>
</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>

        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/organizadores/:organizerId/aprobar", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { organizerId } = req.params;

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    if (!organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

    const missingSupports = [];

    if (!organizer.document_number) missingSupports.push("Número de cédula");
    if (!organizer.id_front_url) missingSupports.push("Cédula frente");
    if (!organizer.id_back_url) missingSupports.push("Cédula reverso");
    if (!organizer.selfie_id_url) missingSupports.push("Selfie con cédula");
    
    if (missingSupports.length > 0) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="utf-8"/>
          <meta name="viewport" content="width=device-width, initial-scale=1"/>
          <title>No se puede aprobar</title>
        </head>
        <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
          <div style="max-width:700px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
            <h1>No se puede aprobar este organizador</h1>

            <p>
              Faltan los siguientes soportes obligatorios:
            </p>

            <div style="display:inline-block;text-align:left;line-height:1.8;color:#991b1b;font-weight:bold;">
              ${missingSupports.map(item => `<div>• ${item}</div>`).join("")}
            </div>

            <br/>

            <a
              href="/admin/organizadores"
              style="display:inline-block;margin-top:22px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
              Volver a organizadores
            </a>
          </div>
        </body>
        </html>
      `);
    }

    const { error } = await supabase
      .from("organizers")
      .update({
        verification_status: "verified"
      })
      .eq("id", organizerId);

    if (error) throw error;

   const whatsappResult = await sendWhatsAppTemplateOrganizadorAprobado(
  organizer.phone,
  organizer.full_name || "Organizador",
  `${APP_BASE_URL}/organizers/login`
);

console.log("Resultado WhatsApp aprobación organizador:", JSON.stringify(whatsappResult, null, 2));
    
    return res.redirect("/admin/organizadores");
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/organizadores/:organizerId/reenviar-aprobacion", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { organizerId } = req.params;

    const { data: organizer, error: organizerError } = await supabase
      .from("organizers")
      .select("id, full_name, phone, verification_status")
      .eq("id", organizerId)
      .single();

    if (organizerError) throw organizerError;

    if (!organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

    if (organizer.verification_status !== "verified") {
      return res.status(400).send("Solo se puede reenviar la aprobación a un organizador aprobado.");
    }

    const whatsappResult = await sendWhatsAppTemplateOrganizadorAprobado(
      organizer.phone,
      organizer.full_name || "Organizador",
      `${APP_BASE_URL}/organizers/login`
    );

    console.log(
      "Resultado reenvío WhatsApp aprobación organizador:",
      JSON.stringify(whatsappResult, null, 2)
    );

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.status(whatsappResult.ok ? 200 : 502).send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Reenvío de aprobación</title>
      </head>
      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
          <h1>${whatsappResult.ok ? "Mensaje enviado" : "No se pudo enviar"}</h1>

          <div style="padding:14px;background:${whatsappResult.ok ? "#ecfdf5" : "#fee2e2"};border-radius:12px;color:${whatsappResult.ok ? "#166534" : "#991b1b"};line-height:1.5;">
            ${whatsappResult.ok
              ? `La aprobación fue enviada por WhatsApp a ${escapeHtml(organizer.phone || "-")}.`
              : `Meta rechazó el mensaje. Revisa los registros de Railway para conocer el detalle.`}
          </div>

          <a
            href="/admin/organizadores"
            style="display:inline-block;margin-top:20px;padding:13px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
            Volver a organizadores
          </a>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/organizadores/:organizerId/rechazar", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { organizerId } = req.params;

    const rejectionReason = String(req.body.rejection_reason || "").trim();

if (!rejectionReason) {
  return res.status(400).send("Debes escribir el motivo del rechazo.");
}

    const { data: organizer, error: organizerLookupError } = await supabase
      .from("organizers")
      .select("*")
      .eq("id", organizerId)
      .single();

    if (organizerLookupError) throw organizerLookupError;

    if (!organizer) {
      return res.status(404).send("Organizador no encontrado");
    }

    const { error } = await supabase
      .from("organizers")
      .update({
  verification_status: "rejected",
  rejection_reason: rejectionReason
})
      .eq("id", organizerId);

    if (error) throw error;

   await sendWhatsAppMessage(
  organizer.phone,
  [
    `Hola ${organizer.full_name || ""}.`,
    ``,
    `Tu verificación como organizador en CampaClick fue rechazada.`,
    ``,
    `Motivo del rechazo:`,
    `${rejectionReason}`,
    ``,
    `Por favor ingresa nuevamente al panel, revisa la información y vuelve a enviar tus soportes de identidad.`,
    ``,
    `Ingreso organizador:`,
    `${APP_BASE_URL}/organizers/login`
  ].join("\n")
);

    return res.redirect("/admin/organizadores");
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/admin/resultados", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { data: campaigns, error } = await supabase
      .from("rifas")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) throw error;

    const campaignIds = (campaigns || []).map(c => c.id);

let adminOrders = [];
let adminPayments = [];

if (campaignIds.length > 0) {
  const { data: ordersData, error: ordersError } = await supabase
    .from("orders")
    .select("*")
    .in("rifa_id", campaignIds);

  if (ordersError) throw ordersError;

  adminOrders = ordersData || [];

  const orderIds = adminOrders.map(o => o.id);

if (orderIds.length > 0) {
  adminPayments = [];

  const orderIdChunks = chunkArray(orderIds, 100);

  for (const chunk of orderIdChunks) {
    const { data: paymentsPage, error: paymentsError } = await supabase
      .from("payments")
      .select("*")
      .in("order_id", chunk);

    if (paymentsError) throw paymentsError;

    adminPayments = adminPayments.concat(paymentsPage || []);
  }
}
}
  
const adminFinancialSummary = calculateAdminFinancialSummary(
  campaigns || [],
  adminOrders,
  adminPayments
);

    const { data: adminOrganizers, error: adminOrganizersError } = await supabase
  .from("organizers")
  .select("*");

if (adminOrganizersError) throw adminOrganizersError;

const adminCampaignRows = (campaigns || []).map(c => {
  const campaignOrders = adminOrders.filter(o => String(o.rifa_id) === String(c.id));
  const campaignOrderIds = campaignOrders.map(o => String(o.id));
  const campaignPayments = adminPayments.filter(p => campaignOrderIds.includes(String(p.order_id)));
  const campaignFinancial = calculateCampaignFinancialSummary(c, campaignOrders, campaignPayments);

 const organizer = (adminOrganizers || []).find(o => String(o.profile_id) === String(c.owner_id));

  const payoutAllowed = canPayOrganizer(c);

  let controlHtml = "";

  if (c.status !== "finished") {
    controlHtml = `
      <div style="padding:9px;background:#fef3c7;color:#92400e;border-radius:10px;font-weight:bold;text-align:center;">
        Campaña no finalizada
      </div>
    `;
  } else if (c.winner_ticket_id && c.prize_delivery_status !== "delivered") {
    controlHtml = `
      <form method="POST" action="/admin/campanas/${c.id}/premio-entregado">
        <textarea
          name="prize_delivery_notes"
          placeholder="Soporte o nota de entrega del premio"
          required
          style="width:100%;min-height:70px;padding:9px;border:1px solid #bbf7d0;border-radius:10px;font-family:Arial;font-size:13px;margin-bottom:6px;"
        ></textarea>

        <button
          type="submit"
          style="width:100%;padding:9px;background:#16a34a;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
          Marcar premio entregado
        </button>
      </form>

      <div style="margin-top:6px;padding:8px;background:#fff7ed;color:#9a3412;border-radius:10px;font-size:12px;text-align:center;">
        El giro al organizador queda bloqueado hasta entregar el premio.
      </div>
    `;
  } else if (c.payout_status === "paid") {
    controlHtml = `
      <div style="padding:9px;background:#dcfce7;color:#166534;border-radius:10px;font-weight:bold;text-align:center;">
        Giro realizado
      </div>

      <div style="margin-top:6px;font-size:12px;color:#374151;">
        Ref: ${escapeHtml(c.payout_reference || "-")}
      </div>
    `;
  } else if (payoutAllowed) {
    controlHtml = `
      <form method="POST" action="/admin/campanas/${c.id}/giro-organizador">
        <input
          type="text"
          name="payout_reference"
          placeholder="Referencia del giro"
          required
          style="width:100%;padding:9px;border:1px solid #ccc;border-radius:10px;margin-bottom:6px;"
        />

        <textarea
          name="payout_notes"
          placeholder="Notas del pago al organizador"
          style="width:100%;min-height:60px;padding:9px;border:1px solid #ccc;border-radius:10px;font-family:Arial;font-size:13px;margin-bottom:6px;"
        ></textarea>

        <button
          type="submit"
          style="width:100%;padding:9px;background:#2563eb;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
          Registrar giro al organizador
        </button>
      </form>
    `;
  }

 const campaignPanelId = `campaign-panel-${String(c.id).replace(/[^a-zA-Z0-9_-]/g, "")}`;

 return `
    <article class="campaign-card">
      <div class="campaign-head">
        <div>
          <div class="eyebrow">Campaña</div>
          <h2>${escapeHtml(c.title || "-")}</h2>
          <div class="status-row">
            <span class="status-pill">${campaignStatusLabel(c.status)}</span>
            <span class="muted">Sorteo: ${escapeHtml(c.draw_date || "-")}</span>
            <span class="muted">Resultado: ${escapeHtml(c.result_value || "Pendiente")}</span>
          </div>
          <div class="compact-finance">
            <span>Ventas: <b>${moneyCOP(campaignFinancial.committedSales)}</b></span>
            <span>Recaudado: <b>${moneyCOP(campaignFinancial.grossRevenue)}</b></span>
            <span>Pendiente: <b>${moneyCOP(campaignFinancial.outstandingBalance)}</b></span>
          </div>
        </div>
        <div class="campaign-head-actions">
          <button class="toggle-campaign" type="button" aria-expanded="false" aria-controls="${campaignPanelId}">
            <span>Ver detalles</span><span class="chevron" aria-hidden="true">⌄</span>
          </button>
          <a class="primary-link" href="/campanas/${encodeURIComponent(c.slug || "")}" target="_blank">
            Ver campaña
          </a>
        </div>
      </div>

      <div class="campaign-content" id="${campaignPanelId}" hidden>
        <div class="money-grid">
          <div class="metric blue">
            <span>Ventas comprometidas</span>
            <strong>${moneyCOP(campaignFinancial.committedSales)}</strong>
            <small>Compras directas y planes activos</small>
          </div>
          <div class="metric green">
            <span>Dinero recaudado</span>
            <strong>${moneyCOP(campaignFinancial.grossRevenue)}</strong>
            <small>${campaignFinancial.approvedPaymentsCount} pago(s) aprobado(s)</small>
          </div>
          <div class="metric amber">
            <span>Pendiente por cuotas</span>
            <strong>${moneyCOP(campaignFinancial.outstandingBalance)}</strong>
            <small>${campaignFinancial.reservedInstallmentQty} código(s) reservado(s)</small>
          </div>
          <div class="metric violet">
            <span>Comisión CampaClick</span>
            <strong>${moneyCOP(campaignFinancial.platformFee)}</strong>
            <small>Calculada sobre dinero recibido</small>
          </div>
        </div>

        <div class="campaign-body">
        <section class="details-panel">
          <h3>Información de la campaña</h3>
          <dl class="detail-grid">
            <div><dt>Organizador</dt><dd>${escapeHtml(organizer?.full_name || "-")}</dd></div>
            <div><dt>Contacto</dt><dd>${escapeHtml(organizer?.email || "-")} · ${escapeHtml(maskPhone(organizer?.phone || ""))}</dd></div>
            <div><dt>Premio</dt><dd>${escapeHtml(c.prize || "-")} <small>${prizeTypeLabel(c.prize_type)}</small></dd></div>
            <div><dt>Sorteo</dt><dd>${getDrawProviderLabel(c.draw_provider)} · ${getDrawModeLabel(c.draw_mode)}</dd></div>
            <div><dt>Estado del premio</dt><dd>${prizeDeliveryStatusLabel(c.prize_delivery_status)}</dd></div>
            <div><dt>Estado del giro</dt><dd>${payoutStatusLabel(c.payout_status)}</dd></div>
          </dl>

          <div class="settlement-box">
            <div><span>Recaudado</span><b>${moneyCOP(campaignFinancial.grossRevenue)}</b></div>
            <div><span>Comisión CampaClick</span><b>− ${moneyCOP(campaignFinancial.platformFee)}</b></div>
            <div><span>Wompi estimado</span><b>− ${moneyCOP(campaignFinancial.gatewayFee)}</b></div>
            <div class="subtotal"><span>Disponible antes del premio</span><b>${moneyCOP(campaignFinancial.netBeforePrize)}</b></div>
            <div><span>Premio en dinero</span><b>− ${moneyCOP(campaignFinancial.prizeDeduction)}</b></div>
            <div class="total"><span>Proyección después del premio</span><b>${moneyCOP(campaignFinancial.netToOrganizer)}</b></div>
          </div>
          <p class="projection-note">La proyección después del premio es informativa mientras la campaña siga activa; no representa todavía un giro exigible.</p>
        </section>

        <aside class="actions-panel">
          <h3>Acciones</h3>
          <div class="action-stack">

          ${
            c.status === "pending"
              ? `
                <form method="POST" action="/admin/campanas/${c.id}/aprobar">
                  <button
                    type="submit"
                    style="width:100%;padding:9px;background:#16a34a;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
                    Aprobar
                  </button>
                </form>

                <form method="POST" action="/admin/campanas/${c.id}/cancelar">
                  <textarea
                    name="rejection_reason"
                    placeholder="Motivo del rechazo"
                    required
                    style="width:100%;min-height:70px;padding:9px;border:1px solid #fecaca;border-radius:10px;font-family:Arial;font-size:13px;margin-bottom:6px;"
                  ></textarea>

                  <button
                    type="submit"
                    style="width:100%;padding:9px;background:#dc2626;color:white;border:none;border-radius:10px;font-weight:bold;cursor:pointer;">
                    Rechazar
                  </button>
                </form>
              `
              : ""
          }

          ${
            c.status === "active" && new Date(`${c.draw_date}T00:00:00`) <= new Date()
              ? `
                <a
                  href="/admin/campanas/${c.id}/resultado"
                  style="display:block;text-align:center;padding:9px;background:#2563eb;color:white;text-decoration:none;border-radius:10px;font-weight:bold;">
                  Cargar resultado
                </a>
              `
              : c.status === "active"
                ? `
                  <div style="padding:9px;background:#fef3c7;color:#92400e;border-radius:10px;font-weight:bold;text-align:center;">
                    Esperando fecha sorteo
                  </div>
                `
                : ""
          }

          ${controlHtml}

          </div>
        </aside>
        </div>
      </div>
    </article>
  `;
}).join("");

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Resultados Admin</title>
        <style>
          *{box-sizing:border-box}body{margin:0;font-family:Inter,Arial,sans-serif;background:#f3f6fb;color:#111827}
          .page{max-width:1440px;margin:0 auto;padding:32px 22px 56px}.topbar{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;margin-bottom:22px}.topbar h1{margin:0 0 6px;font-size:30px}.subtitle{margin:0;color:#64748b}.nav{display:flex;gap:9px;flex-wrap:wrap;justify-content:flex-end}.nav a,.nav button,.primary-link{color:#fff;text-decoration:none;padding:11px 15px;border-radius:11px;font-weight:800;font-size:14px}.nav-blue{background:#2563eb}.nav-green{background:#16a34a}.nav-violet{background:#7c3aed}.nav-dark,.primary-link{background:#111827}
          .summary-grid,.money-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.summary-grid{margin-bottom:24px}.summary-card,.metric{border:1px solid #e2e8f0;border-radius:16px;padding:16px;background:#fff}.summary-card span,.metric span{display:block;font-size:13px;font-weight:800;color:#475569}.summary-card strong,.metric strong{display:block;font-size:25px;margin-top:7px}.summary-card small,.metric small{display:block;color:#64748b;margin-top:5px;line-height:1.35}.blue{background:#eff6ff;border-color:#bfdbfe}.green{background:#f0fdf4;border-color:#bbf7d0}.amber{background:#fff7ed;border-color:#fed7aa}.violet{background:#f5f3ff;border-color:#ddd6fe}
          .campaign-list{display:grid;gap:13px}.campaign-card{background:#fff;border:1px solid #e2e8f0;border-radius:20px;padding:18px 22px;box-shadow:0 8px 24px rgba(15,23,42,.06);transition:border-color .2s,box-shadow .2s}.campaign-card.is-open{border-color:#bfdbfe;box-shadow:0 12px 32px rgba(37,99,235,.10)}.campaign-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin:0}.campaign-card.is-open .campaign-head{margin-bottom:17px}.campaign-head h2{margin:3px 0 8px;font-size:22px}.eyebrow{text-transform:uppercase;letter-spacing:.08em;font-size:11px;font-weight:900;color:#64748b}.status-row,.compact-finance{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.status-pill{background:#dcfce7;color:#166534;border-radius:999px;padding:5px 9px;font-size:12px;font-weight:900}.muted{font-size:13px;color:#64748b}.compact-finance{margin-top:10px;color:#475569;font-size:12px}.compact-finance span{padding-right:9px;border-right:1px solid #cbd5e1}.compact-finance span:last-child{border-right:0}.campaign-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}.toggle-campaign{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid #2563eb;background:#eff6ff;color:#1d4ed8;padding:10px 14px;border-radius:11px;font-weight:900;font-size:14px;cursor:pointer}.toggle-campaign:hover{background:#dbeafe}.chevron{font-size:18px;line-height:1;transition:transform .2s}.toggle-campaign[aria-expanded="true"] .chevron{transform:rotate(180deg)}.campaign-content[hidden]{display:none}.money-grid{margin-bottom:18px}.metric{padding:14px}.metric strong{font-size:21px}
          .campaign-body{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:18px}.details-panel,.actions-panel{border:1px solid #e2e8f0;border-radius:15px;padding:16px;background:#f8fafc}.details-panel h3,.actions-panel h3{margin:0 0 13px;font-size:15px}.detail-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:0 0 15px}.detail-grid div{min-width:0}.detail-grid dt{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#64748b;font-weight:900;margin-bottom:4px}.detail-grid dd{margin:0;font-size:14px;font-weight:700;overflow-wrap:anywhere}.detail-grid small{display:block;color:#64748b;font-weight:500;margin-top:3px}.settlement-box{background:#fff;border:1px solid #e2e8f0;border-radius:13px;padding:12px}.settlement-box>div{display:flex;justify-content:space-between;gap:16px;padding:6px 0;font-size:13px}.settlement-box .subtotal{border-top:1px solid #e2e8f0;margin-top:5px;padding-top:10px}.settlement-box .total{border-top:1px solid #cbd5e1;margin-top:5px;padding-top:10px;font-size:15px}.projection-note{font-size:12px;color:#64748b;line-height:1.45;margin:10px 2px 0}.action-stack{display:flex;flex-direction:column;gap:8px}.action-stack form{margin:0}.empty{background:#fff;border:1px dashed #cbd5e1;border-radius:16px;padding:30px;text-align:center;color:#64748b}
          @media(max-width:1050px){.summary-grid,.money-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.campaign-body{grid-template-columns:1fr}.actions-panel{order:-1}.detail-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
          @media(max-width:700px){.page{padding:20px 12px 40px}.topbar{flex-direction:column}.nav{justify-content:flex-start}.nav a,.nav button{flex:1;text-align:center}.summary-grid,.money-grid,.detail-grid{grid-template-columns:1fr}.campaign-card{padding:15px}.campaign-head{flex-direction:column}.campaign-head-actions{width:100%;display:grid;grid-template-columns:1fr 1fr}.toggle-campaign,.primary-link{width:100%;text-align:center}.compact-finance{align-items:flex-start;flex-direction:column;gap:4px}.compact-finance span{border-right:0;padding-right:0}.topbar h1{font-size:25px}}
        </style>
      </head>

      <body>
        <main class="page">
          <header class="topbar">
            <div>
              <h1>Administrador de campañas</h1>
              <p class="subtitle">Ventas, recaudos, cuotas y liquidaciones en una sola vista.</p>
            </div>
            <nav class="nav">
              <a class="nav-blue" href="/admin/organizadores">Organizadores</a>
              <a class="nav-green" href="/admin/resultados-pendientes">Resultados pendientes</a>
              <a class="nav-violet" href="/admin/resultados/masivo">Carga masiva</a>
              <form action="/admin/logout" method="POST" style="margin:0;display:inline;">
                <button class="nav-dark" type="submit" style="border:none;cursor:pointer;font:inherit;">Cerrar sesión</button>
              </form>
            </nav>
          </header>

          <section class="summary-grid">
            <div class="summary-card blue"><span>Ventas comprometidas</span><strong>${moneyCOP(adminFinancialSummary.committedSales)}</strong><small>Compras pagadas y planes activos</small></div>
            <div class="summary-card green"><span>Dinero recaudado</span><strong>${moneyCOP(adminFinancialSummary.collectedRevenue)}</strong><small>${adminFinancialSummary.approvedPaymentsCount} pago(s) aprobado(s)</small></div>
            <div class="summary-card amber"><span>Pendiente por cuotas</span><strong>${moneyCOP(adminFinancialSummary.outstandingBalance)}</strong><small>Cartera de planes vigentes</small></div>
            <div class="summary-card violet"><span>Comisión CampaClick</span><strong>${moneyCOP(adminFinancialSummary.platformFee)}</strong><small>Calculada únicamente sobre lo recibido</small></div>
            <div class="summary-card"><span>Wompi estimado</span><strong>${moneyCOP(adminFinancialSummary.gatewayFee)}</strong><small>Estimación por transacciones aprobadas</small></div>
            <div class="summary-card"><span>Disponible antes de premios</span><strong>${moneyCOP(adminFinancialSummary.netBeforePrize)}</strong><small>Recaudo menos CampaClick y Wompi</small></div>
          </section>

          <section class="campaign-list">
            ${adminCampaignRows || `<div class="empty">No hay campañas creadas.</div>`}
          </section>
        </main>
        <script>
          document.querySelectorAll('.toggle-campaign').forEach(function (button) {
            button.addEventListener('click', function () {
              var card = button.closest('.campaign-card');
              var panel = document.getElementById(button.getAttribute('aria-controls'));
              var willOpen = button.getAttribute('aria-expanded') !== 'true';

              document.querySelectorAll('.campaign-card.is-open').forEach(function (openCard) {
                if (openCard === card) return;
                openCard.classList.remove('is-open');
                var openButton = openCard.querySelector('.toggle-campaign');
                var openPanel = openCard.querySelector('.campaign-content');
                if (openButton) {
                  openButton.setAttribute('aria-expanded', 'false');
                  var openLabel = openButton.querySelector('span:first-child');
                  if (openLabel) openLabel.textContent = 'Ver detalles';
                }
                if (openPanel) openPanel.hidden = true;
              });

              card.classList.toggle('is-open', willOpen);
              button.setAttribute('aria-expanded', String(willOpen));
              panel.hidden = !willOpen;
              var label = button.querySelector('span:first-child');
              if (label) label.textContent = willOpen ? 'Ocultar detalles' : 'Ver detalles';
            });
          });
        </script>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/admin/resultados-pendientes", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayText = today.toISOString().slice(0, 10);

    const { data: campaigns, error } = await supabase
      .from("rifas")
      .select("*")
      .eq("status", "active")
      .is("result_value", null)
      .lte("draw_date", todayText)
      .order("draw_date", { ascending: true });

    if (error) throw error;

    const grouped = {};

    for (const c of campaigns || []) {
      const key = `${getDrawProviderLabel(c.draw_provider)} - ${c.draw_date}`;

      if (!grouped[key]) {
        grouped[key] = [];
      }

      grouped[key].push(c);
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Resultados pendientes</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:1300px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">

          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:20px;">
            <div>
              <h1 style="margin:0;">Resultados pendientes</h1>
              <p style="margin:8px 0 0;color:#6b7280;">
                Campañas activas cuya fecha de sorteo ya llegó y aún no tienen resultado cargado.
              </p>
            </div>

            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              <a href="/admin/resultados/masivo" style="background:#7c3aed;color:white;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:bold;">
                Cargar resultado masivo
              </a>

              <a href="/admin/resultados" style="background:#111827;color:white;text-decoration:none;padding:12px 16px;border-radius:12px;font-weight:bold;">
                Volver a campañas
              </a>
            </div>
          </div>

          ${
            campaigns && campaigns.length > 0
              ? Object.keys(grouped).map(groupName => `
                <div style="margin-top:24px;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden;">
                  <div style="background:#eff6ff;padding:14px 16px;color:#1e3a8a;font-weight:bold;">
                    ${groupName}
                  </div>

                  <table style="width:100%;border-collapse:collapse;">
                    <thead>
                      <tr style="background:#f9fafb;">
                        <th style="padding:12px;text-align:left;">Campaña</th>
                        <th style="padding:12px;text-align:left;">Premio</th>
                        <th style="padding:12px;text-align:left;">Modalidad</th>
                        <th style="padding:12px;text-align:left;">Vendidos</th>
                        <th style="padding:12px;text-align:left;">Acción</th>
                      </tr>
                    </thead>

                    <tbody>
                      ${grouped[groupName].map(c => `
                        <tr>
                          <td style="padding:12px;border-bottom:1px solid #eee;font-weight:bold;">
                            ${escapeHtml(c.title || "-")}
                          </td>

                          <td style="padding:12px;border-bottom:1px solid #eee;">
                            ${escapeHtml(c.prize || "-")}
                          </td>

                          <td style="padding:12px;border-bottom:1px solid #eee;">
                            ${getDrawModeLabel(c.draw_mode)}
                          </td>

                          <td style="padding:12px;border-bottom:1px solid #eee;">
                            ${Number(c.sold_tickets || 0)} / ${Number(c.max_tickets || 0)}
                          </td>

                          <td style="padding:12px;border-bottom:1px solid #eee;">
                            <a
                              href="/admin/campanas/${c.id}/resultado"
                              style="display:inline-block;padding:9px 12px;background:#2563eb;color:white;text-decoration:none;border-radius:10px;font-weight:bold;">
                              Cargar individual
                            </a>
                          </td>
                        </tr>
                      `).join("")}
                    </tbody>
                  </table>
                </div>
              `).join("")
              : `
                <div style="padding:20px;background:#ecfdf5;border:1px solid #86efac;border-radius:14px;color:#166534;font-weight:bold;text-align:center;">
                  No hay resultados pendientes por cargar.
                </div>
              `
          }

        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/admin/resultados/masivo", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Cargar resultado masivo</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:720px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1>Cargar resultado masivo</h1>

          <div style="margin-bottom:18px;padding:14px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;color:#1e3a8a;line-height:1.5;">
            Esta opción carga el resultado a todas las campañas activas del mismo sorteo y fecha que aún no tengan resultado.
          </div>

          <form method="POST" action="/admin/resultados/masivo">

            <div style="margin-bottom:14px;">
              <label>Sorteo</label><br/>
              <select
                name="draw_provider"
                required
                style="width:100%;padding:14px;border:1px solid #ccc;border-radius:10px;">
                ${generateProviderOptions()}
              </select>
            </div>

            <div style="margin-bottom:14px;">
              <label>Fecha del sorteo</label><br/>
              <input
                type="date"
                name="draw_date"
                required
                style="width:100%;padding:14px;border:1px solid #ccc;border-radius:10px;">
            </div>

            <div style="margin-bottom:14px;">
              <label>Resultado oficial completo</label><br/>
              <input
                type="text"
                name="result_value"
                required
                placeholder="Baloto: 0814303541 / Lotería: 5839"
                style="width:100%;padding:14px;border:1px solid #ccc;border-radius:10px;">
            </div>

            <div style="margin-bottom:18px;padding:14px;background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;color:#9a3412;line-height:1.5;">
              <b>Importante:</b><br/>
              Para Baloto escribe las 5 balotas completas en 10 dígitos. Ejemplo: 0814303541.<br/>
              Para loterías escribe el número completo de 4 cifras. Ejemplo: 5839.
            </div>

            <button
              type="submit"
              style="width:100%;padding:15px;background:#7c3aed;color:white;border:none;border-radius:12px;font-weight:bold;cursor:pointer;">
              Cargar resultado masivo
            </button>
          </form>

          <div style="margin-top:18px;">
            <a href="/admin/resultados-pendientes" style="color:#2563eb;font-weight:bold;">
              Ver resultados pendientes
            </a>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/resultados/masivo", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const drawProvider = String(req.body.draw_provider || "").trim();
    const drawDate = String(req.body.draw_date || "").trim();
    const rawResultValue = String(req.body.result_value || "").trim();

    if (!drawProvider || !drawDate || !rawResultValue) {
      return res.status(400).send("Faltan datos para cargar el resultado masivo.");
    }

    const { data: campaigns, error: campaignsError } = await supabase
      .from("rifas")
      .select("*")
      .eq("draw_provider", drawProvider)
      .eq("draw_date", drawDate)
      .eq("status", "active")
      .is("result_value", null);

    if (campaignsError) throw campaignsError;

    if (!campaigns || campaigns.length === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html lang="es">
        <head>
          <meta charset="utf-8"/>
          <meta name="viewport" content="width=device-width, initial-scale=1"/>
          <title>Sin campañas</title>
        </head>
        <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
          <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
            <h1>No hay campañas para actualizar</h1>
            <p>No encontramos campañas activas, sin resultado, para ese sorteo y esa fecha.</p>

            <a
              href="/admin/resultados/masivo"
              style="display:inline-block;margin-top:18px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
              Volver
            </a>
          </div>
        </body>
        </html>
      `);
    }

    const processed = [];

    for (const campaign of campaigns) {
      const resultValue = normalizeBulkResultForCampaign(
        campaign.draw_mode,
        rawResultValue
      );

      const { data: winnerTicket, error: ticketError } = await supabase
        .from("tickets")
        .select("*")
        .eq("rifa_id", campaign.id)
        .eq("combination", resultValue)
        .eq("status", "active")
        .maybeSingle();

      if (ticketError) throw ticketError;

      const winnerTicketId = winnerTicket?.id || null;

      const { error: updateError } = await supabase
        .from("rifas")
        .update({
          result_value: resultValue,
          winner_ticket_id: winnerTicketId,
          status: "finished"
        })
        .eq("id", campaign.id)
        .eq("status", "active")
        .is("result_value", null);

      if (updateError) throw updateError;

      if (winnerTicketId) {
        await sendWinnerWhatsApp(campaign.id, winnerTicketId);
      }

      processed.push({
        title: campaign.title,
        mode: getDrawModeLabel(campaign.draw_mode),
        resultValue,
        winner: Boolean(winnerTicketId)
      });
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Resultado masivo cargado</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:900px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1>Resultado masivo cargado</h1>

          <div style="margin-bottom:18px;padding:14px;background:#ecfdf5;border:1px solid #86efac;border-radius:12px;color:#166534;font-weight:bold;">
            Se procesaron ${processed.length} campañas de ${escapeHtml(getDrawProviderLabel(drawProvider))} con fecha ${escapeHtml(drawDate)}.
          </div>

          <table style="width:100%;border-collapse:collapse;">
            <thead>
              <tr style="background:#eff6ff;">
                <th style="padding:12px;text-align:left;">Campaña</th>
                <th style="padding:12px;text-align:left;">Modalidad</th>
                <th style="padding:12px;text-align:left;">Resultado aplicado</th>
                <th style="padding:12px;text-align:left;">Ganador</th>
              </tr>
            </thead>

            <tbody>
              ${processed.map(item => `
                <tr>
                  <td style="padding:12px;border-bottom:1px solid #eee;font-weight:bold;">
                    ${escapeHtml(item.title)}
                  </td>

                  <td style="padding:12px;border-bottom:1px solid #eee;">
                    ${escapeHtml(item.mode)}
                  </td>

                  <td style="padding:12px;border-bottom:1px solid #eee;">
                    ${escapeHtml(item.resultValue)}
                  </td>

                  <td style="padding:12px;border-bottom:1px solid #eee;">
                    ${
                      item.winner
                        ? `<span style="background:#dcfce7;color:#166534;padding:7px 10px;border-radius:999px;font-weight:bold;">Sí</span>`
                        : `<span style="background:#fee2e2;color:#991b1b;padding:7px 10px;border-radius:999px;font-weight:bold;">No</span>`
                    }
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>

          <div style="margin-top:22px;display:flex;gap:10px;flex-wrap:wrap;">
            <a
              href="/admin/resultados-pendientes"
              style="display:inline-block;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
              Ver pendientes
            </a>

            <a
              href="/admin/resultados"
              style="display:inline-block;padding:14px 18px;background:#111827;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
              Volver al admin
            </a>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});



app.post("/admin/campanas/:rifaId/aprobar", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { rifaId } = req.params;

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select(`
        *,
        profiles(*)
      `)
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (
      !campaign.regulatory_authority ||
      !campaign.regulatory_authorization_number ||
      !campaign.regulatory_authorization_date
    ) {
      return res.status(400).send(
        "No puedes aprobar esta campaña hasta registrar y verificar su autorización regulatoria."
      );
    }

    const { error } = await supabase
  .from("rifas")
  .update({
    status: "active",
    is_public: false
  })
  .eq("id", rifaId)
  .eq("status", "pending");

    if (error) throw error;

    const { data: organizer } = await supabase
      .from("organizers")
      .select("*")
      .eq("profile_id", campaign.owner_id)
      .maybeSingle();

    if (organizer?.phone) {
      await sendWhatsAppMessage(
  organizer.phone,
  [
    `Hola ${organizer.full_name || ""}.`,
    ``,
    `Tu campaña fue aprobada en CampaClick.`,
    ``,
    `Campaña: ${campaign.title || "-"}`,
    `Premio: ${campaign.prize || "-"}`,
    ``,
    `Tu campaña ya fue aprobada. Ahora ingresa a tu panel y presiona el botón "Publicar campaña" cuando quieras que aparezca en la página principal de campañas activas.`,
    ``,
    `Link de la campaña:`,
    `${APP_BASE_URL}/campanas/${campaign.slug}`
  ].join("\n")
);
    }

    return res.redirect("/admin/resultados");
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/campanas/:rifaId/cancelar", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { rifaId } = req.params;

    const rejectionReason = String(req.body.rejection_reason || "").trim();

if (!rejectionReason) {
  return res.status(400).send("Debes escribir el motivo del rechazo.");
}

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    const { error } = await supabase
      .from("rifas")
      .update({
  status: "cancelled",
  rejection_reason: rejectionReason
})
      .eq("id", rifaId)
      .eq("status", "pending");

    if (error) throw error;

    const { data: organizer } = await supabase
      .from("organizers")
      .select("*")
      .eq("profile_id", campaign.owner_id)
      .maybeSingle();

    if (organizer?.phone) {
      await sendWhatsAppMessage(
  organizer.phone,
  [
    `Hola ${organizer.full_name || ""}.`,
    ``,
    `Tu campaña fue rechazada en CampaClick.`,
    ``,
    `Campaña: ${campaign.title || "-"}`,
    `Premio: ${campaign.prize || "-"}`,
    ``,
    `Motivo del rechazo:`,
    `${rejectionReason}`,
    ``,
    `Por favor revisa la información de la campaña antes de volver a crearla o solicitar una nueva revisión.`,
    ``,
    `Ingreso organizador:`,
    `${APP_BASE_URL}/organizers/login`
  ].join("\n")
);
    }

    return res.redirect("/admin/resultados");
  } catch (error) {
    return sendServerError(res, error);
  }
});

async function sendWinnerWhatsApp(rifaId, winnerTicketId) {
  try {
    if (!winnerTicketId) {
      console.log("No hay ganador para enviar WhatsApp");
      return {
        ok: false,
        skipped: true,
        reason: "Sin ganador"
      };
    }

    const { data: ticket, error: ticketError } = await supabase
      .from("tickets")
      .select(`
        *,
        buyers(*),
        rifas(*)
      `)
      .eq("id", winnerTicketId)
      .single();

    if (ticketError) throw ticketError;

    if (!ticket) {
      return {
        ok: false,
        reason: "Ticket ganador no encontrado"
      };
    }

    const baseUrl = APP_BASE_URL;

return await sendWhatsAppTemplateGanadorCampana(
  ticket.buyers?.phone,
  ticket.buyers?.full_name || "Cliente",
  ticket.rifas?.title || "Campaña CampaClick",
  ticket.combination || ticket.ticket_code || "-",
  `${baseUrl}/resultado/${rifaId}`
);

  } catch (error) {
    console.error("Error enviando WhatsApp al ganador:", error);
    return {
      ok: false,
      reason: error.message
    };
  }
}

app.get("/admin/campanas/:rifaId/resultado", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { rifaId } = req.params;

    const { data: rifa, error } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (error || !rifa) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (rifa.status === "finished" || rifa.result_value) {
  return res.status(403).send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Resultado cerrado</title>
    </head>
    <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
      <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);text-align:center;">
        <h1>Resultado cerrado</h1>
        <p>
          Esta campaña ya tiene un resultado cargado y no puede ser modificado.
        </p>

        <div style="margin-top:14px;padding:16px;background:#eff6ff;border-radius:12px;color:#1e3a8a;font-weight:bold;">
          Resultado registrado: ${escapeHtml(rifa.result_value)}
        </div>

        <a
          href="/resultado/${rifa.id}"
          style="display:inline-block;margin-top:20px;padding:14px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Ver resultado
        </a>

        <a
          href="/admin/resultados"
          style="display:inline-block;margin-top:20px;margin-left:8px;padding:14px 18px;background:#111827;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
          Volver al admin
        </a>
      </div>
    </body>
    </html>
  `);
}

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Cargar resultado</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:650px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1>Cargar resultado</h1>

          <p><b>Campaña:</b> ${escapeHtml(rifa.title)}</p>
          <p><b>Sorteo:</b> ${getDrawProviderLabel(rifa.draw_provider)}</p>
          <p><b>Modalidad:</b> ${getDrawModeLabel(rifa.draw_mode)}</p>

          <form method="POST" action="/admin/campanas/${rifa.id}/resultado">
            <label>Resultado ganador</label><br/>

            <input
  type="text"
  name="result_value"
  required
  placeholder="${getResultPlaceholder(rifa.draw_mode)}"
  value="${escapeHtml(rifa.result_value || "")}"
  style="width:100%;padding:14px;border:1px solid #ccc;border-radius:10px;margin:8px 0 8px;"
/>

<div style="margin-bottom:18px;color:#6b7280;font-size:13px;line-height:1.4;">
  ${getResultPlaceholder(rifa.draw_mode)}
</div>

            <button
              type="submit"
              style="width:100%;padding:15px;background:#2563eb;color:white;border:none;border-radius:12px;font-weight:bold;">
              Guardar resultado
            </button>
          </form>

          <div style="margin-top:18px;">
            <a href="/admin/resultados">Volver</a>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/campanas/:rifaId/resultado", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { rifaId } = req.params;
    const rawResultValue = String(req.body.result_value || "").trim();

    if (!rawResultValue) {
  return res.status(400).send("Falta el resultado");
}

    const { data: currentRifa, error: currentRifaError } = await supabase
  .from("rifas")
  .select("*")
  .eq("id", rifaId)
  .single();

if (currentRifaError) throw currentRifaError;

if (!currentRifa) {
  return res.status(404).send("Campaña no encontrada");
}

if (currentRifa.status === "finished" || currentRifa.result_value) {
  return res.status(403).send("El resultado de esta campaña ya fue cargado y no puede modificarse.");
}

    const resultValue = normalizeResultValue(
  currentRifa.draw_mode,
  rawResultValue
);

const { data: winnerTicket, error: ticketError } = await supabase
  .from("tickets")
  .select("*")
  .eq("rifa_id", rifaId)
  .eq("combination", resultValue)
  .eq("status", "active")
  .maybeSingle();

    if (ticketError) throw ticketError;

const winnerTicketId = winnerTicket?.id || null;

const { error: updateError } = await supabase
  .from("rifas")
  .update({
    result_value: resultValue,
    winner_ticket_id: winnerTicketId,
    status: "finished"
  })
  .eq("id", rifaId);

if (updateError) throw updateError;

if (winnerTicketId) {
  await sendWinnerWhatsApp(rifaId, winnerTicketId);
}

return res.redirect(`/resultado/${rifaId}`);
    
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/terminos-organizadores", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="utf-8"/>
      <meta name="viewport" content="width=device-width, initial-scale=1"/>
      <title>Términos para Organizadores - CampaClick</title>
    </head>

    <body style="font-family:Arial;background:#f3f6fb;padding:40px;color:#111827;">
      <div style="max-width:900px;margin:auto;background:white;padding:32px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);line-height:1.6;">
        <h1>Términos y condiciones para organizadores</h1>

        <p><b>Versión:</b> ${escapeHtml(TERMS_VERSION)} · <b>Vigencia:</b> ${escapeHtml(LEGAL_DOCUMENTS_EFFECTIVE_DATE)}</p>

        <div style="padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;">
          ${renderLegalResponsibleDetails()}
        </div>

        <p>
          Estos términos regulan el uso de CampaClick por parte de los organizadores que crean campañas promocionales dentro de la plataforma.
        </p>

        <h2>1. Naturaleza de la plataforma</h2>
        <p>
          CampaClick es una plataforma tecnológica que permite crear, administrar y consultar campañas promocionales digitales, con asignación automática de códigos promocionales después del pago aprobado.
        </p>

        <p>
          La revisión o aprobación técnica de CampaClick no reemplaza los permisos, autorizaciones, derechos de explotación, impuestos ni demás requisitos regulatorios que correspondan a la campaña. El organizador debe obtenerlos antes de ofrecer participaciones y conservar sus soportes.
        </p>

        <h2>2. Comisión de la plataforma CampaClick</h2>
        <p>
          El organizador acepta que CampaClick cobra una comisión por el uso de la plataforma equivalente al <b>5% del valor total de las ventas efectivamente aprobadas</b> dentro de cada campaña.
        </p>

        <p>
          Esta comisión corresponde al uso de la infraestructura tecnológica, administración de campañas, consulta de códigos, panel de organizador, gestión de resultados, notificaciones y demás funcionalidades ofrecidas por la plataforma.
        </p>

        <h2>3. Comisión de la pasarela de pago Wompi</h2>
        <p>
          El organizador declara conocer y aceptar que los pagos realizados por los participantes son procesados a través de Wompi u otra pasarela de pagos habilitada.
        </p>

        <p>
          Wompi cobra sus propias tarifas por cada transacción exitosa. La tarifa aplicable será la correspondiente al plan contratado por el comercio y podrá cambiar conforme a las condiciones vigentes del proveedor.
        </p>

        <p>
          Esta comisión no es cobrada por CampaClick, sino directamente por la pasarela de pagos encargada del procesamiento de la transacción.
        </p>

        <h2>4. Valor neto a recibir por el organizador</h2>
        <p>
          El organizador entiende y acepta que el valor neto a recibir podrá ser inferior al valor total vendido, debido a:
        </p>

        <ul>
          <li>Comisión de CampaClick del 5%.</li>
          <li>Comisiones, valores fijos e IVA cobrados por Wompi.</li>
          <li>Retenciones, descuentos, reversos o contracargos aplicados por bancos, franquicias, entidades financieras o pasarelas de pago.</li>
        </ul>

        <h2>5. Ejemplo ilustrativo</h2>
        <p>
          Si una campaña vende $100.000, CampaClick podrá descontar el 5%, equivalente a $5.000. Adicionalmente, Wompi podrá descontar sus costos por procesamiento, como el porcentaje, valor fijo e impuestos aplicables.
        </p>

        <p>
          Este ejemplo es únicamente ilustrativo. El valor final puede variar según la tarifa vigente de la pasarela, impuestos, retenciones o condiciones comerciales aplicables.
        </p>

        <h2>6. Aceptación expresa</h2>
        <p>
          Al registrarse como organizador, completar su verificación o crear una campaña, el organizador manifiesta que ha leído, entendido y aceptado estos términos, incluyendo la comisión de CampaClick y los costos de procesamiento de Wompi.
        </p>

        <h2>7. Cambios en tarifas</h2>
        <p>
          CampaClick podrá actualizar sus tarifas, comisiones o condiciones de uso. Las nuevas condiciones serán informadas o publicadas dentro de la plataforma.
        </p>

        <h2>8. Campañas con pagos a cuotas</h2>
        <p>
          El organizador decide individualmente si habilita pagos a cuotas en cada campaña. Cuando los habilite, CampaClick cobrará su comisión del 5% sobre cada cuota aprobada y la pasarela podrá cobrar sus costos de procesamiento por cada transacción.
        </p>

        <p>
          La última cuota deberá pagarse un mes antes del sorteo. Los códigos reservados por planes incumplidos podrán ser liberados después del periodo de gracia informado al comprador.
        </p>

        <div style="margin-top:28px;padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;color:#1e3a8a;">
          <b>Resumen:</b><br/>
          Comisión CampaClick: <b>5%</b><br/>
          Comisión Wompi: <b>según el plan y contrato vigente del comercio</b>
        </div>

        <div style="margin-top:24px;">
          <a href="/" style="display:inline-block;padding:13px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
            Volver al inicio
          </a>
        </div>
      </div>
    </body>
    </html>
  `);
});

app.post("/admin/campanas/:rifaId/premio-entregado", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { rifaId } = req.params;
    const notes = String(req.body.prize_delivery_notes || "").trim();

    if (!notes) {
      return res.status(400).send("Debes registrar una nota o soporte de entrega del premio.");
    }

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (campaign.status !== "finished") {
      return res.status(400).send("Solo puedes marcar entrega de premio cuando la campaña ya está finalizada.");
    }

    if (!campaign.winner_ticket_id) {
      return res.status(400).send("Esta campaña no tiene ganador registrado. No requiere entrega de premio.");
    }

    const { error } = await supabase
      .from("rifas")
      .update({
        prize_delivery_status: "delivered",
        prize_delivered_at: new Date().toISOString(),
        prize_delivery_notes: notes
      })
      .eq("id", rifaId);

    if (error) throw error;

    return res.redirect("/admin/resultados");
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/campanas/:rifaId/giro-organizador", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const { rifaId } = req.params;
    const payoutReference = String(req.body.payout_reference || "").trim();
    const payoutNotes = String(req.body.payout_notes || "").trim();

    if (!payoutReference) {
      return res.status(400).send("Debes registrar la referencia del giro.");
    }

    const { data: campaign, error: campaignError } = await supabase
      .from("rifas")
      .select("*")
      .eq("id", rifaId)
      .single();

    if (campaignError) throw campaignError;

    if (!campaign) {
      return res.status(404).send("Campaña no encontrada");
    }

    if (campaign.status !== "finished") {
      return res.status(400).send("No puedes girar al organizador si la campaña no está finalizada.");
    }

    if (campaign.payout_status === "paid") {
      return res.status(400).send("Esta campaña ya tiene giro registrado.");
    }

    if (campaign.winner_ticket_id && campaign.prize_delivery_status !== "delivered") {
      return res.status(400).send("No puedes girar al organizador hasta confirmar la entrega del premio al ganador.");
    }

    const { data: orders, error: ordersError } = await supabase
      .from("orders")
      .select("*")
      .eq("rifa_id", rifaId);

    if (ordersError) throw ordersError;

    const orderIds = (orders || []).map(o => o.id);

    let payments = [];

    if (orderIds.length > 0) {
      const { data: paymentsData, error: paymentsError } = await supabase
        .from("payments")
        .select("*")
        .in("order_id", orderIds);

      if (paymentsError) throw paymentsError;

      payments = paymentsData || [];
    }

    const financial = calculateCampaignFinancialSummary(campaign, orders || [], payments || []);

    if (financial.netToOrganizer < 0) {
      return res.status(400).send("La liquidación arroja valor negativo. Revisa la campaña antes de registrar giro.");
    }

    const { error } = await supabase
      .from("rifas")
      .update({
        payout_status: "paid",
        payout_paid_at: new Date().toISOString(),
        payout_reference: payoutReference,
        payout_notes: payoutNotes || null,
        gross_revenue_last: financial.grossRevenue,
        platform_fee_last: financial.platformFee,
        gateway_fee_last: financial.gatewayFee,
        prize_deduction_last: financial.prizeDeduction,
        net_to_organizer_last: financial.netToOrganizer
      })
      .eq("id", rifaId);

    if (error) throw error;

    const { data: organizer } = await supabase
      .from("organizers")
      .select("*")
      .eq("profile_id", campaign.owner_id)
      .maybeSingle();

    if (organizer?.phone) {
      await sendWhatsAppMessage(
        organizer.phone,
        [
          `Hola ${organizer.full_name || ""}.`,
          ``,
          `Se registró el giro de liquidación de tu campaña en CampaClick.`,
          ``,
          `Campaña: ${campaign.title || "-"}`,
          `Recaudo aprobado: ${moneyCOP(financial.grossRevenue)}`,
          `Comisión CampaClick: ${moneyCOP(financial.platformFee)}`,
          `Wompi estimado: ${moneyCOP(financial.gatewayFee)}`,
          `Descuento premio: ${moneyCOP(financial.prizeDeduction)}`,
          ``,
          `Neto girado: ${moneyCOP(financial.netToOrganizer)}`,
          `Referencia: ${payoutReference}`,
          ``,
          `Gracias por usar CampaClick.`
        ].join("\n")
      );
    }

    return res.redirect("/admin/resultados");
  } catch (error) {
    return sendServerError(res, error);
  }
});

function hasValidWhatsAppWebhookSignature(req) {
  if (!WHATSAPP_APP_SECRET || !Buffer.isBuffer(req.rawBody)) {
    return false;
  }

  const receivedSignature = String(req.get("x-hub-signature-256") || "").trim();
  const expectedSignature = `sha256=${crypto
    .createHmac("sha256", WHATSAPP_APP_SECRET)
    .update(req.rawBody)
    .digest("hex")}`;

  return safeCompare(receivedSignature, expectedSignature);
}

app.get("/webhooks/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  const challengeNumber =
    typeof challenge === "string" && /^\d{1,20}$/.test(challenge)
      ? Number(challenge)
      : Number.NaN;

  if (
    mode === "subscribe" &&
    WHATSAPP_VERIFY_TOKEN &&
    safeCompare(token, WHATSAPP_VERIFY_TOKEN) &&
    Number.isSafeInteger(challengeNumber) &&
    challengeNumber >= 0
  ) {
    console.log("Webhook WhatsApp verificado correctamente");
    return res.status(200).type("text/plain").send(String(challengeNumber));
  }

  console.log("Error verificando webhook WhatsApp");
  return res.sendStatus(403);
});

app.post("/webhooks/whatsapp", webhookLimiter, async (req, res) => {
  try {
    if (!WHATSAPP_APP_SECRET) {
      console.error("Falta WHATSAPP_APP_SECRET; el webhook de WhatsApp permanece cerrado.");
      return res.sendStatus(503);
    }

    if (!hasValidWhatsAppWebhookSignature(req)) {
      console.warn("Webhook WhatsApp rechazado por firma inválida.");
      return res.sendStatus(401);
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error("Error webhook WhatsApp:", error.message);
    return res.sendStatus(500);
  }
});

app.get("/admin/test-whatsapp", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Prueba WhatsApp</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:600px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1>Prueba WhatsApp Cloud API</h1>

          <form method="POST" action="/admin/test-whatsapp">
            <div style="margin-bottom:14px;">
              <label>Teléfono</label><br/>
              <input
                type="text"
                name="phone"
                placeholder="Ej: 3238123392"
                required
                style="width:100%;padding:14px;border:1px solid #ccc;border-radius:10px;"
              />
            </div>

            <div style="margin-bottom:14px;">
              <label>Mensaje</label><br/>
              <textarea
                name="message"
                required
                style="width:100%;min-height:150px;padding:14px;border:1px solid #ccc;border-radius:10px;"
              >Hola, este es un mensaje de prueba de PromoClaras.</textarea>
            </div>

            <button
              type="submit"
              style="width:100%;padding:15px;background:#2563eb;color:white;border:none;border-radius:12px;font-weight:bold;">
              Enviar prueba
            </button>
          </form>

          <div style="margin-top:18px;">
            <a href="/admin/resultados">Volver al admin</a>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.post("/admin/test-whatsapp", async (req, res) => {
  try {
    if (!req.session.isAdmin) {
      return res.redirect("/admin/login");
    }

    const phone = String(req.body.phone || "").trim();
    const message = String(req.body.message || "").trim();

    if (!phone || !message) {
      return res.status(400).send("Falta teléfono o mensaje.");
    }

    const result = await sendWhatsAppMessage(phone, message);

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    return res.send(`
      <!DOCTYPE html>
      <html lang="es">
      <head>
        <meta charset="utf-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>Resultado prueba WhatsApp</title>
      </head>

      <body style="font-family:Arial;background:#f3f6fb;padding:40px;">
        <div style="max-width:700px;margin:auto;background:white;padding:28px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
          <h1>Resultado de prueba WhatsApp</h1>

          <div style="padding:14px;background:${result.ok ? "#ecfdf5" : "#fee2e2"};border-radius:12px;color:${result.ok ? "#166534" : "#991b1b"};font-weight:bold;">
            ${result.ok ? "Mensaje enviado correctamente." : "No se pudo enviar el mensaje."}
          </div>

          <pre style="margin-top:18px;background:#111827;color:#e5e7eb;padding:16px;border-radius:12px;overflow:auto;">${JSON.stringify(result, null, 2)}</pre>

          <div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap;">
            <a href="/admin/test-whatsapp" style="padding:12px 16px;background:#2563eb;color:white;text-decoration:none;border-radius:10px;font-weight:bold;">
              Hacer otra prueba
            </a>

            <a href="/admin/resultados" style="padding:12px 16px;background:#111827;color:white;text-decoration:none;border-radius:10px;font-weight:bold;">
              Volver al admin
            </a>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain");
  res.send(`User-agent: *
Allow: /

Sitemap: https://www.promoclaras.com/sitemap.xml`);
});

app.get("/sitemap.xml", async (req, res) => {
  try {
    const { data: campaigns, error } = await supabase
      .from("rifas")
      .select("slug, created_at")
      .eq("status", "active")
      .eq("is_public", true);

    if (error) throw error;

    const staticUrls = [
      {
        loc: `${APP_BASE_URL}/`,
        priority: "1.0"
      },
      {
        loc: `${APP_BASE_URL}/campanas`,
        priority: "0.9"
      },
      {
        loc: `${APP_BASE_URL}/consultar`,
        priority: "0.8"
      },
      {
        loc: `${APP_BASE_URL}/organizers/login`,
        priority: "0.6"
      }
    ];

    const campaignUrls = (campaigns || [])
      .filter(campaign => campaign.slug)
      .map(campaign => ({
        loc: `${APP_BASE_URL}/campanas/${campaign.slug}`,
        priority: "0.8",
        lastmod: formatDateOnly(campaign.created_at)
      }));

    const allUrls = [...staticUrls, ...campaignUrls];

    const xmlUrls = allUrls.map(item => `
  <url>
    <loc>${escapeHtml(item.loc)}</loc>
    ${item.lastmod ? `<lastmod>${escapeHtml(item.lastmod)}</lastmod>` : ""}
    <priority>${item.priority}</priority>
  </url>`).join("");

    res.type("application/xml");

    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${xmlUrls}
</urlset>`);
  } catch (error) {
    return sendServerError(res, error);
  }
});

app.get("/terminos-y-condiciones", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Términos y condiciones - CampaClick</title>
</head>

<body style="font-family:Arial;background:#f3f6fb;color:#111827;padding:30px;line-height:1.6;">
  <div style="max-width:950px;margin:auto;background:white;padding:32px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
    <h1>Términos y condiciones de uso</h1>
    <p><b>Versión:</b> ${escapeHtml(TERMS_VERSION)} · <b>Vigencia:</b> ${escapeHtml(LEGAL_DOCUMENTS_EFFECTIVE_DATE)}</p>

    <div style="padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;">
      ${renderLegalResponsibleDetails()}
    </div>

    <h2>1. Objeto y alcance</h2>
    <p>CampaClick suministra herramientas tecnológicas para publicar campañas, registrar participantes, gestionar pagos, asignar códigos y divulgar resultados. El organizador continúa siendo responsable de la legalidad, veracidad y ejecución de su campaña, sin perjuicio de las obligaciones propias de CampaClick como proveedor tecnológico.</p>

    <h2>2. Información antes de comprar</h2>
    <p>Cada campaña debe informar claramente el organizador, premio, precio total por código, modalidad, fecha, fuente del resultado, disponibilidad, forma de pago, número de cuotas y condiciones de entrega. El comprador debe revisar esa información antes de aceptar y pagar.</p>

    <h2>3. Códigos y disponibilidad</h2>
    <p>En campañas de lotería el participante puede escoger números disponibles. En campañas Baloto las combinaciones se asignan automáticamente. Una selección temporal no constituye asignación definitiva: la confirmación depende del estado indicado en la orden y de las reglas de reserva publicadas.</p>

    <h2>4. Pagos y constancia</h2>
    <p>Wompi procesa los pagos y CampaClick no almacena números completos de tarjeta, claves bancarias ni códigos de autenticación. Después de crear la orden se muestra o envía una constancia con el precio, forma de pago y enlace de consulta. La aprobación definitiva depende de la confirmación verificable de la pasarela.</p>

    <h2>5. Pagos a cuotas</h2>
    <p>Cuando estén habilitados, antes de confirmar se informarán número de cuotas, valor de cada una, fechas de vencimiento y fecha límite. Una cuota vencida tiene cinco días calendario de gracia. Cumplido ese plazo, el plan podrá declararse incumplido y el código liberarse, respetando los derechos legales del consumidor y el tratamiento informado para saldos o devoluciones.</p>

    <h2>6. Retracto, reversión y devoluciones</h2>
    <p>El consumidor podrá ejercer el retracto o solicitar la reversión del pago cuando legalmente proceda, dentro de los términos y por las causales previstas en la legislación colombiana. No se descontará la comisión de CampaClick ni costos de pasarela cuando una norma obligatoria ordene la devolución completa.</p>
    <p>Las reclamaciones deben identificar al comprador, la orden, el motivo y un medio de respuesta. CampaClick y el organizador evaluarán la solicitud según la naturaleza de la campaña, el momento de ejecución y la regulación aplicable. Estas condiciones no limitan derechos irrenunciables del consumidor.</p>

    <h2>7. Resultados y entrega del premio</h2>
    <p>El resultado se obtiene de la fuente y modalidad anunciadas. El organizador responde por la existencia, legalidad y entrega del premio. CampaClick puede exigir evidencias de entrega y suspender liquidaciones mientras exista una reclamación o incumplimiento pendiente.</p>

    <h2>8. Autorizaciones regulatorias</h2>
    <p>La publicación o aprobación tecnológica no sustituye permisos, autorizaciones, derechos de explotación, impuestos ni demás obligaciones aplicables a rifas o juegos promocionales. El organizador debe obtenerlos antes de ofrecer o vender participaciones y suministrar sus datos para revisión.</p>

    <h2>9. Comisión y costos</h2>
    <p>CampaClick cobra al organizador una comisión del <b>5% sobre cada transacción aprobada</b>. La pasarela cobra separadamente la tarifa correspondiente al plan contratado por el comercio. El comprador verá el precio total antes de pagar y no se le adicionarán cargos no informados.</p>

    <h2>10. Datos personales y WhatsApp</h2>
    <p>La aceptación de estos términos y la autorización de tratamiento quedan registradas de manera verificable. Los mensajes operativos de WhatsApp se autorizan por separado y no incluyen publicidad. Consulta la <a href="/politica-privacidad">política de privacidad</a> y la <a href="/politica-cookies">política de cookies</a>.</p>

    <h2>11. Uso indebido</h2>
    <p>Las órdenes podrán revisarse, suspenderse o cancelarse ante fraude, suplantación, manipulación, pago irregular, abuso de referidos o afectación de la transparencia, garantizando al usuario un canal de reclamación.</p>

    <h2>12. Atención y reclamaciones</h2>
    <p>Las solicitudes se reciben mediante los datos de contacto indicados al inicio. Incluye nombre, teléfono, número de orden, hechos y petición concreta. También puedes consultar información institucional sobre protección al consumidor en <a href="https://www.sic.gov.co/" target="_blank" rel="noopener noreferrer">www.sic.gov.co</a>.</p>

    <h2>13. Cambios</h2>
    <p>Las nuevas versiones se identificarán con fecha y versión. Una modificación sustancial no se aplicará retroactivamente para reducir derechos adquiridos en órdenes anteriores.</p>

    <div style="margin-top:26px;">
      <a href="/" style="display:inline-block;padding:13px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
        Volver al inicio
      </a>
    </div>
  </div>
</body>
</html>
  `);
});

app.get("/politica-privacidad", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Política de privacidad - CampaClick</title>
</head>

<body style="font-family:Arial;background:#f3f6fb;color:#111827;padding:30px;line-height:1.6;">
  <div style="max-width:950px;margin:auto;background:white;padding:32px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
    <h1>Política de privacidad y tratamiento de datos personales</h1>
    <p><b>Versión:</b> ${escapeHtml(PRIVACY_VERSION)} · <b>Vigencia:</b> ${escapeHtml(LEGAL_DOCUMENTS_EFFECTIVE_DATE)}</p>

    <h2>1. Responsable del tratamiento</h2>
    <div style="padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;">
      ${renderLegalResponsibleDetails()}
    </div>

    <h2>2. Información tratada</h2>
    <p>Podemos tratar nombre, teléfono, correo, datos de órdenes y pagos, códigos escogidos o asignados, comunicaciones operativas, dirección IP, navegador, evidencias de aceptación y datos de campañas. Para verificar organizadores también se tratan documento de identidad, fotografías de verificación, información bancaria de liquidación y soportes del premio.</p>

    <h2>3. Finalidades</h2>
    <ul>
      <li>Crear y administrar cuentas, campañas, órdenes y planes de cuotas.</li>
      <li>Reservar y asignar códigos; validar pagos, resultados y ganadores.</li>
      <li>Enviar por WhatsApp comunicaciones operativas autorizadas.</li>
      <li>Verificar identidad, prevenir fraude y proteger la seguridad de la plataforma.</li>
      <li>Atender consultas, reclamos, devoluciones, retractos y reversión de pagos.</li>
      <li>Cumplir obligaciones legales, contables, contractuales y de auditoría.</li>
    </ul>
    <p>Los datos no se utilizarán para publicidad sin una autorización previa, separada, expresa e informada.</p>

    <h2>4. Autorización y evidencia</h2>
    <p>La autorización se solicita mediante casillas no premarcadas antes de registrar los datos. CampaClick conserva fecha, versión de los documentos aceptados, finalidad, dirección IP, navegador y referencia de cuenta u orden para que la autorización pueda consultarse posteriormente.</p>
    <p>Cuando un organizador registra una venta solicitada directamente por un comprador, debe confirmar que cuenta con autorización verificable para suministrar los datos y utilizar WhatsApp como canal operativo.</p>

    <h2>5. WhatsApp</h2>
    <p>La autorización de mensajes operativos cubre confirmaciones de orden, enlaces de pago, códigos, cuotas, vencimientos, resultados y soporte relacionado. No cubre campañas publicitarias. El titular puede solicitar el cambio de canal o la suspensión de mensajes que no sean indispensables para una obligación vigente.</p>

    <h2>6. Encargados y proveedores</h2>
    <p>Para prestar el servicio intervienen Supabase (base de datos y almacenamiento), Railway (alojamiento), Wompi (procesamiento de pagos) y Meta/WhatsApp Cloud API (mensajería). Cada proveedor trata la información necesaria para su función conforme a sus condiciones y medidas de seguridad. Algunos tratamientos pueden involucrar infraestructura ubicada fuera de Colombia, sujeta a las reglas aplicables de transmisión o transferencia de datos.</p>

    <h2>7. Datos financieros y documentos</h2>
    <p>CampaClick no recibe ni almacena números completos de tarjeta, claves bancarias o códigos de autenticación financiera. Los documentos de verificación del organizador se guardan en almacenamiento privado y sus enlaces temporales expiran.</p>

    <h2>8. Conservación</h2>
    <p>Los datos se conservan mientras exista una cuenta, campaña, orden, saldo, reclamación u obligación legal o contable vigente. Vencida la finalidad y los plazos obligatorios, se eliminarán, anonimizarán o bloquearán de forma segura. La evidencia de transacciones y autorizaciones podrá conservarse durante el término necesario para atender reclamaciones y demostrar cumplimiento.</p>

    <h2>9. Derechos del titular</h2>
    <p>El titular puede conocer, actualizar y rectificar sus datos; solicitar prueba de la autorización; conocer el uso dado; presentar quejas ante la Superintendencia de Industria y Comercio después de agotar el trámite directo cuando corresponda; y solicitar revocatoria o supresión cuando legalmente proceda.</p>

    <h2>10. Consultas y reclamos</h2>
    <p>La solicitud debe enviarse a los canales indicados en la sección 1 e incluir nombre, identificación suficiente, descripción de los hechos, petición, medio de respuesta y soportes. Las consultas se responderán dentro de diez días hábiles y los reclamos dentro de quince días hábiles, con las ampliaciones legalmente permitidas cuando sea necesario.</p>

    <h2>11. Seguridad e incidentes</h2>
    <p>Se aplican controles de acceso, sesiones protegidas, cifrado en tránsito, limitación de solicitudes, protección CSRF, validación de webhooks y almacenamiento privado. Ningún sistema elimina totalmente el riesgo; los incidentes se investigarán, documentarán y reportarán cuando la normativa lo exija.</p>

    <h2>12. Cookies</h2>
    <p>CampaClick utiliza una cookie estrictamente necesaria para mantener la sesión segura. No se detectaron cookies publicitarias ni de analítica en esta versión. Consulta los detalles en la <a href="/politica-cookies">política de cookies</a>.</p>

    <h2>13. Cambios</h2>
    <p>Las modificaciones se publicarán identificando versión y fecha. Si una nueva finalidad requiere autorización, se solicitará antes de iniciar ese tratamiento.</p>

    <div style="margin-top:26px;">
      <a href="/" style="display:inline-block;padding:13px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
        Volver al inicio
      </a>
    </div>
  </div>
</body>
</html>
  `);
});

app.get("/politica-cookies", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  return res.send(`
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Política de cookies - CampaClick</title>
</head>
<body style="font-family:Arial;background:#f3f6fb;color:#111827;padding:30px;line-height:1.6;">
  <div style="max-width:900px;margin:auto;background:white;padding:32px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
    <h1>Política de cookies</h1>
    <p><b>Vigencia:</b> ${escapeHtml(LEGAL_DOCUMENTS_EFFECTIVE_DATE)}</p>

    <h2>¿Qué utiliza CampaClick?</h2>
    <p>La aplicación utiliza una cookie estrictamente necesaria denominada <b>${escapeHtml(SESSION_COOKIE_NAME)}</b>. Su finalidad es mantener autenticada y protegida la sesión del administrador u organizador y conservar temporalmente controles de seguridad como el token CSRF.</p>

    <h2>Duración y seguridad</h2>
    <p>La cookie tiene una duración máxima de cuatro horas, es de acceso HTTP únicamente, utiliza SameSite=Lax y en producción solo se transmite mediante HTTPS. No contiene la contraseña del usuario.</p>

    <h2>Analítica y publicidad</h2>
    <p>Esta versión no instala Google Analytics, Meta Pixel ni cookies de publicidad o perfilamiento. Por esa razón no se solicita consentimiento para categorías no esenciales. Si se incorporan en el futuro, se implementará una elección previa y se actualizará esta política antes de activarlas.</p>

    <h2>Cómo controlarla</h2>
    <p>El usuario puede eliminar o bloquear la cookie desde su navegador, pero hacerlo cerrará la sesión o impedirá el acceso a funciones autenticadas.</p>

    <div style="margin-top:26px;">
      <a href="/politica-privacidad" style="display:inline-block;padding:13px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">Ver política de privacidad</a>
    </div>
  </div>
</body>
</html>
  `);
});

app.get("/politica-campanas", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Política de campañas promocionales - CampaClick</title>
</head>

<body style="font-family:Arial;background:#f3f6fb;color:#111827;padding:30px;line-height:1.6;">
  <div style="max-width:950px;margin:auto;background:white;padding:32px;border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.08);">
    <h1>Política de campañas promocionales</h1>

    <p>
      Esta política regula el funcionamiento general de las campañas publicadas en CampaClick.
    </p>

    <h2>1. Revisión previa</h2>
    <p>
      Toda campaña creada por un organizador será revisada por CampaClick antes de quedar activa o pública. Esta revisión técnica y documental no reemplaza la autorización de la autoridad competente.
    </p>

    <h2>2. Permisos y legalidad</h2>
    <p>
      El organizador debe identificar la autoridad competente y acreditar, antes de la publicación, los permisos, autorizaciones, derechos de explotación, impuestos y condiciones aplicables. CampaClick podrá rechazar, suspender o retirar una campaña que no cuente con soporte suficiente.
    </p>

    <h2>3. Transparencia</h2>
    <p>
      Cada campaña debe informar premio, valor por código promocional, fecha del resultado, modalidad, reglas de asignación y condiciones de participación.
    </p>

    <h2>4. Códigos promocionales</h2>
    <p>
      Los códigos promocionales son la unidad de participación dentro de la campaña. Su asignación queda registrada en la plataforma y puede ser consultada por el participante.
    </p>

    <h2>5. Campañas Baloto</h2>
    <p>
      En campañas con Baloto, se toman únicamente las balotas principales del resultado oficial, sin incluir la súper balota. El sistema organiza las balotas de menor a mayor y valida la modalidad definida.
    </p>

    <h2>6. Campañas de lotería</h2>
    <p>
      En campañas de lotería, el participante podrá escoger números disponibles cuando la campaña permita selección manual. Los números vendidos o reservados temporalmente no estarán disponibles para otros usuarios.
    </p>

    <h2>7. Referidos</h2>
    <p>
      El programa de referidos, cuando esté activo, entregará códigos de cortesía únicamente cuando se cumpla la meta de compras aprobadas. Las cortesías no son dinero, no son comisión y no son canjeables.
    </p>

    <h2>8. Cierre de campaña</h2>
    <p>
      Una campaña se cierra cuando se registra el resultado oficial o cuando CampaClick determine su cancelación por razones operativas, técnicas o de seguridad.
    </p>

    <h2>9. Entrega del premio</h2>
    <p>
      La entrega del premio corresponde al organizador. CampaClick podrá solicitar evidencias de entrega antes de liquidar valores al organizador.
    </p>

    <h2>10. Prevención de fraude</h2>
    <p>
      CampaClick podrá revisar órdenes, pagos, referidos, códigos y resultados cuando detecte conductas irregulares o intentos de manipulación.
    </p>

    <h2 id="pagos-cuotas">11. Pagos a cuotas</h2>
    <p>
      El organizador puede habilitar o deshabilitar esta opción para cada campaña. Solo estará disponible cuando el código promocional tenga un valor mínimo de $20.000 y exista tiempo suficiente para completar el plan.
    </p>

    <p>
      El comprador podrá escoger entre pago completo y la cantidad máxima de cuotas habilitada por el sistema. El límite dependerá del valor del código y del tiempo disponible, pero la última cuota siempre deberá vencer como máximo un mes antes del sorteo.
    </p>

    <p>
      Para códigos de hasta $100.000, la primera cuota incluirá $10.000 más cualquier excedente del precio que no complete otro bloque de $10.000; las cuotas restantes serán valores cerrados en múltiplos de $10.000. Para códigos superiores a $100.000, la primera cuota será como mínimo el 20% del valor, ajustada cuando sea necesario para que las cuotas posteriores sean múltiplos de $10.000. Ninguna cuota posterior podrá ser inferior a $10.000.
    </p>

    <p>
      En campañas de lotería, los números escogidos por el comprador o seleccionados al azar por el sistema quedan reservados cuando Wompi aprueba la primera cuota. En campañas de Baloto, las combinaciones continúan siendo asignadas automáticamente por el sistema.
    </p>

    <p>
      CampaClick enviará recordatorios de las cuotas pendientes por WhatsApp al número registrado. Si una cuota vence, el comprador tendrá cinco días calendario de gracia. Cumplido ese plazo sin pago, el plan podrá declararse incumplido, el código se liberará para otro comprador y el dinero pagado quedará registrado como saldo a favor del comprador dentro de la plataforma.
    </p>

    <p>
      CampaClick registra una comisión del 5% sobre el valor de cada transacción aprobada. Cuando el comprador solicite voluntariamente una devolución en dinero y esta sea aceptada, podrán descontarse esa comisión y los costos efectivamente cobrados por la pasarela de pago, salvo que una norma obligatoria exija una devolución completa.
    </p>

    <p>
      Con autorización del comprador, el organizador propietario de la campaña podrá crear una venta a crédito desde su panel. En ese caso, los códigos quedarán reservados desde la creación de la orden, el comprador recibirá su enlace de pago por WhatsApp y el plan estará sujeto a los mismos vencimientos, cinco días de gracia y reglas de liberación por incumplimiento.
    </p>

    <div style="margin-top:26px;">
      <a href="/" style="display:inline-block;padding:13px 18px;background:#2563eb;color:white;text-decoration:none;border-radius:12px;font-weight:bold;">
        Volver al inicio
      </a>
    </div>
  </div>
</body>
</html>
  `);
});

const STALE_PENDING_ORDER_HOURS = 48;
let stalePendingCleanupRunning = false;

async function archiveStalePendingOrders() {
  if (stalePendingCleanupRunning) return;
  stalePendingCleanupRunning = true;

  try {
    const { data, error } = await supabase.rpc(
      "archive_stale_pending_orders",
      { p_age_hours: STALE_PENDING_ORDER_HOURS }
    );

    if (error) throw error;

    const archivedCount = Number(data || 0);
    if (archivedCount > 0) {
      console.log(
        `Ordenes pendientes archivadas automaticamente: ${archivedCount}`
      );
    }
  } finally {
    stalePendingCleanupRunning = false;
  }
}

async function cleanupPhoneVerificationChallenges() {
  const retentionCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { error } = await supabase
    .from("phone_verification_challenges")
    .delete()
    .lt("created_at", retentionCutoff);

  if (error) throw error;
}

// One-time, date-scoped recovery for Wompi-approved public orders left pending
// by the November 13 ticket uniqueness incident. Never trusts the DB flag alone.
async function reconcileVerifiedNovember13Payments() {
  // Do not run from Sandbox, staging, or unknown database projects.
  if (!String(WOMPI_PUBLIC_KEY || "").startsWith("pub_prod_") ||
      !String(SUPABASE_URL || "").includes("vrmctjgxvjyxepaefxzu") ||
      !WOMPI_PRIVATE_KEY) return;

  const { data: pending, error } = await supabase
    .from("orders")
    .select("id, qty, created_at, payment_status, order_source, rifas(*)")
    .eq("payment_status", "created")
    .eq("order_source", "public")
    .gte("created_at", "2026-11-13T15:00:00Z")
    .lt("created_at", "2026-11-13T19:00:00Z")
    .limit(10);

  if (error) throw error;

  for (const order of pending || []) {
    const ref = String(order.id).slice(0, 8);
    try {
      if (isDailyCampaign(order.rifas) || Number(order.qty) < 1) continue;
      if (Date.now() - new Date(order.created_at).getTime() < 120000) continue;
      const { data: payment, error: payError } = await supabase
        .from("payments")
        .select("id, order_id, amount, status, provider, external_reference, provider_transaction_id")
        .eq("order_id", order.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (payError) throw payError;
      if (!payment || payment.status !== "approved" || payment.provider !== "wompi") continue;
      const txnId = String(payment.provider_transaction_id || "");
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(txnId)) continue;
      const response = await fetch(
        `https://production.wompi.co/v1/transactions/${encodeURIComponent(txnId)}`,
        { headers: { Authorization: `Bearer ${WOMPI_PRIVATE_KEY}` }, redirect: "error", signal: AbortSignal.timeout(15000) }
      );
      if (!response.ok) {
        console.error("Wompi recovery provider check failed", ref, response.status);
        continue;
      }
      const data = (await readWompiTransactionResponse(response)).data;
      if (!data || String(data.id || "") !== txnId ||
          String(data.status || "") !== "APPROVED" ||
          String(data.reference || "") !== String(payment.external_reference || "") ||
          String(data.currency || "") !== "COP" ||
          Number(data.amount_in_cents || 0) !== Math.round(Number(payment.amount || 0) * 100)) {
        console.error("Wompi recovery mismatch, skipped", ref);
        continue;
      }

      // finalizePaidOrder uses an atomic DB assignment and checks existing tickets.
      await finalizePaidOrder(order.id);
      const { data: done, error: doneError } = await supabase
        .from("orders").select("payment_status,qty").eq("id",order.id).single();
      const { count: active, error: countError } = await supabase
        .from("tickets").select("id", { count: "exact", head: true })
        .eq("order_id", order.id).eq("status", "active");
      if (doneError || countError || done?.payment_status !== "paid" || active !== Number(done.qty)) {
        console.error("Wompi recovery finalization incomplete", ref);
        continue;
      }
      const whatsapp = await sendOrderCouponsWhatsApp(order.id);
      await processReferralReward(order.id);
      console.log("Wompi verified recovery", ref, "active_codes", active, "whatsapp_ok", Boolean(whatsapp?.ok));
    } catch (err) {
      console.error("Wompi verified recovery error", ref, String(err?.message || err).slice(0,200));
    }
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Servidor corriendo en puerto ${PORT}`);
});

// Historical November 13 recovery is intentionally not scheduled at startup.
// Any replay requires a separately reviewed, explicitly authorized procedure.

const installmentReminderInterval = setInterval(() => {
  processInstallmentReminders().catch(error => {
    console.error("Error en procesamiento automático de cuotas:", error.message);
  });
}, 1000 * 60 * 60);

installmentReminderInterval.unref();

setTimeout(() => {
  processInstallmentReminders().catch(error => {
    console.error("Error en verificación inicial de cuotas:", error.message);
  });
}, 1000 * 60).unref();

const stalePendingOrdersInterval = setInterval(() => {
  archiveStalePendingOrders().catch(error => {
    console.error(
      "Error en archivado automático de órdenes pendientes:",
      error.message
    );
  });
}, 1000 * 60 * 60);

stalePendingOrdersInterval.unref();

setTimeout(() => {
  archiveStalePendingOrders().catch(error => {
    console.error(
      "Error en verificación inicial de órdenes pendientes:",
      error.message
    );
  });
}, 1000 * 60 * 2).unref();

const phoneVerificationCleanupInterval = setInterval(() => {
  cleanupPhoneVerificationChallenges().catch(error => {
    console.error(
      "Error eliminando desafíos OTP vencidos:",
      error.message
    );
  });
}, 1000 * 60 * 60 * 6);

phoneVerificationCleanupInterval.unref();

setTimeout(() => {
  cleanupPhoneVerificationChallenges().catch(error => {
    console.error(
      "Error en limpieza inicial de desafíos OTP:",
      error.message
    );
  });
}, 1000 * 60 * 3).unref();
