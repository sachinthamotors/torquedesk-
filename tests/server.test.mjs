import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppServer, initializeDatabase } from "../server.mjs";
import {
  normalizeSriLankanWhatsAppPhone,
  sendDueWhatsAppServiceReminders
} from "../whatsapp-reminders.mjs";
import "../tax-rules.js";

const { calculateTaxLines, allocateReturnedAmount } = globalThis.TorqueDeskTax;

const OWNER_PASSWORD = "test-owner-password-123";
const WEBSITE_INTEGRATION_KEY = "test-website-integration-key-1234567890";
let temporaryDirectory;
let app;
let baseUrl;
let ownerToken;
let testDatabasePath;
let testIdempotencySequence = 0;

test.before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "torquedesk-"));
  testDatabasePath = join(temporaryDirectory, "test.sqlite3");
  app = createAppServer({
    dbPath: testDatabasePath,
    adminPassword: OWNER_PASSWORD,
    websiteIntegrationKey: WEBSITE_INTEGRATION_KEY,
    requireHttps: false,
    trustProxy: false,
    bankTransferDetails: {
      bankName: "Test National Bank",
      accountName: "TorqueDesk Test Account",
      accountNumber: "123456789012",
      branch: "Test Branch",
      configured: true
    }
  });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  baseUrl = "http://127.0.0.1:" + app.server.address().port;
  const login = await request("POST", "/api/login", { username: "owner", password: OWNER_PASSWORD });
  ownerToken = login.body.token;
  const fixtures = await request("POST", "/api/sync", {
    events: [
      {
        eventId: "event-test-product-p1",
        type: "product.create",
        payload: {
          id: "p1", name: "Engine Oil 10W30", sku: "TEST-EO-10W30", barcode: "",
          category: "TVS Genuine", rack: "A-01", stock: 18, minStock: 8, cost: 410, price: 520,
          taxCode: "", taxPercent: 0
        }
      },
      {
        eventId: "event-test-product-p6",
        type: "product.create",
        payload: {
          id: "p6", name: "Air Filter Element", sku: "TEST-AF-3015", barcode: "",
          category: "TVS Genuine", rack: "A-03", stock: 0, minStock: 5, cost: 115, price: 185,
          taxCode: "", taxPercent: 0
        }
      }
    ]
  }, ownerToken);
  assert.equal(fixtures.body.rejected.length, 0);
});

test.after(async () => {
  if (app) await new Promise(resolve => app.server.close(resolve));
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
});

async function request(method, path, body, token, options = {}) {
  const headers = {
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(token ? { Authorization: "Bearer " + token } : {})
  };
  if (options.integrationKey) headers["X-TorqueDesk-Integration-Key"] = options.integrationKey;
  if (options.idempotencyKey !== false &&
      ((method === "POST" && /^\/api\/(?:purchase-orders(?:\/[^/]+\/(?:approve|discard-draft|receive))?|purchasing\/reorder-queue|suppliers(?:\/[^/]+\/lead-time)?|supplier-payments|supplier-returns|sales\/[^/]+\/(?:payments|returns)|cash-closes|service\/jobs\/[^/]+\/(?:parts|invoice)|service\/invoices\/[^/]+\/payments)$/.test(path)) ||
       (method === "DELETE" && /^\/api\/purchasing\/reorder-queue\/[^/]+$/.test(path)))) {
    headers["Idempotency-Key"] = typeof options.idempotencyKey === "string"
      ? options.idempotencyKey
      : "test-idempotency-" + String(++testIdempotencySequence).padStart(8, "0");
  }
  const response = await fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

function saleEvent(eventId, saleId, productId = "p1", quantity = 2, price = 520) {
  return {
    eventId,
    type: "sale",
    payload: {
      id: saleId,
      customer: "Offline counter sale",
      method: "Cash",
      date: 1766577600000,
      total: quantity * price,
      items: [{ productId, quantity, price }]
    }
  };
}

test("sync is authenticated", async () => {
  const result = await request("POST", "/api/sync", { events: [saleEvent("event-unauth-01", "sale-unauth")] });
  assert.equal(result.status, 401);
});

test("website integration returns live jobs, completed work, and retail prices without costs", async () => {
  const unauthorized = await request("GET", "/api/integrations/website", undefined, undefined, {
    integrationKey: "wrong-integration-key-1234567890"
  });
  assert.equal(unauthorized.status, 401);
  const missingKey = await request("GET", "/api/integrations/website");
  assert.equal(missingKey.status, 401);

  const booking = {
    jobNumber: "SM-WEBSITE-INT-001",
    ownerName: "Website Integration Customer",
    phone: "0771234567",
    bike: "TVS Apache",
    reg: "WP WEB 1234",
    service: "Full service",
    notes: "Check brakes",
    estimate: 9500,
    dueAt: Date.now() + 86400000
  };
  const created = await request("POST", "/api/integrations/website", { job: booking }, undefined, {
    integrationKey: WEBSITE_INTEGRATION_KEY
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.synced, true);

  const db = new DatabaseSync(testDatabasePath);
  try {
    const ownerId = db.prepare("SELECT id FROM users WHERE username='owner'").get().id;
    const issuedAt = Date.now();
    db.prepare("UPDATE jobs SET status='Completed',completed_at=? WHERE id=?").run(issuedAt, booking.jobNumber);
    db.prepare(`
      INSERT INTO service_invoices (id,job_id,labour_total,subtotal,tax_total,total,issued_at,issued_by)
      VALUES ('invoice-website-int-001',?,3000,4000,0,4000,?,?)
    `).run(booking.jobNumber, issuedAt, ownerId);
    db.prepare(`
      INSERT INTO service_invoice_items
        (id,invoice_id,item_type,description,product_id,quantity,unit_price,unit_cost,line_subtotal,line_total)
      VALUES ('invoice-item-website-int-001','invoice-website-int-001','part','Engine Oil 10W30','p1',1,1000,410,1000,1000)
    `).run();
    db.prepare(`
      INSERT INTO service_catalog (id,name,unit_price,created_at,updated_at,created_by)
      VALUES ('website-integration-service','Website integration inspection',2500,?,?,?)
    `).run(issuedAt, issuedAt, ownerId);
  } finally {
    db.close();
  }

  const snapshot = await request("GET", "/api/integrations/website?job=SM-WEBSITE-INT-001", undefined, undefined, {
    integrationKey: WEBSITE_INTEGRATION_KEY
  });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.jobs.length, 1);
  assert.equal(snapshot.body.jobs[0].posStatus, "Completed");
  assert.equal(snapshot.body.jobs[0].invoiceTotal, 4000);
  assert.deepEqual(snapshot.body.jobs[0].invoiceItems.map(item => ({
    description: item.description, quantity: item.quantity, unitPrice: item.unitPrice
  })), [{ description: "Engine Oil 10W30", quantity: 1, unitPrice: 1000 }]);
  assert.equal(Object.hasOwn(snapshot.body.jobs[0].invoiceItems[0], "unit_cost"), false);
  assert.equal(snapshot.body.products.find(product => product.id === "p1").price, 520);
  assert.equal(Object.hasOwn(snapshot.body.products[0], "cost"), false);
  assert.ok(snapshot.body.serviceItems.length > 0);
  const normalizedRegistration = await request(
    "GET",
    "/api/integrations/website?registration=wpweb1234",
    undefined,
    undefined,
    { integrationKey: WEBSITE_INTEGRATION_KEY }
  );
  assert.equal(normalizedRegistration.status, 200);
  assert.equal(normalizedRegistration.body.jobs.length, 1);
  assert.equal(normalizedRegistration.body.jobs[0].jobNumber, booking.jobNumber);
  const cleanup = new DatabaseSync(testDatabasePath);
  try {
    cleanup.prepare("DELETE FROM service_invoice_items WHERE invoice_id='invoice-website-int-001'").run();
    cleanup.prepare("DELETE FROM service_invoices WHERE id='invoice-website-int-001'").run();
    cleanup.prepare("DELETE FROM jobs WHERE id='SM-WEBSITE-INT-001'").run();
    cleanup.prepare("DELETE FROM vehicles WHERE registration='WP WEB 1234'").run();
    cleanup.prepare("DELETE FROM service_catalog WHERE id='website-integration-service'").run();
  } finally {
    cleanup.close();
  }
});

test("HTTPS enforcement ignores forwarded headers unless a trusted proxy is configured", async () => {
  const startTestServer = async (name, trustProxy) => {
    const instance = createAppServer({
      dbPath: join(temporaryDirectory, name),
      adminPassword: "https-test-password-123",
      seedProducts: [],
      requireHttps: true,
      trustProxy
    });
    await new Promise(resolve => instance.server.listen(0, "127.0.0.1", resolve));
    return instance;
  };
  const directServer = await startTestServer("https-required-direct.sqlite3", false);
  try {
    const response = await fetch("http://127.0.0.1:" + directServer.server.address().port + "/api/health", {
      headers: { "X-Forwarded-Proto": "https" }
    });
    assert.equal(response.status, 426);
  } finally {
    await new Promise(resolve => directServer.server.close(resolve));
  }

  const proxyServer = await startTestServer("https-required-proxy.sqlite3", true);
  try {
    const response = await fetch("http://127.0.0.1:" + proxyServer.server.address().port + "/api/health", {
      headers: { "X-Forwarded-Proto": "https" }
    });
    assert.equal(response.status, 200);
  } finally {
    await new Promise(resolve => proxyServer.server.close(resolve));
  }
});

test("startup with an empty database never logs the configured owner password", async () => {
  const dbPath = join(temporaryDirectory, "empty-configured-owner.sqlite3");
  const password = "configured-owner-secret-7b6e9d";
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: "",
      TORQUEDESK_PORT: "0",
      TORQUEDESK_DB: dbPath,
      TORQUEDESK_ADMIN_PASSWORD: password
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for the server to start.")), 10_000);
      const onOutput = chunk => {
        output += chunk.toString();
        if (output.includes("TorqueDesk listening")) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on("data", onOutput);
      child.stderr.on("data", onOutput);
      child.once("error", error => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", code => {
        clearTimeout(timeout);
        reject(new Error("Server exited before startup completed (" + code + ")."));
      });
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(output.includes(password), false, "configured password leaked to startup logs");
    const db = new DatabaseSync(dbPath);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users WHERE username='owner'").get().count, 1);
    } finally {
      db.close();
    }
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once("exit", resolve));
    }
  }
});

test("configured owner password is not returned by database initialization", () => {
  const dbPath = join(temporaryDirectory, "configured-owner.sqlite3");
  const password = "audit-only-owner-password-123";
  assert.equal(initializeDatabase(dbPath, password, []), undefined);
  const db = new DatabaseSync(dbPath);
  try {
    const owner = db.prepare("SELECT password_hash AS passwordHash FROM users WHERE username='owner'").get();
    assert.ok(owner.passwordHash);
    assert.equal(owner.passwordHash.includes(password), false);
  } finally {
    db.close();
  }
});

test("sessions expire and logout revokes the token", async () => {
  const created = await request("POST", "/api/users", {
    username: "session-lifecycle-user",
    displayName: "Session Lifecycle",
    role: "cashier",
    password: "session-lifecycle-password"
  }, ownerToken);
  assert.equal(created.status, 201);
  const login = await request("POST", "/api/login", {
    username: "session-lifecycle-user",
    password: "session-lifecycle-password"
  });
  assert.equal(login.status, 200);

  const logout = await fetch(baseUrl + "/api/session", {
    method: "DELETE",
    headers: { Authorization: "Bearer " + login.body.token }
  });
  assert.equal(logout.status, 200);
  assert.equal((await request("GET", "/api/bootstrap", undefined, login.body.token)).status, 401);

  const renewed = await request("POST", "/api/login", {
    username: "session-lifecycle-user",
    password: "session-lifecycle-password"
  });
  const db = new DatabaseSync(testDatabasePath);
  try {
    db.prepare("UPDATE sessions SET expires_at=? WHERE token_hash=?")
      .run(Date.now() - 1, createHash("sha256").update(renewed.body.token).digest("hex"));
  } finally {
    db.close();
  }
  assert.equal((await request("GET", "/api/bootstrap", undefined, renewed.body.token)).status, 401);
});

