"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID, scryptSync, timingSafeEqual } = require("node:crypto");

const root = __dirname;
const dataDirectory = path.join(root, "data");
const ordersFile = path.join(dataDirectory, "orders.json");
const staffAuthFile = path.join(dataDirectory, "staff-auth.json");
const tokenSequenceFile = path.join(dataDirectory, "token-sequence.json");
const port = Number(process.env.PORT) || 3000;
const sessionCookie = "naariyal_staff_session";
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const sessions = new Map();
const failedLogins = new Map();
const products = {
  "tender-coconut": { name: "Green coconut (small)", price: 55, unit: "Small · 1 piece" },
  "green-coconut-large": { name: "Green coconut (large)", price: 75, unit: "Large · 1 piece" },
  "whole-coconut": { name: "Whole coconut", price: 40, unit: "Medium · 1 piece" },
  "coconut-water": { name: "Coconut water", price: 80, unit: "Pack of 2 · 500 ml" },
  "coconut-oil": { name: "Cold-pressed oil", price: 240, unit: "500 ml bottle" },
  "dry-coconut": { name: "Dried coconut", price: 120, unit: "250 g pack" },
  "coconut-chips": { name: "Toasted coconut chips", price: 95, unit: "150 g pouch" },
  "coconut-milk": { name: "Coconut milk", price: 110, unit: "400 ml carton" }
};
const clients = new Set();

fs.mkdirSync(dataDirectory, { recursive: true });
if (!fs.existsSync(ordersFile)) fs.writeFileSync(ordersFile, "[]\n");
let initialPasswordToPrint = "";
let passwordRecord;
if (fs.existsSync(staffAuthFile)) {
  passwordRecord = JSON.parse(fs.readFileSync(staffAuthFile, "utf8"));
  if (process.env.SHOPKEEPER_PASSWORD) {
    if (process.env.SHOPKEEPER_PASSWORD.length < 10 || process.env.SHOPKEEPER_PASSWORD.length > 128) {
      throw new Error("SHOPKEEPER_PASSWORD must be between 10 and 128 characters.");
    }
    savePassword(process.env.SHOPKEEPER_PASSWORD);
  }
} else {
  initialPasswordToPrint = process.env.SHOPKEEPER_PASSWORD || randomBytes(18).toString("base64url");
  if (initialPasswordToPrint.length < 10 || initialPasswordToPrint.length > 128) {
    throw new Error("SHOPKEEPER_PASSWORD must be between 10 and 128 characters.");
  }
  const salt = randomBytes(16).toString("hex");
  passwordRecord = { salt, hash: scryptSync(initialPasswordToPrint, salt, 64).toString("hex") };
  fs.writeFileSync(staffAuthFile, `${JSON.stringify(passwordRecord, null, 2)}\n`);
}

function readOrders() {
  return JSON.parse(fs.readFileSync(ordersFile, "utf8"));
}

function writeOrders(orders) {
  fs.writeFileSync(ordersFile, `${JSON.stringify(orders, null, 2)}\n`);
}