test("cashier cannot access owner and purchasing APIs directly", async () => {
  const created = await request("POST", "/api/users", {
    username: "rbac-matrix-cashier",
    displayName: "RBAC Matrix Cashier",
    role: "cashier",
    password: "rbac-matrix-cashier-password"
  }, ownerToken);
  assert.equal(created.status, 201);
  const login = await request("POST", "/api/login", {
    username: "rbac-matrix-cashier",
    password: "rbac-matrix-cashier-password"
  });
  assert.equal(login.status, 200);

  for (const path of ["/api/users", "/api/audit-log", "/api/reports", "/api/purchasing", "/api/admin/backup-check"]) {
    assert.equal((await request("GET", path, undefined, login.body.token)).status, 403, path);
  }
  assert.equal((await request("POST", "/api/users", {
    username: "cashier-created-user",
    displayName: "Unauthorized",
    role: "mechanic",
    password: "cashier-created-password"
  }, login.body.token)).status, 403);
});

test("login and search treat SQL injection payloads as data", async () => {
  const login = await request("POST", "/api/login", {
    username: "' OR 1=1--",
    password: "not-a-real-password"
  });
  assert.equal(login.status, 401);

  const cashier = await request("POST", "/api/users", {
    username: "sql-injection-cashier",
    displayName: "SQL Injection Cashier",
    role: "cashier",
    password: "sql-injection-cashier-password"
  }, ownerToken);
  assert.equal(cashier.status, 201);
  const session = await request("POST", "/api/login", {
    username: "sql-injection-cashier",
    password: "sql-injection-cashier-password"
  });
  const billing = await request(
    "GET", "/api/billing?search=%27%20OR%201%3D1--", undefined, session.body.token);
  assert.equal(billing.status, 200);
  assert.equal(billing.body.sales.length, 0);
});

test("unauthenticated cross-origin mutation is rejected", async () => {
  const response = await fetch(baseUrl + "/api/purchase-orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://attacker.example" },
    body: JSON.stringify({ supplierId: "supplier-any", items: [{ productId: "p1", quantity: 1, unitCost: 1 }] })
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("malformed URLs and oversized or invalid JSON requests get client errors", async () => {
  const malformedPath = await fetch(baseUrl + "/%ZZ");
  assert.equal(malformedPath.status, 400);

  const invalidJson = await fetch(baseUrl + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{"
  });
  assert.equal(invalidJson.status, 400);

  const oversizedJson = await fetch(baseUrl + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"padding":"' + "x".repeat(1_000_001) + '"}'
  });
  assert.equal(oversizedJson.status, 400);
});

test("bootstrap returns configured bank-transfer details to billing-capable sessions", async () => {
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  const expected = {
    bankName: "Test National Bank",
    accountName: "TorqueDesk Test Account",
    accountNumber: "123456789012",
    branch: "Test Branch",
    configured: true
  };
  assert.deepEqual(bootstrap.body.bankTransferDetails, expected);

  const cashier = await request("POST", "/api/users", {
    username: "bank-details-cashier",
    displayName: "Bank Details Cashier",
    role: "cashier",
    password: "bank-details-cashier-password"
  }, ownerToken);
  assert.equal(cashier.status, 201);
  const login = await request("POST", "/api/login", {
    username: "bank-details-cashier",
    password: "bank-details-cashier-password"
  });
  const cashierBootstrap = await request("GET", "/api/bootstrap", undefined, login.body.token);
  assert.deepEqual(cashierBootstrap.body.bankTransferDetails, expected);

  const supervisor = await request("POST", "/api/users", {
    username: "bank-details-supervisor",
    displayName: "Bank Details Supervisor",
    role: "supervisor",
    password: "bank-details-supervisor-password"
  }, ownerToken);
  assert.equal(supervisor.status, 201);
  const supervisorLogin = await request("POST", "/api/login", {
    username: "bank-details-supervisor",
    password: "bank-details-supervisor-password"
  });
  const supervisorBootstrap = await request("GET", "/api/bootstrap", undefined, supervisorLogin.body.token);
  assert.deepEqual(supervisorBootstrap.body.bankTransferDetails, expected);
});

test("tax calculations preserve inclusive, exclusive and disabled totals", () => {
  assert.deepEqual(calculateTaxLines([{ amount: 520, taxPercent: 18 }], "inclusive"), {
    subtotal: 441, taxTotal: 79, total: 520,
    items: [{ subtotal: 441, taxAmount: 79, total: 520 }]
  });
  assert.deepEqual(calculateTaxLines([{ amount: 520, taxPercent: 18 }], "exclusive"), {
    subtotal: 520, taxTotal: 94, total: 614,
    items: [{ subtotal: 520, taxAmount: 94, total: 614 }]
  });
  assert.equal(calculateTaxLines([{ amount: 520, taxPercent: 18 }], "disabled").total, 520);
  assert.equal(allocateReturnedAmount(159, 3, 0, 0, 1) +
    allocateReturnedAmount(159, 3, 1, 53, 1) +
    allocateReturnedAmount(159, 3, 2, 106, 1), 159);
});