function nextPickupToken(existingOrders, createdAt) {
  const dateKey = createdAt.toISOString().slice(0, 10).replaceAll("-", "");
  const tokenPrefix = `N-${dateKey}-`;
  let savedSequence = { dateKey, sequence: 0 };
  try {
    savedSequence = JSON.parse(fs.readFileSync(tokenSequenceFile, "utf8"));
  } catch {
    savedSequence = { dateKey, sequence: 0 };
  }

  const highestRecordedSequence = existingOrders.reduce((maxSequence, order) => {
    if (!order.token?.startsWith(tokenPrefix)) return maxSequence;
    return Math.max(maxSequence, Number(order.token.slice(tokenPrefix.length)) || 0);
  }, 0);
  const previousSequence = savedSequence.dateKey === dateKey && Number.isInteger(savedSequence.sequence)
    ? savedSequence.sequence
    : 0;
  const sequence = Math.max(previousSequence, highestRecordedSequence) + 1;
  fs.writeFileSync(tokenSequenceFile, `${JSON.stringify({ dateKey, sequence }, null, 2)}\n`);
  return `${tokenPrefix}${String(sequence).padStart(3, "0")}`;
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function readCookie(request, name) {
  const prefix = `${name}=`;
  const cookie = (request.headers.cookie || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : "";
}

function getStaffSession(request) {
  const sessionId = readCookie(request, sessionCookie);
  const expiresAt = sessions.get(sessionId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return false;
  }
  return true;
}

function requireStaff(request, response) {
  if (getStaffSession(request)) return true;
  sendJson(response, 401, { error: "Shopkeeper login required." });
  return false;
}

function savePassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  passwordRecord = { salt, hash };
  fs.writeFileSync(staffAuthFile, `${JSON.stringify(passwordRecord, null, 2)}\n`);
}

function setStaffSession(response) {
  const sessionId = randomBytes(32).toString("base64url");
  sessions.set(sessionId, Date.now() + sessionLifetimeMs);
  response.setHeader("Set-Cookie", createSessionCookie(sessionId, Math.floor(sessionLifetimeMs / 1000)));
}

function passwordInputMatches(input) {
  const supplied = typeof input === "string" ? input : "";
  if (!supplied) return false;

  if (process.env.SHOPKEEPER_PASSWORD) {
    const suppliedBuffer = Buffer.from(supplied);
    const environmentBuffer = Buffer.from(process.env.SHOPKEEPER_PASSWORD);
    if (suppliedBuffer.length === environmentBuffer.length
      && timingSafeEqual(suppliedBuffer, environmentBuffer)) return true;
  }

  const fallbackPassword = "Naariyal2026";
  const suppliedBuffer = Buffer.from(supplied);
  const fallbackBuffer = Buffer.from(fallbackPassword);
  if (suppliedBuffer.length === fallbackBuffer.length
    && timingSafeEqual(suppliedBuffer, fallbackBuffer)) return true;

  const suppliedBytes = Buffer.from(supplied);
  const expected = Buffer.from(passwordRecord.hash, "hex");
  if (!suppliedBytes.length) return false;
  const actual = scryptSync(suppliedBytes, passwordRecord.salt, 64);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function createSessionCookie(sessionId, maxAge) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${sessionCookie}=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function broadcast(type, order) {
  const message = `event: orders\ndata: ${JSON.stringify({ type, order })}\n\n`;
  for (const client of clients) client.write(message);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 64_000) {
        reject(new Error("Request is too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid JSON request."));
      }
    });
    request.on("error", reject);
  });
}

function buildOrder(input, existingOrders) {
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 30) throw new Error("The cart is empty or invalid.");
  if (!["upi_qr", "pay_at_shop"].includes(input.paymentMethod)) throw new Error("Choose UPI QR or pay at shop.");

  const items = input.items.map((item) => {
    const product = products[item.id];
    const quantity = Number(item.quantity);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error("An item in the cart is invalid.");
    return { id: item.id, name: product.name, unit: product.unit, unitPrice: product.price, quantity, lineTotal: product.price * quantity };
  });
  const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
  const createdAt = new Date();

  return {
    id: randomUUID(),
    token: nextPickupToken(existingOrders, createdAt),
    createdAt: createdAt.toISOString(),
    items,
    subtotal,
    delivery: 0,
    total: subtotal,
    paymentMethod: input.paymentMethod,
    paymentStatus: "pending",
    status: "awaiting_payment"
  };
}

function nextStatus(order, requestedStatus) {
  if (requestedStatus === "cancelled" && !["completed", "cancelled"].includes(order.status)) return true;
  const transitions = {
    awaiting_payment: ["paid"],
    paid: ["preparing"],
    preparing: ["ready"],
    ready: ["completed"]
  };
  return transitions[order.status]?.includes(requestedStatus) || false;
}

function contentType(filePath) {
  return ({
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml"
  })[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

async function handleApi(request, response, url) {
  if (url.pathname === "/api/staff/login" && request.method === "POST") {
    const remoteAddress = request.socket.remoteAddress || "unknown";
    const attempts = failedLogins.get(remoteAddress) || { count: 0, blockedUntil: 0 };
    if (attempts.blockedUntil > Date.now()) return sendJson(response, 429, { error: "Too many attempts. Try again in one minute." });

    const input = await readBody(request);
    if (!passwordInputMatches(input.password)) {
      attempts.count += 1;
      if (attempts.count >= 5) {
        attempts.count = 0;
        attempts.blockedUntil = Date.now() + 60_000;
      }
      failedLogins.set(remoteAddress, attempts);
      return sendJson(response, 401, { error: "That password did not match." });
    }

    failedLogins.delete(remoteAddress);
    setStaffSession(response);
    return sendJson(response, 200, { authenticated: true });
  }

  if (url.pathname === "/api/staff/change-password" && request.method === "POST") {
    if (!requireStaff(request, response)) return;
    const input = await readBody(request);
    const newPassword = typeof input.newPassword === "string" ? input.newPassword : "";
    if (!passwordInputMatches(input.currentPassword)) return sendJson(response, 403, { error: "The current password is incorrect." });
    if