test("startup migrates existing payment tables to support bank transfers without losing records", () => {
  const legacyPath = join(temporaryDirectory, "legacy-payment-methods.sqlite3");
  const db = new DatabaseSync(legacyPath);
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      role TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    INSERT INTO users VALUES (1,'owner','Dealer Owner','owner','test-hash',1,1);
    CREATE TABLE suppliers (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO suppliers VALUES ('legacy-supplier','Legacy Supplier');
    CREATE TABLE sales (
      id TEXT PRIMARY KEY, customer TEXT NOT NULL, total INTEGER NOT NULL,
      subtotal INTEGER NOT NULL DEFAULT 0, tax_total INTEGER NOT NULL DEFAULT 0,
      tax_mode TEXT NOT NULL DEFAULT 'disabled', method TEXT NOT NULL CHECK(method IN ('Cash','UPI','Card')),
      sold_at INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id)
    );
    INSERT INTO sales VALUES ('legacy-sale','Customer',100,100,0,'disabled','UPI',1,1);
    CREATE TABLE sale_ledger (
      id TEXT PRIMARY KEY, sale_id TEXT NOT NULL REFERENCES sales(id),
      entry_type TEXT NOT NULL, amount INTEGER NOT NULL,
      method TEXT NOT NULL CHECK(method IN ('Cash','UPI','Card','Other')),
      recorded_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    INSERT INTO sale_ledger VALUES ('legacy-payment','legacy-sale','payment',100,'UPI',1,'old payment',1);
    CREATE TABLE service_invoice_payments (
      id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES service_invoices(id),
      amount INTEGER NOT NULL, method TEXT NOT NULL CHECK(method IN ('Cash','UPI','Card','Other')),
      paid_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE sale_returns (
      id TEXT PRIMARY KEY, sale_id TEXT NOT NULL REFERENCES sales(id), reason TEXT NOT NULL,
      refund_method TEXT NOT NULL CHECK(refund_method IN ('Cash','UPI','Card','Other')),
      restocked INTEGER NOT NULL, total INTEGER NOT NULL, refund_amount INTEGER NOT NULL,
      returned_at INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE supplier_payments (
      id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      purchase_order_id TEXT, amount INTEGER NOT NULL,
      method TEXT NOT NULL CHECK(method IN ('Cash','Cheque','Card','Other')),
      reference TEXT NOT NULL DEFAULT '', paid_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id)
    );
    INSERT INTO supplier_payments VALUES
      ('legacy-supplier-payment','legacy-supplier',NULL,100,'Card','old-card-payment',1,'old payment',1);
  `);
  db.close();

  initializeDatabase(legacyPath, OWNER_PASSWORD, []);
  const migrated = new DatabaseSync(legacyPath);
  try {
    assert.equal(migrated.prepare("SELECT method FROM sales WHERE id='legacy-sale'").get().method, "UPI");
    assert.equal(migrated.prepare("SELECT method FROM sale_ledger WHERE id='legacy-payment'").get().method, "UPI");
    assert.equal(migrated.prepare("SELECT method FROM supplier_payments WHERE id='legacy-supplier-payment'").get().method, "Card");
    migrated.prepare(`
      INSERT INTO sales (id,customer,total,subtotal,tax_total,tax_mode,method,sold_at,user_id)
      VALUES ('new-bank-sale','Customer',100,100,0,'disabled','Bank transfer',2,1)
    `).run();
    migrated.prepare(`
      INSERT INTO supplier_payments
        (id,supplier_id,amount,method,reference,paid_at,created_by)
      VALUES ('new-bank-supplier-payment','legacy-supplier',100,'Bank transfer','transfer-1',2,1)
    `).run();
    assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    migrated.close();
  }
});

test("startup adds a supervisor field to existing job cards", () => {
  const legacyPath = join(temporaryDirectory, "legacy-jobs.sqlite3");
  const db = new DatabaseSync(legacyPath);
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      role TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    INSERT INTO users VALUES (1,'owner','Dealer Owner','owner','test-hash',1,1);
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, customer TEXT NOT NULL, phone TEXT NOT NULL, vehicle TEXT NOT NULL,
      registration TEXT NOT NULL, concern TEXT NOT NULL, mechanic TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('Pending','In Progress','Completed')),
      estimate INTEGER NOT NULL, created_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id)
    );
    INSERT INTO jobs VALUES
      ('legacy-job','Customer','0770000000','TVS Test','WP OLD 123','Service','Mechanic','Pending',0,1,2,1),
      ('legacy-completed-job','Customer','0770000001','TVS Test','WP OLD 124','Service','Mechanic','Completed',0,1,2,1);
  `);
  db.close();

  initializeDatabase(legacyPath, OWNER_PASSWORD, []);
  const migrated = new DatabaseSync(legacyPath);
  try {
    assert.equal(migrated.prepare("SELECT supervisor FROM jobs WHERE id='legacy-job'").get().supervisor, "");
    assert.equal(migrated.prepare("SELECT status,completed_at AS completedAt FROM jobs WHERE id='legacy-completed-job'").get().status, "In Progress");
    assert.equal(migrated.prepare("SELECT completed_at AS completedAt FROM jobs WHERE id='legacy-completed-job'").get().completedAt, null);
  } finally {
    migrated.close();
  }
});

test("startup adds WhatsApp delivery tracking to existing service reminders", () => {
  const legacyPath = join(temporaryDirectory, "legacy-reminders.sqlite3");
  const db = new DatabaseSync(legacyPath);
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      role TEXT NOT NULL, password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    INSERT INTO users VALUES (1,'owner','Dealer Owner','owner','test-hash',1,1);
    CREATE TABLE vehicles (
      registration TEXT PRIMARY KEY, customer TEXT NOT NULL, phone TEXT NOT NULL,
      make_model TEXT NOT NULL, current_mileage INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    INSERT INTO vehicles VALUES ('WP OLD 125','Legacy Customer','0770000125','TVS Test',0,1);
    CREATE TABLE service_reminders (
      id TEXT PRIMARY KEY, registration TEXT NOT NULL REFERENCES vehicles(registration),
      customer TEXT NOT NULL, phone TEXT NOT NULL, due_at INTEGER, due_mileage INTEGER,
      consent INTEGER NOT NULL CHECK(consent IN (0,1)),
      status TEXT NOT NULL CHECK(status IN ('Pending','Completed','Cancelled')),
      notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, completed_at INTEGER,
      created_by INTEGER NOT NULL REFERENCES users(id),
      CHECK(due_at IS NOT NULL OR due_mileage IS NOT NULL)
    );
    INSERT INTO service_reminders VALUES
      ('legacy-reminder','WP OLD 125','Legacy Customer','0770000125',1798761600000,NULL,1,'Pending','',1,NULL,1);
  `);
  db.close();

  initializeDatabase(legacyPath, OWNER_PASSWORD, []);
  const migrated = new DatabaseSync(legacyPath);
  try {
    const columns = new Set(migrated.prepare("PRAGMA table_info(service_reminders)").all().map(column => column.name));
    assert.ok(columns.has("reminder_sent"));
    assert.ok(columns.has("whatsapp_sent_at"));
    assert.ok(columns.has("whatsapp_message_id"));
    assert.ok(columns.has("whatsapp_last_error"));
    assert.ok(columns.has("whatsapp_claim_token"));
    assert.ok(columns.has("whatsapp_claim_until"));
    assert.deepEqual({ ...migrated.prepare(`
      SELECT reminder_sent AS reminderSent,whatsapp_sent_at AS sentAt,
             whatsapp_message_id AS messageId,whatsapp_last_error AS lastError
      FROM service_reminders WHERE id='legacy-reminder'
    `).get() }, { reminderSent: 0, sentAt: null, messageId: null, lastError: null });
  } finally {
    migrated.close();
  }
});

test("WhatsApp reminders send the approved template only for consented due-date records", async () => {
  assert.equal(normalizeSriLankanWhatsAppPhone("077 123 4567"), "94771234567");
  assert.equal(normalizeSriLankanWhatsAppPhone("+94 77 123 4568"), "94771234568");
  assert.throws(() => normalizeSriLankanWhatsAppPhone("0112345678"), /valid Sri Lankan mobile/);

  const fixedNow = Date.UTC(2026, 0, 1, 6);
  const dueAt = Date.UTC(2026, 0, 4, 8);
  const db = new DatabaseSync(testDatabasePath);
  try {
    db.prepare("INSERT INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at) VALUES (?,?,?,?,?,?)")
      .run("WP WA 3001", "WhatsApp Customer", "0771234567", "TVS Apache", 0, fixedNow);
    db.prepare("INSERT INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at) VALUES (?,?,?,?,?,?)")
      .run("WP WA 3002", "No Consent Customer", "0771234568", "TVS Ntorq", 0, fixedNow);
    const insertReminder = db.prepare(`
      INSERT INTO service_reminders (
        id,registration,customer,phone,due_at,consent,status,notes,created_at,created_by
      ) VALUES (?,?,?,?,?,?,'Pending','',?,1)
    `);
    insertReminder.run("whatsapp-success", "WP WA 3001", "WhatsApp Customer", "0771234567", dueAt, 1, fixedNow);
    insertReminder.run("whatsapp-failure", "WP WA 3001", "WhatsApp Customer", "0771234568", dueAt, 1, fixedNow);
    insertReminder.run("whatsapp-no-consent", "WP WA 3002", "No Consent Customer", "0771234568", dueAt, 0, fixedNow);

    const requests = [];
    const logs = [];
    const result = await sendDueWhatsAppServiceReminders(db, {
      now: fixedNow,
      env: {
        WHATSAPP_ACCESS_TOKEN: "test-token",
        WHATSAPP_PHONE_NUMBER_ID: "1234567890",
        WHATSAPP_TEMPLATE_NAME: "service_reminder_template",
        WHATSAPP_TEMPLATE_LANGUAGE: "en"
      },
      logger: { info: (...args) => logs.push(args), error: (...args) => logs.push(args) },
      fetchImpl: async (url, options) => {
        const requestBody = JSON.parse(options.body);
        requests.push({ url, options, requestBody });
        if (requestBody.to === "94771234568") {
          return new Response(JSON.stringify({ error: { code: 132001, message: "Template missing" } }), { status: 400 });
        }
        return new Response(JSON.stringify({ messages: [{ id: "wamid.test-001" }] }), { status: 200 });
      }
    });

    assert.deepEqual(result, { matched: 2, sent: 1, failed: 1 });
    assert.equal(requests.length, 2);
    const successfulRequest = requests.find(request => request.requestBody.to === "94771234567");
    assert.equal(successfulRequest.url, "https://graph.facebook.com/v21.0/1234567890/messages");
    assert.equal(successfulRequest.options.headers.Authorization, "Bearer test-token");
    assert.equal(successfulRequest.requestBody.template.name, "service_reminder_template");
    assert.deepEqual(successfulRequest.requestBody.template.language, { code: "en" });
    assert.deepEqual(successfulRequest.requestBody.template.components[0].parameters.map(parameter => parameter.text), [
      "WhatsApp Customer", "WP WA 3001 / TVS Apache", "January 4, 2026"
    ]);
    assert.equal(logs.filter(entry => entry[0] === "WhatsApp service reminder failed.").length, 1);

    const tracking = db.prepare(`
      SELECT id,reminder_sent AS sent,whatsapp_sent_at AS sentAt,
             whatsapp_message_id AS messageId,whatsapp_last_error AS lastError,
             whatsapp_claim_token AS claimToken,whatsapp_claim_until AS claimUntil
      FROM service_reminders WHERE id LIKE 'whatsapp-%' ORDER BY id
    `).all();
    assert.equal(tracking.find(row => row.id === "whatsapp-success").sent, 1);
    assert.equal(tracking.find(row => row.id === "whatsapp-success").messageId, "wamid.test-001");
    assert.equal(tracking.find(row => row.id === "whatsapp-success").lastError, null);
    assert.equal(tracking.find(row => row.id === "whatsapp-failure").sent, 0);
    assert.match(tracking.find(row => row.id === "whatsapp-failure").lastError, /Template missing/);
    assert.equal(tracking.every(row => row.claimToken === null && row.claimUntil === null), true);
    assert.equal(db.prepare("SELECT reminder_sent FROM service_reminders WHERE id='whatsapp-no-consent'").get().reminder_sent, 0);

    db.prepare("UPDATE service_reminders SET status='Completed' WHERE id='whatsapp-failure'").run();
    db.prepare(`
      UPDATE service_reminders SET reminder_sent=0,whatsapp_sent_at=NULL,whatsapp_message_id=NULL
      WHERE id='whatsapp-success'
    `).run();
    const secondInstanceDb = new DatabaseSync(testDatabasePath);
    try {
      let parallelRequests = 0;
      const parallelOptions = {
        now: fixedNow,
        env: {
          WHATSAPP_ACCESS_TOKEN: "test-token",
          WHATSAPP_PHONE_NUMBER_ID: "1234567890"
        },
        logger: { info() {}, error() {} },
        fetchImpl: async () => {
          parallelRequests += 1;
          await new Promise(resolve => setTimeout(resolve, 25));
          return new Response(JSON.stringify({ messages: [{ id: "wamid.claimed-once" }] }), { status: 200 });
        }
      };
      const parallelResults = await Promise.all([
        sendDueWhatsAppServiceReminders(db, parallelOptions),
        sendDueWhatsAppServiceReminders(secondInstanceDb, parallelOptions)
      ]);
      assert.equal(parallelRequests, 1);
      assert.equal(parallelResults.reduce((sum, result) => sum + result.sent, 0), 1);
      assert.equal(db.prepare("SELECT reminder_sent FROM service_reminders WHERE id='whatsapp-success'").get().reminder_sent, 1);
    } finally {
      secondInstanceDb.close();
    }
    db.prepare("DELETE FROM service_reminders WHERE id LIKE 'whatsapp-%'").run();
    db.prepare("DELETE FROM vehicles WHERE registration IN ('WP WA 3001','WP WA 3002')").run();
  } finally {
    db.close();
  }
});

test("server does not expose implementation source as static assets", async () => {
  const index = await fetch(baseUrl + "/");
  const source = await fetch(baseUrl + "/server.mjs");
  const inventory = await fetch(baseUrl + "/inventory-data.js");
  const taxRules = await fetch(baseUrl + "/tax-rules.js");
  const scanner = await fetch(baseUrl + "/barcode-detector-ponyfill.js");
  const scannerWasm = await fetch(baseUrl + "/zxing_reader.wasm");
  assert.equal(index.status, 200);
  assert.equal(source.status, 404);
  assert.equal(inventory.status, 200);
  assert.equal(taxRules.status, 200);
  assert.match(await taxRules.text(), /calculateTaxLines/);
  assert.match(index.headers.get("content-security-policy"), /'wasm-unsafe-eval'/);
  assert.equal(scanner.status, 200);
  assert.match(await scanner.text(), /BarcodeDetectionAPI/);
  assert.equal(scannerWasm.status, 200);
  assert.match(scannerWasm.headers.get("content-type"), /application\/wasm/);
  assert.ok((await scannerWasm.arrayBuffer()).byteLength > 0);
});

test("APP serves an installable PWA entry point and keeps private files hidden", async () => {
  const entry = await fetch(baseUrl + "/APP/");
  const manifestResponse = await fetch(baseUrl + "/APP/manifest.webmanifest");
  const appScript = await fetch(baseUrl + "/app.js");
  const icon = await fetch(baseUrl + "/APP/icon.svg");
  const androidIcon = await fetch(baseUrl + "/APP/icon-192.png");
  const largeAndroidIcon = await fetch(baseUrl + "/APP/icon-512.png");
  const privateSource = await fetch(baseUrl + "/APP/server.mjs");
  assert.equal(entry.status, 200);
  assert.match(await entry.text(), /href="\/APP\/manifest\.webmanifest"/);
  assert.equal(appScript.status, 200);
  assert.match(await appScript.text(), /new URL\("\/zxing_reader\.wasm", document\.baseURI\)/);
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get("content-type"), /application\/manifest\+json/);
  assert.deepEqual(await manifestResponse.json(), {
    id: "/APP/",
    name: "TorqueDesk",
    short_name: "TorqueDesk",
    description: "Installable mobile app for TorqueDesk dealer operations.",
    start_url: "/APP/",
    scope: "/",
    display: "standalone",
    background_color: "#f5f6f8",
    theme_color: "#f5f6f8",
    icons: [
      { src: "/APP/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/APP/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/APP/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" }
    ]
  });
  assert.equal(icon.status, 200);
  assert.match(androidIcon.headers.get("content-type"), /image\/png/);
  assert.ok((await androidIcon.arrayBuffer()).byteLength > 0);
  assert.match(largeAndroidIcon.headers.get("content-type"), /image\/png/);
  assert.ok((await largeAndroidIcon.arrayBuffer()).byteLength > 0);
  assert.equal(privateSource.status, 404);
});

test("workbook inventory is loaded with unique SKUs and cost-matched LKR selling prices", async () => {
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  const imported = bootstrap.body.products.filter(product => product.id.startsWith("report-p201-"));
  assert.equal(imported.length, 174);
  assert.equal(imported.reduce((sum, product) => sum + product.stock, 0), 602);
  assert.equal(imported.reduce((sum, product) => sum + product.stock * product.cost, 0), 1541808);
  assert.equal(imported.every(product => product.price === product.cost), true);
  assert.equal(imported.every(product => product.minStock === 0), true);
  assert.deepEqual(new Set(imported.map(product => product.taxPercent)), new Set([18, 28]));
  const mergedSku = imported.find(product => product.sku === "KL2200705DB");
  assert.equal(mergedSku.stock, 3);
  assert.equal(mergedSku.cost, 8450);
  assert.equal(mergedSku.price, 8450);
  assert.equal(mergedSku.taxCode, "0");

  const costPriceSale = saleEvent("event-cost-price-sale-001", "sale-cost-price-001", "report-p201-1110020", 1, 2000);
  const sold = await request("POST", "/api/sync", { events: [costPriceSale] }, ownerToken);
  assert.deepEqual(sold.body.synced, [costPriceSale.eventId]);
  assert.equal(sold.body.stocks["report-p201-1110020"], 13);
});

test("startup fills zero prices on previously imported rows from their cost", async () => {
  const imported = globalThis.TORQUEDESK_IMPORT_PRODUCTS.find(product => product.sku === "1110020");
  const legacyPath = join(temporaryDirectory, "legacy.sqlite3");
  initializeDatabase(legacyPath, OWNER_PASSWORD, [{ ...imported, price: 0 }]);
  initializeDatabase(legacyPath, OWNER_PASSWORD, [imported]);
  const db = new DatabaseSync(legacyPath);
  try {
    const row = db.prepare("SELECT cost,price FROM products WHERE sku=?").get(imported.sku);
    assert.equal(row.price, row.cost);
  } finally {
    db.close();
  }
});

test("barcode and QR values sync to parts and duplicate codes are rejected", async () => {
  const firstProduct = "report-p201-1110020";
  const codeUpdate = {
    eventId: "event-code-assign-0001",
    type: "product.barcode.update",
    payload: { id: firstProduct, barcode: "QR-PART-1110020" }
  };
  const saved = await request("POST", "/api/sync", { events: [codeUpdate] }, ownerToken);
  assert.deepEqual(saved.body.synced, [codeUpdate.eventId]);
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.products.find(product => product.id === firstProduct).barcode, "QR-PART-1110020");

  const duplicate = {
    eventId: "event-code-duplicate-0001",
    type: "product.barcode.update",
    payload: { id: "report-p201-k160240", barcode: "qr-part-1110020" }
  };
  const rejected = await request("POST", "/api/sync", { events: [duplicate] }, ownerToken);
  assert.equal(rejected.body.rejected[0].error, "That barcode or QR value is already assigned to another part.");
  assert.equal(rejected.body.synced.length, 0);
});

test("new unpriced parts cannot be sold; setting a price enables POS sync", async () => {
  const productId = "p-unpriced";
  const created = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-unpriced-product-0001",
      type: "product.create",
      payload: {
        id: productId, name: "Unpriced test part", sku: "TEST-UNPRICED", barcode: "",
        category: "Other", rack: "Z-01", stock: 2, minStock: 0, cost: 100, price: 0,
        taxCode: "", taxPercent: 0
      }
    }]
  }, ownerToken);
  assert.deepEqual(created.body.synced, ["event-unpriced-product-0001"]);
  const unpriced = saleEvent("event-unpriced-sale-0001", "sale-unpriced-0001", productId, 1, 0);
  const blocked = await request("POST", "/api/sync", { events: [unpriced] }, ownerToken);
  assert.equal(blocked.body.rejected[0].error, "Part does not have a selling price yet.");
  assert.equal(blocked.body.stocks[productId], 2);

  const priceUpdate = {
    eventId: "event-price-update-0001",
    type: "product.price.update",
    payload: { id: productId, price: 100 }
  };
  const updated = await request("POST", "/api/sync", { events: [priceUpdate] }, ownerToken);
  assert.deepEqual(updated.body.synced, [priceUpdate.eventId]);
  const sale = saleEvent("event-priced-sale-0001", "sale-priced-0001", productId, 1, 100);
  const sold = await request("POST", "/api/sync", { events: [sale] }, ownerToken);
  assert.deepEqual(sold.body.synced, [sale.eventId]);
  assert.equal(sold.body.stocks[productId], 1);
});

test("sale sync is idempotent and decrements stock once", async () => {
  const event = saleEvent("event-sync-0001", "sale-sync-0001");
  const first = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  const second = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  assert.deepEqual(first.body.synced, [event.eventId]);
  assert.deepEqual(second.body.synced, [event.eventId]);
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.products.find(product => product.id === "p1").stock, 16);
});

test("bank transfer is accepted for new sales and obsolete UPI/card methods are rejected", async () => {
  const product = {
    id: "p-bank-transfer-test", name: "Bank transfer test part", sku: "TEST-BANK-TRANSFER",
    barcode: "", category: "Other", rack: "B-99", stock: 2, minStock: 0,
    cost: 50, price: 100, taxCode: "", taxPercent: 0
  };
  const created = await request("POST", "/api/sync", {
    events: [{ eventId: "event-bank-product-001", type: "product.create", payload: product }]
  }, ownerToken);
  assert.deepEqual(created.body.synced, ["event-bank-product-001"]);

  const event = saleEvent("event-bank-sale-001", "sale-bank-sale-001", product.id, 1, product.price);
  event.payload.method = "Bank transfer";
  const sold = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  assert.deepEqual(sold.body.synced, [event.eventId]);
  const db = new DatabaseSync(join(temporaryDirectory, "test.sqlite3"));
  try {
    assert.equal(db.prepare("SELECT method FROM sales WHERE id=?").get(event.payload.id).method, "Bank transfer");
    assert.equal(db.prepare("SELECT method FROM sale_ledger WHERE sale_id=?").get(event.payload.id).method, "Bank transfer");
  } finally {
    db.close();
  }

  for (const method of ["UPI", "Card"]) {
    const obsoleteEvent = saleEvent("event-obsolete-" + method.toLowerCase(), "sale-obsolete-" + method.toLowerCase(), product.id, 1, product.price);
    obsoleteEvent.payload.method = method;
    const rejected = await request("POST", "/api/sync", { events: [obsoleteEvent] }, ownerToken);
    assert.match(rejected.body.rejected[0].error, /payment method is invalid/);
  }
});

test("sale sync rejects a client price that differs from the server catalog", async () => {
  const event = saleEvent("event-price-0001", "sale-price-0001", "p1", 1, 1);
  const response = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  assert.equal(response.body.rejected[0].error, "Part price changed; review the sale before syncing.");
  assert.equal(response.body.synced.length, 0);
  assert.equal(response.body.stocks.p1, 16);
});

test("offline oversell is accepted and reported for reconciliation", async () => {
  const event = saleEvent("event-conflict-0001", "sale-conflict-0001", "p6", 1, 185);
  const response = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  assert.deepEqual(response.body.synced, [event.eventId]);
  assert.equal(response.body.conflicts[0].available, 0);
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.conflicts.length, 1);
  assert.equal(bootstrap.body.products.find(product => product.id === "p6").stock, 0);
  const conflictId = response.body.conflicts[0].id;
  const resolvedEvent = {
    eventId: "event-resolve-0001",
    type: "stock.conflict.resolve",
    payload: { conflictId, physicalCount: 4 }
  };
  const resolved = await request("POST", "/api/sync", { events: [resolvedEvent] }, ownerToken);
  assert.deepEqual(resolved.body.synced, [resolvedEvent.eventId]);
  const afterResolution = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(afterResolution.body.conflicts.length, 0);
  assert.equal(afterResolution.body.products.find(product => product.id === "p6").stock, 4);
});

test("invalid events roll back without blocking valid events in the same batch", async () => {
  const invalid = saleEvent("event-invalid-0001", "sale-invalid-0001");
  invalid.payload.items[0].quantity = -1;
  const valid = saleEvent("event-valid-0001", "sale-valid-0001");
  const response = await request("POST", "/api/sync", { events: [invalid, valid] }, ownerToken);
  assert.deepEqual(response.body.synced, [valid.eventId]);
  assert.equal(response.body.rejected.length, 1);
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.products.find(product => product.id === "p1").stock, 14);
});

test("role permissions prevent a storekeeper from syncing counter sales", async () => {
  const create = await request("POST", "/api/users", {
    username: "stockroom",
    displayName: "Storekeeper",
    role: "storekeeper",
    password: "test-storekeeper-password-123"
  }, ownerToken);
  assert.equal(create.status, 201);
  const login = await request("POST", "/api/login", {
    username: "stockroom",
    password: "test-storekeeper-password-123"
  });
  const result = await request("POST", "/api/sync", {
    events: [saleEvent("event-store-0001", "sale-store-0001")]
  }, login.body.token);
  assert.equal(result.status, 200);
  assert.equal(result.body.synced.length, 0);
  assert.match(result.body.rejected[0].error, /role cannot sync/);
});

test("cashiers receive POS stock and prices without supplier cost fields", async () => {
  await request("POST", "/api/users", {
    username: "cashier-view",
    displayName: "Cashier View",
    role: "cashier",
    password: "test-cashier-password-123"
  }, ownerToken);
  const login = await request("POST", "/api/login", {
    username: "cashier-view",
    password: "test-cashier-password-123"
  });
  const bootstrap = await request("GET", "/api/bootstrap", undefined, login.body.token);
  const product = bootstrap.body.products.find(item => item.id === "p1");
  assert.equal(product.price, 520);
  assert.equal(Object.hasOwn(product, "cost"), false);
  assert.equal(Object.hasOwn(product, "rack"), false);
});

test("storekeepers can sync inventory creation and stock adjustments", async () => {
  const create = await request("POST", "/api/users", {
    username: "stockroom-2",
    displayName: "Storekeeper Two",
    role: "storekeeper",
    password: "test-storekeeper-password-456"
  }, ownerToken);
  const login = await request("POST", "/api/login", {
    username: "stockroom-2",
    password: "test-storekeeper-password-456"
  });
  const product = {
    id: "p-test-1",
    name: "Test part",
    sku: "TEST-PART-1",
    barcode: "",
    category: "Other",
    rack: "Z-01",
    stock: 3,
    minStock: 1,
    cost: 100,
    price: 150
  };
  const events = [
    { eventId: "event-product-0001", type: "product.create", payload: product },
    { eventId: "event-stock-0001", type: "stock.adjust", payload: { productId: "p-test-1", change: 2, reason: "Supplier delivery", note: "" } }
  ];
  const synced = await request("POST", "/api/sync", { events }, login.body.token);
  assert.deepEqual(synced.body.synced, events.map(event => event.eventId));
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.products.find(item => item.id === "p-test-1").stock, 5);
});

test("supervisors create jobs and assigned mechanics advance their status", async () => {
  await request("POST", "/api/users", {
    username: "service-supervisor",
    displayName: "Service Supervisor",
    role: "supervisor",
    password: "test-supervisor-password-123"
  }, ownerToken);
  const supervisor = await request("POST", "/api/login", {
    username: "service-supervisor",
    password: "test-supervisor-password-123"
  });
  const supervisorBootstrap = await request("GET", "/api/bootstrap", undefined, supervisor.body.token);
  const supervisorProduct = supervisorBootstrap.body.products.find(product => product.id === "p1");
  assert.ok(supervisorProduct);
  assert.equal(Object.hasOwn(supervisorProduct, "cost"), false);
  assert.equal(typeof supervisorProduct.barcode, "string");
  assert.equal(supervisorBootstrap.body.sales.length, 0);
  const job = {
    id: "J-test-0001",
    customer: "Test Customer",
    phone: "9000000000",
    vehicle: "TVS Test",
    registration: "TN00ZZ0000",
    concern: "Periodic service",
    mechanic: "Mechanic One",
    supervisor: "T.K.D.Saman Sirimanna",
    estimate: 750,
    createdAt: Date.now(),
    dueAt: Date.now() + 86400000
  };
  const invalidPhone = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-job-create-invalid-phone",
      type: "job.create",
      payload: { ...job, id: "J-invalid-phone", phone: "call-me" }
    }]
  }, supervisor.body.token);
  assert.equal(invalidPhone.body.rejected.length, 1);
  assert.match(invalidPhone.body.rejected[0].error, /phone number is invalid/);

  const created = await request("POST", "/api/sync", {
    events: [{ eventId: "event-job-create-01", type: "job.create", payload: job }]
  }, supervisor.body.token);
  assert.deepEqual(created.body.synced, ["event-job-create-01"]);

  await request("POST", "/api/users", {
    username: "mechanic-one",
    displayName: "Mechanic One",
    role: "mechanic",
    password: "test-mechanic-password-123"
  }, ownerToken);
  const mechanic = await request("POST", "/api/login", {
    username: "mechanic-one",
    password: "test-mechanic-password-123"
  });
  const advanced = await request("POST", "/api/sync", {
    events: [{ eventId: "event-job-status-01", type: "job.status", payload: { id: job.id, status: "In Progress" } }]
  }, mechanic.body.token);
  assert.deepEqual(advanced.body.synced, ["event-job-status-01"]);

  const unauthorizedAssignment = await request("POST", "/api/sync", {
    events: [{ eventId: "event-job-mechanic-denied", type: "job.mechanic", payload: { id: job.id, mechanic: "Mechanic Two" } }]
  }, mechanic.body.token);
  assert.equal(unauthorizedAssignment.body.rejected.length, 1);

  const assignment = await request("POST", "/api/sync", {
    events: [{ eventId: "event-job-mechanic-01", type: "job.mechanic", payload: { id: job.id, mechanic: "Mechanic Two" } }]
  }, supervisor.body.token);
  assert.deepEqual(assignment.body.synced, ["event-job-mechanic-01"]);

  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.jobs[0].status, "In Progress");
  assert.equal(bootstrap.body.jobs[0].mechanic, "Mechanic Two");
  assert.equal(bootstrap.body.jobs[0].supervisor, job.supervisor);
  assert.equal(supervisorBootstrap.body.jobs.length, 0);
});

test("service menu prices calculate and persist itemized job estimates", async () => {
  const unauthenticated = await request("GET", "/api/service-items");
  assert.equal(unauthenticated.status, 401);

  const initialMenu = await request("GET", "/api/service-items", undefined, ownerToken);
  assert.equal(initialMenu.status, 200);
  const periodicService = initialMenu.body.items.find(item => item.id === "service-periodic");
  assert.equal(periodicService.unitPrice, null);

  const savedMenu = await request("POST", "/api/service-items", {
    items: [{ id: periodicService.id, name: periodicService.name, unitPrice: 2750 }],
    newItem: { name: "Custom service check", unitPrice: 900 }
  }, ownerToken);
  assert.equal(savedMenu.status, 200);
  const pricedItem = savedMenu.body.items.find(item => item.id === periodicService.id);
  assert.equal(pricedItem.unitPrice, 2750);
  const bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.serviceItems.find(item => item.id === pricedItem.id).unitPrice, 2750);
  const unpricedConcern = initialMenu.body.items.find(item => item.unitPrice == null);
  assert.ok(unpricedConcern);

  const concernOnlyJob = {
    id: "J-unpriced-concern-01",
    customer: "Concern-only Customer",
    phone: "0771112222",
    vehicle: "TVS Jupiter",
    registration: "WP CON 1234",
    concern: unpricedConcern.name,
    mechanic: "Mechanic One",
    estimate: 0,
    estimateItems: [],
    createdAt: Date.now(),
    dueAt: Date.now() + 86400000
  };
  const concernOnlyCreated = await request("POST", "/api/sync", {
    events: [{ eventId: "event-unpriced-concern-01", type: "job.create", payload: concernOnlyJob }]
  }, ownerToken);
  assert.deepEqual(concernOnlyCreated.body.synced, ["event-unpriced-concern-01"]);
  const concernOnlySaved = (await request("GET", "/api/bootstrap", undefined, ownerToken)).body.jobs
    .find(item => item.id === concernOnlyJob.id);
  assert.equal(concernOnlySaved.concern, unpricedConcern.name);
  assert.equal(concernOnlySaved.estimate, 0);

  const job = {
    id: "J-priced-estimate-01",
    customer: "Estimate Customer",
    phone: "0771112222",
    vehicle: "TVS Apache RTR",
    registration: "WP EST 1234",
    concern: "Periodic service — requested brake check",
    mechanic: "Mechanic One",
    estimate: 5500,
    estimateItems: [{
      serviceItemId: pricedItem.id,
      name: pricedItem.name,
      quantity: 2,
      unitPrice: pricedItem.unitPrice
    }],
    createdAt: Date.now(),
    dueAt: Date.now() + 86400000
  };
  const created = await request("POST", "/api/sync", {
    events: [{ eventId: "event-priced-estimate-01", type: "job.create", payload: job }]
  }, ownerToken);
  assert.deepEqual(created.body.synced, ["event-priced-estimate-01"]);

  const savedJob = (await request("GET", "/api/bootstrap", undefined, ownerToken)).body.jobs
    .find(item => item.id === job.id);
  assert.equal(savedJob.estimate, 5500);
  assert.deepEqual(savedJob.estimateItems, [{
    jobId: job.id,
    serviceItemId: pricedItem.id,
    name: pricedItem.name,
    quantity: 2,
    unitPrice: 2750
  }]);

  const invalidTotal = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-priced-estimate-bad",
      type: "job.create",
      payload: { ...job, id: "J-priced-estimate-bad", estimate: 5499 }
    }]
  }, ownerToken);
  assert.equal(invalidTotal.body.rejected.length, 1);
  assert.match(invalidTotal.body.rejected[0].error, /does not match/);
});

test("job cards can be edited and soft-deleted with owner-visible actor and time audit", async () => {
  const supervisorCreated = await request("POST", "/api/users", {
    username: "audit-job-supervisor",
    displayName: "Audit Job Supervisor",
    role: "supervisor",
    password: "audit-job-supervisor-password"
  }, ownerToken);
  assert.equal(supervisorCreated.status, 201);
  const supervisorLogin = await request("POST", "/api/login", {
    username: "audit-job-supervisor",
    password: "audit-job-supervisor-password"
  });
  const supervisorToken = supervisorLogin.body.token;

  const menu = await request("POST", "/api/service-items", {
    items: [],
    newItem: { name: "Audit job estimate item", unitPrice: 1250 }
  }, ownerToken);
  assert.equal(menu.status, 200);
  const estimateItem = menu.body.items.find(item => item.name === "Audit job estimate item");
  const job = {
    id: "J-audit-edit-delete-01",
    customer: "Original Job Customer",
    phone: "0771234567",
    vehicle: "TVS Apache",
    registration: "WP AUD 1001",
    concern: "Original concern",
    mechanic: "Mechanic One",
    supervisor: "Original Supervisor",
    status: "Pending",
    estimate: 0,
    estimateItems: [],
    createdAt: Date.now(),
    dueAt: Date.now() + 86400000
  };
  const created = await request("POST", "/api/sync", {
    events: [{ eventId: "event-audit-job-create-01", type: "job.create", payload: job }]
  }, ownerToken);
  assert.deepEqual(created.body.synced, ["event-audit-job-create-01"]);

  const update = await request("POST", "/api/service/jobs/" + job.id + "/edit", {
    customer: "Updated Job Customer",
    phone: "0777654321",
    vehicle: "TVS Apache RTR",
    registration: "WP AUD 1002",
    concern: "Service and brake check",
    mechanic: "Mechanic Two",
    supervisor: "Audit Job Supervisor",
    odometerKm: 15000,
    dueAt: Date.now() + 2 * 86400000,
    estimateItems: [{
      serviceItemId: estimateItem.id,
      name: estimateItem.name,
      quantity: 2,
      unitPrice: estimateItem.unitPrice
    }]
  }, supervisorToken);
  assert.equal(update.status, 200);
  assert.equal(update.body.estimate, 2500);
  const editedJob = (await request("GET", "/api/bootstrap", undefined, ownerToken)).body.jobs
    .find(item => item.id === job.id);
  assert.equal(editedJob.customer, "Updated Job Customer");
  assert.equal(editedJob.mechanic, "Mechanic Two");
  assert.equal(editedJob.estimate, 2500);
  assert.equal(editedJob.estimateItems.length, 1);

  const supervisorAudit = await request("GET", "/api/audit-log", undefined, supervisorToken);
  assert.equal(supervisorAudit.status, 403);
  const updateAudit = await request("GET", "/api/audit-log?search=job.updated", undefined, ownerToken);
  assert.equal(updateAudit.status, 200);
  const updateRecord = updateAudit.body.records.find(record => record.entityId === job.id);
  assert.ok(updateRecord);
  assert.equal(updateRecord.actorName, "Audit Job Supervisor");
  assert.equal(updateRecord.actorUsername, "audit-job-supervisor");
  assert.equal(updateRecord.actorRole, "supervisor");
  assert.equal(Number.isSafeInteger(updateRecord.createdAt), true);
  assert.equal(updateRecord.details.before.customer, job.customer);
  assert.equal(updateRecord.details.after.customer, "Updated Job Customer");

  const deleted = await request("DELETE", "/api/service/jobs/" + job.id, undefined, supervisorToken);
  assert.equal(deleted.status, 200);
  const activeJob = (await request("GET", "/api/bootstrap", undefined, ownerToken)).body.jobs
    .find(item => item.id === job.id);
  assert.equal(activeJob, undefined);
  const audit = await request("GET", "/api/audit-log?search=job.deleted", undefined, ownerToken);
  const deleteRecord = audit.body.records.find(record => record.entityId === job.id);
  assert.ok(deleteRecord);
  assert.equal(deleteRecord.actorName, "Audit Job Supervisor");
  assert.equal(deleteRecord.createdAt, deleted.body.deletedAt);

  const db = new DatabaseSync(join(temporaryDirectory, "test.sqlite3"));
  try {
    const archived = db.prepare("SELECT deleted_at AS deletedAt,deleted_by AS deletedBy FROM jobs WHERE id=?").get(job.id);
    assert.equal(archived.deletedAt, deleted.body.deletedAt);
    assert.equal(archived.deletedBy, supervisorCreated.body.id);
  } finally {
    db.close();
  }
});

test("vehicle history tracks mileage, claims, consented reminders and job photos", async () => {
  const job = {
    id: "J-service-history-01",
    customer: "History Customer",
    phone: "0771234567",
    vehicle: "TVS Apache RTR",
    registration: "WP ABC 1234",
    concern: "Periodic service",
    mechanic: "Mechanic One",
    estimate: 2400,
    odometerKm: 12500,
    createdAt: Date.now(),
    dueAt: Date.now() + 86400000
  };
  const created = await request("POST", "/api/sync", {
    events: [{ eventId: "event-service-history-01", type: "job.create", payload: job }]
  }, ownerToken);
  assert.deepEqual(created.body.synced, ["event-service-history-01"]);

  let history = await request("GET", "/api/service?registration=WP%20ABC%201234", undefined, ownerToken);
  assert.equal(history.status, 200);
  assert.equal(history.body.vehicles[0].registration, "WP ABC 1234");
  assert.equal(history.body.vehicles[0].currentMileage, 12500);
  assert.equal(history.body.jobs[0].odometerKm, 12500);

  const claim = await request("POST", "/api/service/claims", {
    jobId: job.id, claimType: "Free service", claimReference: "TVS-FS-001", amount: 2400, notes: "First free service"
  }, ownerToken);
  assert.equal(claim.status, 201);
  const claimStatus = await request("POST", "/api/service/claims/" + claim.body.id + "/status", {
    status: "Submitted"
  }, ownerToken);
  assert.equal(claimStatus.status, 200);

  const reminder = await request("POST", "/api/service/reminders", {
    registration: job.registration,
    customer: job.customer,
    phone: job.phone,
    dueMileage: 18000,
    consent: true,
    notes: "Contact when due"
  }, ownerToken);
  assert.equal(reminder.status, 201);
  const handled = await request("POST", "/api/service/reminders/" + reminder.body.id + "/status", {
    status: "Completed"
  }, ownerToken);
  assert.equal(handled.status, 200);

  const photo = await request("POST", "/api/service/jobs/" + job.id + "/photos", {
    fileName: "vehicle.jpg",
    dataUrl: "data:image/jpeg;base64,AQID",
    caption: "Vehicle at check-in"
  }, ownerToken);
  assert.equal(photo.status, 201);
  const photos = await request("GET", "/api/service/jobs/" + job.id + "/photos", undefined, ownerToken);
  assert.equal(photos.body.photos.length, 1);
  assert.equal(photos.body.photos[0].dataUrl, "data:image/jpeg;base64,AQID");

  const completed = await request("POST", "/api/sync", {
    events: [
      { eventId: "event-service-progress-01", type: "job.status", payload: { id: job.id, status: "In Progress" } },
      { eventId: "event-service-complete-01", type: "job.status", payload: { id: job.id, status: "Completed" } }
    ]
  }, ownerToken);
  assert.deepEqual(completed.body.synced, ["event-service-progress-01"]);
  assert.equal(completed.body.rejected.length, 1);
  assert.match(completed.body.rejected[0].error, /Job status update is invalid/);
  history = await request("GET", "/api/service?registration=WP%20ABC%201234", undefined, ownerToken);
  assert.equal(history.body.claims[0].status, "Submitted");
  assert.equal(history.body.reminders[0].consent, 1);
  assert.equal(history.body.reminders[0].status, "Completed");
  assert.equal(history.body.jobs[0].photoCount, 1);
  assert.equal(history.body.jobs[0].status, "In Progress");
});

test("service billing issues stock once, invoices final charges and records payments", async () => {
  const product = {
    id: "p-service-bill-01", name: "Service bill test filter", sku: "TEST-SERVICE-FILTER",
    barcode: "", category: "TVS Genuine", rack: "A-10", stock: 5, minStock: 0,
    cost: 100, price: 100, taxCode: "", taxPercent: 0
  };
  const createdProduct = await request("POST", "/api/sync", {
    events: [{ eventId: "event-service-product-001", type: "product.create", payload: product }]
  }, ownerToken);
  assert.deepEqual(createdProduct.body.synced, ["event-service-product-001"]);
  const settings = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-service-product-settings-001",
      type: "product.price.update",
      payload: { id: product.id, price: 250, minStock: 2 }
    }]
  }, ownerToken);
  assert.deepEqual(settings.body.synced, ["event-service-product-settings-001"]);
  const savedProduct = (await request("GET", "/api/bootstrap", undefined, ownerToken)).body.products
    .find(item => item.id === product.id);
  assert.equal(savedProduct.price, 250);
  assert.equal(savedProduct.minStock, 2);

  const supervisorCreated = await request("POST", "/api/users", {
    username: "service-billing-supervisor",
    displayName: "Service Billing Supervisor",
    role: "supervisor",
    password: "test-service-supervisor-password"
  }, ownerToken);
  assert.equal(supervisorCreated.status, 201);
  const supervisor = await request("POST", "/api/login", {
    username: "service-billing-supervisor",
    password: "test-service-supervisor-password"
  });
  const supervisorBootstrap = await request("GET", "/api/bootstrap", undefined, supervisor.body.token);
  const supervisorProduct = supervisorBootstrap.body.products.find(item => item.id === product.id);
  assert.equal(supervisorProduct.stock, 5);
  assert.equal(supervisorProduct.price, 250);
  assert.equal(Object.hasOwn(supervisorProduct, "cost"), false);

  const job = {
    id: "J-service-invoice-01",
    customer: "Service Invoice Customer",
    phone: "0771234567",
    vehicle: "TVS Apache RTR",
    registration: "WP INV 1234",
    concern: "Periodic service",
    mechanic: "Service Mechanic",
    status: "Pending",
    estimate: 800,
    estimateItems: [],
    createdAt: Date.now(),
    dueAt: Date.now() + 86400000
  };
  const createdJob = await request("POST", "/api/sync", {
    events: [{ eventId: "event-service-invoice-job-01", type: "job.create", payload: job }]
  }, ownerToken);
  assert.deepEqual(createdJob.body.synced, ["event-service-invoice-job-01"]);
  const startedJob = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-service-invoice-start-01",
      type: "job.status",
      payload: { id: job.id, status: "In Progress" }
    }]
  }, ownerToken);
  assert.deepEqual(startedJob.body.synced, ["event-service-invoice-start-01"]);

  const issueBody = {
    batchId: "service-issue-batch-0001",
    items: [{ productId: product.id, quantity: 2 }]
  };
  const issued = await request("POST", "/api/service/jobs/" + job.id + "/parts", issueBody, supervisor.body.token);
  assert.equal(issued.status, 201);
  const duplicateIssue = await request("POST", "/api/service/jobs/" + job.id + "/parts", issueBody, supervisor.body.token);
  assert.equal(duplicateIssue.status, 200);
  assert.equal(duplicateIssue.body.duplicate, true);
  const overIssue = await request("POST", "/api/service/jobs/" + job.id + "/parts", {
    batchId: "service-issue-batch-0002",
    items: [{ productId: product.id, quantity: 4 }]
  }, supervisor.body.token);
  assert.equal(overIssue.status, 400);
  let bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(bootstrap.body.products.find(item => item.id === product.id).stock, 3);
  assert.equal(bootstrap.body.jobs.find(item => item.id === job.id).issuedParts[0].quantity, 2);
  const deleteIssuedJob = await request("DELETE", "/api/service/jobs/" + job.id, undefined, supervisor.body.token);
  assert.equal(deleteIssuedJob.status, 409);

  const invoice = await request("POST", "/api/service/jobs/" + job.id + "/invoice", {
    labourTotal: 800,
    paymentAmount: 500,
    method: "Cash",
    note: "Deposit"
  }, ownerToken);
  assert.equal(invoice.status, 201);
  assert.equal(invoice.body.total, 1300);
  const duplicateInvoice = await request("POST", "/api/service/jobs/" + job.id + "/invoice", {
    labourTotal: 800, paymentAmount: 500, method: "Cash"
  }, ownerToken);
  assert.equal(duplicateInvoice.status, 409);
  const issueAfterInvoice = await request("POST", "/api/service/jobs/" + job.id + "/parts", {
    batchId: "service-issue-batch-0003",
    items: [{ productId: product.id, quantity: 1 }]
  }, supervisor.body.token);
  assert.equal(issueAfterInvoice.status, 409);
  const editAfterInvoice = await request("POST", "/api/service/jobs/" + job.id + "/edit", {
    customer: job.customer,
    phone: job.phone,
    vehicle: job.vehicle,
    registration: job.registration,
    concern: job.concern,
    mechanic: job.mechanic,
    supervisor: "Service Supervisor",
    odometerKm: 0,
    dueAt: job.dueAt,
    estimateItems: []
  }, ownerToken);
  assert.equal(editAfterInvoice.status, 409);
  const deleteInvoicedJob = await request("DELETE", "/api/service/jobs/" + job.id, undefined, ownerToken);
  assert.equal(deleteInvoicedJob.status, 409);
  const mechanicAfterInvoice = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-service-invoice-mechanic-01",
      type: "job.mechanic",
      payload: { id: job.id, mechanic: "Another Mechanic" }
    }]
  }, ownerToken);
  assert.equal(mechanicAfterInvoice.status, 200);
  assert.deepEqual(mechanicAfterInvoice.body.synced, []);
  assert.match(mechanicAfterInvoice.body.rejected[0].error, /cannot be changed after the job is completed or invoiced/);
  bootstrap = await request("GET", "/api/bootstrap", undefined, ownerToken);
  const savedJob = bootstrap.body.jobs.find(item => item.id === job.id);
  assert.equal(savedJob.status, "Completed");
  assert.equal(savedJob.invoice.total, 1300);
  assert.equal(savedJob.invoice.balanceDue, 800);

  const cashierCreated = await request("POST", "/api/users", {
    username: "service-billing-cashier",
    displayName: "Service Billing Cashier",
    role: "cashier",
    password: "test-service-cashier-password"
  }, ownerToken);
  assert.equal(cashierCreated.status, 201);
  const cashier = await request("POST", "/api/login", {
    username: "service-billing-cashier",
    password: "test-service-cashier-password"
  });
  const laterPayment = await request("POST", "/api/service/invoices/" + invoice.body.id + "/payments", {
    amount: 800, method: "Bank transfer", note: "Balance"
  }, cashier.body.token);
  assert.equal(laterPayment.status, 201);
  let billing = await request("GET", "/api/billing", undefined, ownerToken);
  const savedInvoice = billing.body.serviceInvoices.find(item => item.id === invoice.body.id);
  assert.equal(savedInvoice.total, 1300);
  assert.equal(savedInvoice.paidAmount, 1300);
  assert.equal(savedInvoice.balanceDue, 0);
  assert.equal(savedInvoice.items.find(item => item.itemType === "part").unitCost, 100);
  assert.ok(billing.body.cashSummary.sales >= 500);

  const cashierBilling = await request("GET", "/api/billing", undefined, cashier.body.token);
  const cashierInvoice = cashierBilling.body.serviceInvoices.find(item => item.id === invoice.body.id);
  assert.equal(Object.hasOwn(cashierInvoice.items[0], "unitCost"), false);

  const businessDate = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  const report = await request("GET", "/api/reports?from=" + businessDate + "&to=" + businessDate, undefined, ownerToken);
  assert.equal(report.body.summary.serviceRevenue, 1300);
  assert.equal(report.body.summary.servicePartCost, 200);
  assert.equal(report.body.summary.serviceGrossProfit, 1100);
  assert.equal(report.body.summary.servicePaymentsCollected, 1300);
  assert.equal(report.body.technicians.find(item => item.mechanic === "Service Mechanic").invoicedTotal, 1300);
  assert.ok(report.body.stockMovements.some(item => item.referenceId === issueBody.batchId && item.quantity === -2));
});

test("billing tracks part payments, refunds, restocking and cash closing", async () => {
  const event = saleEvent("event-part-payment-0001", "sale-part-payment-0001", "p1", 2, 520);
  event.payload.date = Date.now();
  event.payload.paymentAmount = 200;
  const created = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  assert.deepEqual(created.body.synced, [event.eventId]);

  let billing = await request("GET", "/api/billing", undefined, ownerToken);
  let sale = billing.body.sales.find(item => item.id === event.payload.id);
  assert.equal(sale.netPaid, 200);
  assert.equal(sale.balanceDue, 840);

  const firstPayment = await request("POST", "/api/sales/" + sale.id + "/payments", {
    amount: 400, method: "Bank transfer", note: "Part payment"
  }, ownerToken);
  assert.equal(firstPayment.status, 201);
  const finalPayment = await request("POST", "/api/sales/" + sale.id + "/payments", {
    amount: 440, method: "Cash"
  }, ownerToken);
  assert.equal(finalPayment.status, 201);
  const overpayment = await request("POST", "/api/sales/" + sale.id + "/payments", {
    amount: 1, method: "Cash"
  }, ownerToken);
  assert.equal(overpayment.status, 400);

  const returned = await request("POST", "/api/sales/" + sale.id + "/returns", {
    reason: "Customer returned an unopened unit",
    method: "Cash",
    restock: true,
    items: [{ productId: "p1", quantity: 1 }]
  }, ownerToken);
  assert.equal(returned.status, 201);
  assert.equal(returned.body.refundAmount, 520);
  const duplicateReturn = await request("POST", "/api/sales/" + sale.id + "/returns", {
    reason: "Exceeds sold quantity",
    method: "Cash",
    restock: true,
    items: [{ productId: "p1", quantity: 2 }]
  }, ownerToken);
  assert.equal(duplicateReturn.status, 400);

  billing = await request("GET", "/api/billing", undefined, ownerToken);
  sale = billing.body.sales.find(item => item.id === event.payload.id);
  assert.equal(sale.netPaid, 520);
  assert.equal(sale.balanceDue, 0);
  assert.equal(sale.items[0].returnableQuantity, 1);

  const businessDate = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  const closed = await request("POST", "/api/cash-closes", {
    businessDate, openingFloat: 1000, countedCash: 1100, note: "Test close"
  }, ownerToken);
  assert.equal(closed.status, 201);
  assert.equal(closed.body.expectedCash, 1620);
  assert.equal(closed.body.variance, -520);
  const repeatedClose = await request("POST", "/api/cash-closes", {
    businessDate, openingFloat: 1000, countedCash: 1100
  }, ownerToken);
  assert.equal(repeatedClose.status, 409);
});

test("billing search finds bills older than the latest 200", async () => {
  const db = new DatabaseSync(join(temporaryDirectory, "test.sqlite3"));
  try {
    const userId = db.prepare("SELECT id FROM users WHERE username='owner'").get().id;
    const insertSale = db.prepare("INSERT INTO sales (id,customer,total,method,sold_at,user_id) VALUES (?,?,?,?,?,?)");
    const insertItem = db.prepare("INSERT INTO sale_items (sale_id,product_id,quantity,unit_price,unit_cost) VALUES (?,?,?,?,?)");
    for (let index = 0; index < 205; index++) {
      const id = "archive-sale-" + String(index).padStart(4, "0");
      insertSale.run(id, "Archive customer", 520, "Cash", index + 1, userId);
      insertItem.run(id, "p1", 1, 520, 410);
    }
  } finally {
    db.close();
  }

  const recent = await request("GET", "/api/billing", undefined, ownerToken);
  assert.equal(recent.body.sales.some(sale => sale.id === "archive-sale-0000"), false);
  const historical = await request("GET", "/api/billing?search=archive-sale-0000", undefined, ownerToken);
  assert.equal(historical.status, 200);
  assert.equal(historical.body.sales.length, 1);
  assert.equal(historical.body.sales[0].customer, "Archive customer");
  assert.equal(historical.body.sales[0].items[0].productName, "Engine Oil 10W30");
});

test("owner tax settings apply to POS returns and service invoices with saved snapshots", async () => {
  const initialSettings = await request("GET", "/api/bootstrap", undefined, ownerToken);
  assert.equal(initialSettings.body.taxSettings.mode, "disabled");

  const productTax = await request("POST", "/api/products/p1/tax", {
    taxCode: "TEST18", taxPercent: 18
  }, ownerToken);
  assert.equal(productTax.status, 200);

  const cashierCreated = await request("POST", "/api/users", {
    username: "tax-test-cashier",
    displayName: "Tax Test Cashier",
    role: "cashier",
    password: "test-tax-cashier-password"
  }, ownerToken);
  assert.equal(cashierCreated.status, 201);
  const cashierLogin = await request("POST", "/api/login", {
    username: "tax-test-cashier",
    password: "test-tax-cashier-password"
  });
  const forbiddenSettings = await request("POST", "/api/tax-settings", {
    mode: "inclusive", labourTaxPercent: 10
  }, cashierLogin.body.token);
  assert.equal(forbiddenSettings.status, 403);

  const inclusiveSettings = await request("POST", "/api/tax-settings", {
    mode: "inclusive", labourTaxPercent: 10
  }, ownerToken);
  assert.equal(inclusiveSettings.body.mode, "inclusive");
  const inclusiveSale = saleEvent("event-tax-inclusive-001", "sale-tax-inclusive-001", "p1", 1, 520);
  inclusiveSale.payload.date = Date.now();
  inclusiveSale.payload.taxMode = "inclusive";
  const savedSale = await request("POST", "/api/sync", { events: [inclusiveSale] }, ownerToken);
  assert.deepEqual(savedSale.body.synced, [inclusiveSale.eventId]);
  const billing = await request("GET", "/api/billing?search=sale-tax-inclusive-001", undefined, ownerToken);
  const sale = billing.body.sales[0];
  assert.equal(sale.total, 520);
  assert.equal(sale.subtotal, 441);
  assert.equal(sale.taxTotal, 79);
  assert.equal(sale.taxMode, "inclusive");
  assert.equal(sale.items[0].taxAmount, 79);
  const returned = await request("POST", "/api/sales/" + sale.id + "/returns", {
    reason: "Tax test return", method: "Cash", restock: true,
    items: [{ productId: "p1", quantity: 1 }]
  }, ownerToken);
  assert.equal(returned.status, 201);
  assert.equal(returned.body.total, 520);
  const db = new DatabaseSync(join(temporaryDirectory, "test.sqlite3"));
  try {
    assert.equal(db.prepare("SELECT tax_amount AS taxAmount FROM sale_return_items WHERE return_id=?")
      .get(returned.body.id).taxAmount, 79);
  } finally {
    db.close();
  }

  const exclusiveSettings = await request("POST", "/api/tax-settings", {
    mode: "exclusive", labourTaxPercent: 10
  }, ownerToken);
  assert.equal(exclusiveSettings.body.mode, "exclusive");
  const exclusiveSale = saleEvent("event-tax-exclusive-001", "sale-tax-exclusive-001", "p1", 1, 520);
  exclusiveSale.payload.date = Date.now();
  exclusiveSale.payload.taxMode = "exclusive";
  exclusiveSale.payload.total = 614;
  const exclusiveSaved = await request("POST", "/api/sync", { events: [exclusiveSale] }, ownerToken);
  assert.deepEqual(exclusiveSaved.body.synced, [exclusiveSale.eventId]);

  const serviceProduct = {
    id: "p-service-tax", name: "Tax Test Filter", sku: "TEST-SERVICE-TAX",
    barcode: "", category: "TVS Genuine", rack: "A-99", stock: 2, minStock: 0,
    cost: 50, price: 100, taxCode: "", taxPercent: 10
  };
  const createdProduct = await request("POST", "/api/sync", {
    events: [{ eventId: "event-service-tax-product", type: "product.create", payload: serviceProduct }]
  }, ownerToken);
  assert.deepEqual(createdProduct.body.synced, ["event-service-tax-product"]);
  const job = {
    id: "J-service-tax-01", customer: "Tax Customer", phone: "0770000000",
    vehicle: "TVS Test", registration: "WP TAX 001", concern: "Tax calculation test",
    mechanic: "Tax Mechanic", status: "Pending", estimate: 1000, estimateItems: [],
    createdAt: Date.now(), dueAt: Date.now() + 86400000
  };
  const createdJob = await request("POST", "/api/sync", {
    events: [{ eventId: "event-service-tax-job", type: "job.create", payload: job }]
  }, ownerToken);
  assert.deepEqual(createdJob.body.synced, ["event-service-tax-job"]);
  const startedJob = await request("POST", "/api/sync", {
    events: [{ eventId: "event-service-tax-start", type: "job.status", payload: { id: job.id, status: "In Progress" } }]
  }, ownerToken);
  assert.deepEqual(startedJob.body.synced, ["event-service-tax-start"]);
  const issued = await request("POST", "/api/service/jobs/" + job.id + "/parts", {
    batchId: "service-tax-issue-batch", items: [{ productId: serviceProduct.id, quantity: 1 }]
  }, ownerToken);
  assert.equal(issued.status, 201);
  const invoice = await request("POST", "/api/service/jobs/" + job.id + "/invoice", {
    labourTotal: 1000, paymentAmount: 0, method: "Cash"
  }, ownerToken);
  assert.equal(invoice.status, 201);
  assert.equal(invoice.body.subtotal, 1100);
  assert.equal(invoice.body.taxTotal, 110);
  assert.equal(invoice.body.total, 1210);
  const savedJob = (await request("GET", "/api/bootstrap", undefined, ownerToken)).body.jobs
    .find(item => item.id === job.id);
  assert.equal(savedJob.invoice.taxMode, "exclusive");
  assert.equal(savedJob.invoice.items.find(item => item.itemType === "part").taxPercent, 10);

  await request("POST", "/api/tax-settings", { mode: "disabled", labourTaxPercent: 0 }, ownerToken);
  await request("POST", "/api/products/p1/tax", { taxCode: "", taxPercent: 0 }, ownerToken);
});

test("owner reports compute net POS profit and cashier billing hides costs", async () => {
  const businessDate = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  const invalidDate = await request("GET", "/api/reports?from=2026-02-30&to=2026-03-01", undefined, ownerToken);
  assert.equal(invalidDate.status, 400);
  const report = await request("GET", "/api/reports?from=" + businessDate + "&to=" + businessDate, undefined, ownerToken);
  assert.equal(report.status, 200);
  assert.equal(report.body.summary.grossSales, 2174);
  assert.equal(report.body.summary.customerReturns, 1040);
  assert.equal(report.body.summary.taxCollected, 204);
  assert.equal(report.body.summary.netRevenue, 1040);
  assert.equal(report.body.summary.costOfGoodsSold, 820);
  assert.equal(report.body.summary.grossProfit, 220);
  assert.equal(report.body.summary.completedServiceJobs, 2);
  assert.equal(report.body.summary.completedServiceEstimate, 1800);
  assert.equal(report.body.summary.serviceRevenue, 2400);
  assert.equal(report.body.summary.servicePartCost, 250);
  assert.equal(report.body.summary.serviceGrossProfit, 2150);
  assert.ok(report.body.stockMovements.some(item => item.movementType === "sale return" && item.quantity === 1));

  const cashier = await request("POST", "/api/login", {
    username: "cashier-view", password: "test-cashier-password-123"
  });
  const billing = await request("GET", "/api/billing", undefined, cashier.body.token);
  assert.equal(billing.status, 200);
  const sale = billing.body.sales.find(item => item.id === "sale-part-payment-0001");
  assert.equal(Object.hasOwn(sale.items[0], "unitCost"), false);
  const forbidden = await request("GET", "/api/reports?from=" + businessDate + "&to=" + businessDate, undefined, cashier.body.token);
  assert.equal(forbidden.status, 403);
});

test("purchasing records supplier balances, partial receipts, returns and preserves retail prices", async () => {
  const before = await request("GET", "/api/bootstrap", undefined, ownerToken);
  const initialStock = before.body.products.find(item => item.id === "p1").stock;
  const supplierResult = await request("POST", "/api/suppliers", {
    name: "Test Parts Supplier",
    contactName: "Supplier Contact",
    phone: "0770000000",
    openingBalance: 1000
  }, ownerToken);
  assert.equal(supplierResult.status, 201);
  const supplierId = supplierResult.body.supplier.id;

  const orderResult = await request("POST", "/api/purchase-orders", {
    supplierId,
    notes: "Monthly restock",
    items: [{ productId: "p1", quantity: 4, unitCost: 525 }]
  }, ownerToken);
  assert.equal(orderResult.status, 201);
  const orderId = orderResult.body.id;
  let purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  assert.equal(purchasing.status, 200);
  const purchaseItemId = purchasing.body.orders[0].items[0].id;

  const firstReceipt = await request("POST", "/api/purchase-orders/" + orderId + "/receive", {
    reference: "INV-001",
    items: [{ purchaseItemId, quantity: 2 }]
  }, ownerToken);
  assert.equal(firstReceipt.status, 201);
  purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  assert.equal(purchasing.body.orders[0].status, "Partially Received");
  assert.equal(purchasing.body.suppliers[0].balance, 2050);

  const payment = await request("POST", "/api/supplier-payments", {
    supplierId, purchaseOrderId: orderId, amount: 500, method: "Bank transfer", reference: "TXN-01"
  }, ownerToken);
  assert.equal(payment.status, 201);
  const lastReceipt = await request("POST", "/api/purchase-orders/" + orderId + "/receive", {
    items: [{ purchaseItemId, quantity: 2 }]
  }, ownerToken);
  assert.equal(lastReceipt.status, 201);

  const returned = await request("POST", "/api/supplier-returns", {
    purchaseOrderId: orderId, reason: "Damaged packaging",
    items: [{ purchaseItemId, quantity: 1 }]
  }, ownerToken);
  assert.equal(returned.status, 201);
  const invalidReturn = await request("POST", "/api/supplier-returns", {
    purchaseOrderId: orderId, reason: "Exceeds received quantity",
    items: [{ purchaseItemId, quantity: 4 }]
  }, ownerToken);
  assert.equal(invalidReturn.status, 400);

  purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  assert.equal(purchasing.body.orders[0].status, "Received");
  assert.equal(purchasing.body.suppliers[0].balance, 2075);
  const after = await request("GET", "/api/bootstrap", undefined, ownerToken);
  const product = after.body.products.find(item => item.id === "p1");
  assert.equal(product.stock, initialStock + 3);
  assert.equal(product.cost, 525);
  assert.equal(product.price, 520);

  const storekeeper = await request("POST", "/api/login", {
    username: "stockroom-2", password: "test-storekeeper-password-456"
  });
  const storekeeperAccess = await request("GET", "/api/purchasing", undefined, storekeeper.body.token);
  assert.equal(storekeeperAccess.status, 200);
  const cashier = await request("POST", "/api/login", {
    username: "cashier-view", password: "test-cashier-password-123"
  });
  const denied = await request("GET", "/api/purchasing", undefined, cashier.body.token);
  assert.equal(denied.status, 403);
});

test("owner previews and imports customer vehicles without lowering mileage", async () => {
  const unauthenticated = await request("POST", "/api/vehicles/import/preview", { rows: [] });
  assert.equal(unauthenticated.status, 401);

  const cashierCreated = await request("POST", "/api/users", {
    username: "vehicle-import-cashier",
    displayName: "Vehicle Import Cashier",
    role: "cashier",
    password: "test-vehicle-import-cashier"
  }, ownerToken);
  assert.equal(cashierCreated.status, 201);
  const cashierLogin = await request("POST", "/api/login", {
    username: "vehicle-import-cashier",
    password: "test-vehicle-import-cashier"
  });
  const forbidden = await request("POST", "/api/vehicles/import/preview", {
    rows: [{ registration: "WP IMP 1001", customer: "Import Customer", phone: "", vehicle: "TVS Test", currentMileage: "1000" }]
  }, cashierLogin.body.token);
  assert.equal(forbidden.status, 403);

  const duplicates = await request("POST", "/api/vehicles/import/preview", {
    rows: [
      { registration: "wp imp 1001", customer: "Import Customer", phone: "", vehicle: "TVS Test", currentMileage: "1000" },
      { registration: "WP  IMP 1001", customer: "Duplicate", phone: "", vehicle: "TVS Test", currentMileage: "0" }
    ]
  }, ownerToken);
  assert.equal(duplicates.status, 400);
  assert.match(duplicates.body.errors.join(" "), /duplicates row/);

  const rows = [
    { registration: "wp imp 1001", customer: "Import Customer", phone: "0775550001", vehicle: "TVS Apache", currentMileage: "12000" },
    { registration: "WP IMP 1002", customer: "Second Customer", phone: "", vehicle: "TVS Jupiter", currentMileage: "" }
  ];
  const preview = await request("POST", "/api/vehicles/import/preview", { rows }, ownerToken);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.rowCount, 2);
  assert.equal(preview.body.newCount, 2);
  assert.equal(preview.body.updateCount, 0);
  const beforeImport = await request("GET", "/api/service?search=WP%20IMP%201001", undefined, ownerToken);
  assert.equal(beforeImport.body.vehicles.length, 0);

  const imported = await request("POST", "/api/vehicles/import", { rows }, ownerToken);
  assert.equal(imported.status, 201);
  assert.equal(imported.body.inserted, 2);
  assert.equal(imported.body.updated, 0);
  const byPhone = await request("GET", "/api/service?search=0775550001", undefined, ownerToken);
  assert.equal(byPhone.body.vehicles[0].registration, "WP IMP 1001");
  assert.equal(byPhone.body.vehicles[0].currentMileage, 12000);

  const updateRows = [
    { registration: "WP IMP 1001", customer: "Updated Customer", phone: "0775550002", vehicle: "TVS Apache RTR", currentMileage: "9000" }
  ];
  const updatePreview = await request("POST", "/api/vehicles/import/preview", { rows: updateRows }, ownerToken);
  assert.equal(updatePreview.body.newCount, 0);
  assert.equal(updatePreview.body.updateCount, 1);
  assert.equal(updatePreview.body.mileagePreservedCount, 1);
  const updated = await request("POST", "/api/vehicles/import", { rows: updateRows }, ownerToken);
  assert.equal(updated.body.inserted, 0);
  assert.equal(updated.body.updated, 1);
  assert.equal(updated.body.mileagePreserved, 1);
  const afterUpdate = await request("GET", "/api/service?search=Updated%20Customer", undefined, ownerToken);
  assert.equal(afterUpdate.body.vehicles[0].customer, "Updated Customer");
  assert.equal(afterUpdate.body.vehicles[0].currentMileage, 12000);
});

test("reorder suggestions account for demand, supplier lead time and open orders, and require owner approval", async () => {
  const saleDate = Date.now() - 24 * 60 * 60 * 1000;
  const sale = await request("POST", "/api/sync", {
    events: [{
      eventId: "event-reorder-sales-p6",
      type: "sale",
      payload: {
        id: "sale-reorder-p6",
        customer: "Reorder test",
        method: "Cash",
        date: saleDate,
        total: 20 * 185,
        items: [{ productId: "p6", quantity: 20, price: 185 }]
      }
    }]
  }, ownerToken);
  assert.deepEqual(sale.body.synced, ["event-reorder-sales-p6"]);

  const supplier = await request("POST", "/api/suppliers", {
    name: "Reorder Lead Time Supplier",
    leadTimeDays: 10
  }, ownerToken);
  assert.equal(supplier.status, 201);
  assert.equal(supplier.body.supplier.leadTimeDays, 10);
  const leadTimeUpdate = await request("POST",
    "/api/suppliers/" + supplier.body.supplier.id + "/lead-time", { leadTimeDays: 30 }, ownerToken);
  assert.equal(leadTimeUpdate.status, 200);

  const existingOrder = await request("POST", "/api/purchase-orders", {
    supplierId: supplier.body.supplier.id,
    notes: "Existing open order",
    items: [{ productId: "p6", quantity: 2, unitCost: 115 }]
  }, ownerToken);
  assert.equal(existingOrder.status, 201);
  let purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  const suggestion = purchasing.body.reorderSuggestions.items.find(item => item.productId === "p6");
  assert.equal(suggestion.soldLast90Days, 20);
  assert.equal(suggestion.leadTimeDays, 30);
  assert.equal(suggestion.onOrderQuantity, 2);
  assert.equal(suggestion.targetStock, 10);
  const expectedSuggestedQuantity = Math.max(0,
    suggestion.targetStock - suggestion.stock - suggestion.onOrderQuantity - (suggestion.draftQuantity || 0));
  assert.equal(suggestion.suggestedQuantity, expectedSuggestedQuantity);

  const draft = await request("POST", "/api/purchase-orders", {
    draft: true,
    supplierId: supplier.body.supplier.id,
    notes: "Suggested reorder",
    items: [{ productId: "p6", quantity: expectedSuggestedQuantity - 2, unitCost: 115 }]
  }, ownerToken);
  assert.equal(draft.status, 201);
  assert.equal(draft.body.status, "Draft");
  purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  const draftOrder = purchasing.body.orders.find(order => order.id === draft.body.id);
  assert.equal(draftOrder.isDraft, 1);
  const remainingSuggestion = purchasing.body.reorderSuggestions.items.find(item => item.productId === "p6");
  assert.equal(remainingSuggestion.suggestedQuantity, 2);
  assert.equal(remainingSuggestion.draftQuantity, expectedSuggestedQuantity - 2);

  const prematureReceipt = await request("POST", "/api/purchase-orders/" + draft.body.id + "/receive", {
    items: [{ purchaseItemId: draftOrder.items[0].id, quantity: 1 }]
  }, ownerToken);
  assert.equal(prematureReceipt.status, 400);

  const storekeeper = await request("POST", "/api/users", {
    username: "reorder-approval-stockkeeper",
    displayName: "Reorder Approval Stockkeeper",
    role: "storekeeper",
    password: "reorder-stockkeeper-password"
  }, ownerToken);
  assert.equal(storekeeper.status, 201);
  const storekeeperLogin = await request("POST", "/api/login", {
    username: "reorder-approval-stockkeeper",
    password: "reorder-stockkeeper-password"
  });
  const deniedApproval = await request("POST",
    "/api/purchase-orders/" + draft.body.id + "/approve", {}, storekeeperLogin.body.token);
  assert.equal(deniedApproval.status, 403);
  const deniedDiscard = await request("POST",
    "/api/purchase-orders/" + draft.body.id + "/discard-draft", {}, storekeeperLogin.body.token);
  assert.equal(deniedDiscard.status, 403);
  const approval = await request("POST", "/api/purchase-orders/" + draft.body.id + "/approve", {}, ownerToken);
  assert.equal(approval.status, 200);
  purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  const approvedOrder = purchasing.body.orders.find(order => order.id === draft.body.id);
  assert.equal(approvedOrder.isDraft, 0);
  const suggestionAfterApproval = purchasing.body.reorderSuggestions.items.find(item => item.productId === "p6");
  assert.equal(suggestionAfterApproval.suggestedQuantity, 2);
  assert.equal(suggestionAfterApproval.onOrderQuantity, expectedSuggestedQuantity);

  const secondDraft = await request("POST", "/api/purchase-orders", {
    draft: true,
    supplierId: supplier.body.supplier.id,
    notes: "Draft to discard",
    items: [{ productId: "p6", quantity: 2, unitCost: 115 }]
  }, ownerToken);
  assert.equal(secondDraft.status, 201);
  const discard = await request("POST",
    "/api/purchase-orders/" + secondDraft.body.id + "/discard-draft", {}, ownerToken);
  assert.equal(discard.status, 200);
  assert.equal(discard.body.status, "Cancelled");
  purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  assert.equal(purchasing.body.reorderSuggestions.items.find(item => item.productId === "p6").suggestedQuantity, 2);
});

test("owner backup endpoint verifies a disposable restored copy without replacing the live database", async () => {
  const unauthenticated = await request("POST", "/api/admin/backup-check", {});
  assert.equal(unauthenticated.status, 401);
  const check = await request("POST", "/api/admin/backup-check", {}, ownerToken);
  assert.equal(check.status, 201);
  assert.equal(check.body.status, "Verified");
  assert.equal(check.body.integrityResult, "ok");
  assert.ok(check.body.sizeBytes > 0);

  const backupPath = join(temporaryDirectory, "test.sqlite3.backups", check.body.fileName);
  const backupDb = new DatabaseSync(backupPath);
  try {
    assert.equal(backupDb.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(backupDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    backupDb.close();
  }

  const runs = await request("GET", "/api/admin/backup-check", undefined, ownerToken);
  assert.equal(runs.status, 200);
  assert.equal(runs.body.runs[0].id, check.body.id);
  const liveDatabase = new DatabaseSync(join(temporaryDirectory, "test.sqlite3"));
  try {
    assert.equal(liveDatabase.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    liveDatabase.close();
  }
});

test("low-stock client order list contains part code, name and current stock", async () => {
  const fixture = await request("POST", "/api/sync", {
    events: [
      {
        eventId: "event-test-grn-order-product",
        type: "product.create",
        payload: {
          id: "p-grn-order-test", name: "GRN Test Part", sku: "GRN-TEST-001", barcode: "",
          category: "TVS Genuine", rack: "GRN-01", stock: 5, minStock: 1, cost: 245, price: 300,
          taxCode: "", taxPercent: 0
        }
      },
      {
        eventId: "event-test-grn-over-threshold",
        type: "product.create",
        payload: {
          id: "p-grn-over-threshold", name: "Above Threshold Part", sku: "GRN-TEST-002", barcode: "",
          category: "TVS Genuine", rack: "GRN-02", stock: 6, minStock: 1, cost: 300, price: 350,
          taxCode: "", taxPercent: 0
        }
      }
    ]
  }, ownerToken);
  assert.equal(fixture.body.rejected.length, 0);

  const aboveThreshold = await request("POST", "/api/purchasing/reorder-queue", { productId: "p-grn-over-threshold" }, ownerToken);
  assert.equal(aboveThreshold.status, 409);
  const added = await request("POST", "/api/purchasing/reorder-queue", { productId: "p-grn-order-test" }, ownerToken);
  assert.equal(added.status, 201);
  assert.equal(added.body.added, true);

  const duplicate = await request("POST", "/api/purchasing/reorder-queue", { productId: "p-grn-order-test" }, ownerToken);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.added, false);

  const purchasing = await request("GET", "/api/purchasing", undefined, ownerToken);
  const queued = purchasing.body.grnQueue.find(item => item.productId === "p-grn-order-test");
  assert.deepEqual(
    { sku: queued.sku, name: queued.name, stock: queued.stock },
    { sku: "GRN-TEST-001", name: "GRN Test Part", stock: 5 }
  );

  const removed = await fetch(baseUrl + "/api/purchasing/reorder-queue/p-grn-order-test", {
    method: "DELETE",
    headers: { Authorization: "Bearer " + ownerToken, "Idempotency-Key": "test-delete-reorder-001" }
  });
  assert.equal(removed.status, 200);
  const emptyQueue = await request("GET", "/api/purchasing", undefined, ownerToken);
  assert.equal(emptyQueue.body.grnQueue.some(item => item.productId === "p-grn-order-test"), false);
});

test("financial and purchasing mutation keys replay completed operations without duplicating them", async () => {
  const event = saleEvent("event-idempotent-payment-001", "sale-idempotent-payment-001", "p1", 2, 520);
  event.payload.paymentAmount = 200;
  const saleSync = await request("POST", "/api/sync", { events: [event] }, ownerToken);
  assert.deepEqual(saleSync.body.synced, [event.eventId]);

  const paymentKey = "test-payment-replay-0001";
  const paymentBody = { amount: 100, method: "Bank transfer", note: "Idempotency test" };
  const paymentPath = "/api/sales/" + event.payload.id + "/payments";
  const [payment, replayedPayment] = await Promise.all([
    request("POST", paymentPath, paymentBody, ownerToken, { idempotencyKey: paymentKey }),
    request("POST", paymentPath, paymentBody, ownerToken, { idempotencyKey: paymentKey })
  ]);
  assert.equal(payment.status, 201);
  assert.deepEqual(replayedPayment, payment);
  const changedPayment = await request("POST", paymentPath,
    { ...paymentBody, amount: 125 }, ownerToken, { idempotencyKey: paymentKey });
  assert.equal(changedPayment.status, 409);

  const supplier = await request("POST", "/api/suppliers", {
    name: "Idempotency test supplier", contactName: "QA", phone: "", email: "", address: "",
    openingBalance: 0, leadTimeDays: 14
  }, ownerToken);
  assert.equal(supplier.status, 201);
  const orderBody = {
    supplierId: supplier.body.supplier.id,
    items: [{ productId: "p1", quantity: 2, unitCost: 410 }],
    notes: "Idempotency test"
  };
  const orderPath = "/api/purchase-orders";
  const orderKey = "test-order-replay-0001";
  const [order, replayedOrder] = await Promise.all([
    request("POST", orderPath, orderBody, ownerToken, { idempotencyKey: orderKey }),
    request("POST", orderPath, orderBody, ownerToken, { idempotencyKey: orderKey })
  ]);
  assert.equal(order.status, 201);
  assert.deepEqual(replayedOrder, order);

  const missingKey = await request("POST", orderPath,
    { ...orderBody, notes: "Missing key" }, ownerToken, { idempotencyKey: false });
  assert.equal(missingKey.status, 400);

  const db = new DatabaseSync(testDatabasePath);
  try {
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS count FROM sale_ledger
      WHERE sale_id=? AND entry_type='payment'
    `).get(event.payload.id).count, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM purchase_orders WHERE supplier_id=?")
      .get(supplier.body.supplier.id).count, 1);
  } finally {
    db.close();
  }
});

test("changing the owner password revokes other sessions without logging the new password", async () => {
  const otherSession = await request("POST", "/api/login", {
    username: "owner",
    password: OWNER_PASSWORD
  });
  assert.equal(otherSession.status, 200);
  const newPassword = "rotated-owner-password-9c281f";
  const changed = await request("POST", "/api/session/password", {
    currentPassword: OWNER_PASSWORD,
    newPassword
  }, ownerToken);
  assert.equal(changed.status, 200);
  assert.equal((await request("GET", "/api/bootstrap", undefined, ownerToken)).status, 200);
  assert.equal((await request("GET", "/api/bootstrap", undefined, otherSession.body.token)).status, 401);
  assert.equal((await request("POST", "/api/login", {
    username: "owner",
    password: OWNER_PASSWORD
  })).status, 401);
  assert.equal((await request("POST", "/api/login", {
    username: "owner",
    password: newPassword
  })).status, 200);
  const db = new DatabaseSync(testDatabasePath);
  try {
    const audit = db.prepare("SELECT details FROM audit_log WHERE action='user.password_changed'").get();
    assert.ok(audit);
    assert.equal(audit.details.includes(newPassword), false);
  } finally {
    db.close();
  }
});
