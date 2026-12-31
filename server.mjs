import { createServer } from "node:http";
import { DatabaseSync, backup as backupDatabase } from "node:sqlite";
import "dotenv/config";
import {
  createHash,
  pbkdf2Sync,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual
} from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import "./inventory-data.js";
import "./tax-rules.js";
import { startWhatsAppReminderSchedule } from "./whatsapp-reminders.mjs";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PASSWORD_ROUNDS = 310_000;
const SESSION_SECONDS = 12 * 60 * 60;
const REORDER_LOOKBACK_DAYS = 90;
const REORDER_BUFFER_DAYS = 14;
const DEFAULT_SUPPLIER_LEAD_TIME_DAYS = 14;
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BACKUP_RETENTION_COUNT = 14;
const ROLES = new Set(["owner", "cashier", "storekeeper", "supervisor", "mechanic"]);
const ALLOWED_PAYMENT_METHODS = new Set(["Cash", "Bank transfer"]);
const PUBLIC_FILES = new Set(["index.html", "styles.css", "app.js", "tax-rules.js", "inventory-data.js", "manifest.json", "service-worker.js", "barcode-detector-ponyfill.js", "zxing_reader.wasm", "APP/manifest.webmanifest", "APP/icon.svg", "APP/icon-192.png", "APP/icon-512.png"]);
const SEED_PRODUCTS = globalThis.TORQUEDESK_IMPORT_PRODUCTS;
const { allocateReturnedAmount, calculateTaxLines } = globalThis.TorqueDeskTax;

function getBankTransferDetails(env = process.env) {
  const bankName = String(env.TORQUEDESK_BANK_NAME || "").trim();
  const accountName = String(env.TORQUEDESK_BANK_ACCOUNT_NAME || "").trim();
  const rawAccountNumber = String(env.TORQUEDESK_BANK_ACCOUNT_NUMBER || "").trim();
  const accountNumber = rawAccountNumber.replace(/\s/g, "");
  const branch = String(env.TORQUEDESK_BANK_BRANCH || "").trim();
  const validAccountNumber = /^\d{8,24}$/.test(accountNumber);
  return {
    bankName,
    accountName,
    accountNumber: validAccountNumber ? accountNumber : "",
    branch,
    configured: Boolean(bankName && accountName && validAccountNumber && branch)
  };
}

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

function openDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=15000;");
  return db;
}

function getTaxSettings(db) {
  const values = Object.fromEntries(db.prepare("SELECT key,value FROM app_settings WHERE key IN ('tax_mode','labour_tax_percent')")
    .all().map(row => [row.key, row.value]));
  const labourTaxPercent = Number(values.labour_tax_percent);
  return {
    mode: ["disabled", "inclusive", "exclusive"].includes(values.tax_mode) ? values.tax_mode : "disabled",
    labourTaxPercent: Number.isSafeInteger(labourTaxPercent) && labourTaxPercent >= 0 && labourTaxPercent <= 100
      ? labourTaxPercent
      : 0
  };
}

function hashPassword(password, salt = randomBytes(16)) {
  const digest = pbkdf2Sync(password, salt, PASSWORD_ROUNDS, 32, "sha256");
  return PASSWORD_ROUNDS + ":" + salt.toString("hex") + ":" + digest.toString("hex");
}

function verifyPassword(password, storedHash) {
  try {
    const [iterations, saltHex, digestHex] = storedHash.split(":");
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(digestHex, "hex");
    const actual = pbkdf2Sync(password, salt, Number(iterations), expected.length, "sha256");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function migrateBankTransferMethods(db) {
  const tables = [
    {
      name: "sales",
      columns: "id,customer,total,subtotal,tax_total,tax_mode,method,sold_at,user_id",
      create: name => `CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        customer TEXT NOT NULL,
        total INTEGER NOT NULL CHECK(total >= 0),
        subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0),
        tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0),
        tax_mode TEXT NOT NULL DEFAULT 'disabled' CHECK(tax_mode IN ('disabled','inclusive','exclusive')),
        method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','UPI','Card')),
        sold_at INTEGER NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id)
      )`
    },
    {
      name: "sale_ledger",
      columns: "id,sale_id,entry_type,amount,method,recorded_at,note,user_id",
      create: name => `CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL REFERENCES sales(id),
        entry_type TEXT NOT NULL CHECK(entry_type IN ('payment','refund')),
        amount INTEGER NOT NULL CHECK(amount > 0),
        method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','UPI','Card','Other')),
        recorded_at INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        user_id INTEGER NOT NULL REFERENCES users(id)
      )`
    },
    {
      name: "service_invoice_payments",
      columns: "id,invoice_id,amount,method,paid_at,note,user_id",
      create: name => `CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES service_invoices(id),
        amount INTEGER NOT NULL CHECK(amount > 0),
        method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','UPI','Card','Other')),
        paid_at INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        user_id INTEGER NOT NULL REFERENCES users(id)
      )`
    },
    {
      name: "sale_returns",
      columns: "id,sale_id,reason,refund_method,restocked,total,refund_amount,returned_at,user_id",
      create: name => `CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL REFERENCES sales(id),
        reason TEXT NOT NULL,
        refund_method TEXT NOT NULL CHECK(refund_method IN ('Cash','Bank transfer','UPI','Card','Other')),
        restocked INTEGER NOT NULL CHECK(restocked IN (0,1)),
        total INTEGER NOT NULL CHECK(total >= 0),
        refund_amount INTEGER NOT NULL CHECK(refund_amount >= 0),
        returned_at INTEGER NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id)
      )`
    },
    {
      name: "supplier_payments",
      columns: "id,supplier_id,purchase_order_id,amount,method,reference,paid_at,note,created_by",
      create: name => `CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        supplier_id TEXT NOT NULL REFERENCES suppliers(id),
        purchase_order_id TEXT REFERENCES purchase_orders(id),
        amount INTEGER NOT NULL CHECK(amount > 0),
        method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','Cheque','Card','Other')),
        reference TEXT NOT NULL DEFAULT '',
        paid_at INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_by INTEGER NOT NULL REFERENCES users(id)
      )`
    }
  ];

  for (const table of tables) {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table.name);
    if (!current || current.sql.includes("'Bank transfer'")) continue;
    const replacement = table.name + "_bank_transfer_new";
    db.exec("PRAGMA foreign_keys=OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec(table.create(replacement));
      db.exec(`INSERT INTO ${replacement} (${table.columns}) SELECT ${table.columns} FROM ${table.name}`);
      db.exec(`DROP TABLE ${table.name}`);
      db.exec(`ALTER TABLE ${replacement} RENAME TO ${table.name}`);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* The migration may already have rolled back. */ }
      throw error;
    } finally {
      db.exec("PRAGMA foreign_keys=ON");
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS sale_ledger_sale_date ON sale_ledger(sale_id,recorded_at);
    CREATE INDEX IF NOT EXISTS sale_returns_sale_date ON sale_returns(sale_id,returned_at);
    CREATE INDEX IF NOT EXISTS service_invoice_payments_date ON service_invoice_payments(paid_at);
    CREATE INDEX IF NOT EXISTS supplier_payments_supplier_date ON supplier_payments(supplier_id,paid_at)
  `);
  const violations = db.prepare("PRAGMA foreign_key_check").all();
  if (violations.length) throw new Error("Payment method migration found invalid foreign-key references.");
}

export function initializeDatabase(dbPath, adminPassword, seedProducts = SEED_PRODUCTS) {
  mkdirSync(resolve(dbPath, ".."), { recursive: true });
  const db = openDatabase(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('owner','cashier','storekeeper','supervisor','mechanic')),
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sku TEXT NOT NULL UNIQUE,
      barcode TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL,
      rack TEXT NOT NULL DEFAULT '',
      stock INTEGER NOT NULL DEFAULT 0 CHECK(stock >= 0),
      min_stock INTEGER NOT NULL DEFAULT 0 CHECK(min_stock >= 0),
      cost INTEGER NOT NULL DEFAULT 0 CHECK(cost >= 0),
      price INTEGER NOT NULL DEFAULT 0 CHECK(price >= 0),
      tax_code TEXT NOT NULL DEFAULT '',
      tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100)
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS products_sku_case_insensitive ON products(sku COLLATE NOCASE);
    CREATE UNIQUE INDEX IF NOT EXISTS products_barcode_unique ON products(barcode) WHERE barcode <> '';
    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      total INTEGER NOT NULL CHECK(total >= 0),
      subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0),
      tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0),
      tax_mode TEXT NOT NULL DEFAULT 'disabled' CHECK(tax_mode IN ('disabled','inclusive','exclusive')),
      method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','UPI','Card')),
      sold_at INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS sale_items (
      sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
      unit_cost INTEGER NOT NULL DEFAULT 0 CHECK(unit_cost >= 0),
      tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100),
      tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0),
      line_subtotal INTEGER NOT NULL DEFAULT 0 CHECK(line_subtotal >= 0),
      line_total INTEGER NOT NULL DEFAULT 0 CHECK(line_total >= 0),
      PRIMARY KEY (sale_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      vehicle TEXT NOT NULL,
      registration TEXT NOT NULL,
      concern TEXT NOT NULL,
      mechanic TEXT NOT NULL,
      supervisor TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('Pending','In Progress','Completed')),
      estimate INTEGER NOT NULL CHECK(estimate >= 0),
      created_at INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id),
      odometer_km INTEGER NOT NULL DEFAULT 0 CHECK(odometer_km >= 0),
      completed_at INTEGER,
      deleted_at INTEGER,
      deleted_by INTEGER REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS service_catalog (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      unit_price INTEGER CHECK(unit_price IS NULL OR unit_price BETWEEN 0 AND 100000000),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      created_by INTEGER REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS job_estimate_items (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      service_item_id TEXT NOT NULL,
      name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 10000),
      unit_price INTEGER NOT NULL CHECK(unit_price BETWEEN 0 AND 100000000),
      PRIMARY KEY(job_id,service_item_id)
    );
    CREATE TABLE IF NOT EXISTS service_part_issue_batches (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      created_at INTEGER NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS service_part_issues (
      batch_id TEXT NOT NULL REFERENCES service_part_issue_batches(id),
      job_id TEXT NOT NULL REFERENCES jobs(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
      unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
      tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100),
      PRIMARY KEY(batch_id,product_id)
    );
    CREATE TABLE IF NOT EXISTS service_invoices (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
      labour_total INTEGER NOT NULL CHECK(labour_total >= 0),
      subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0),
      tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0),
      tax_mode TEXT NOT NULL DEFAULT 'disabled' CHECK(tax_mode IN ('disabled','inclusive','exclusive')),
      labour_tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(labour_tax_percent BETWEEN 0 AND 100),
      total INTEGER NOT NULL CHECK(total >= 0),
      issued_at INTEGER NOT NULL,
      issued_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS service_invoice_items (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES service_invoices(id),
      item_type TEXT NOT NULL CHECK(item_type IN ('part','labour')),
      description TEXT NOT NULL,
      product_id TEXT REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
      unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
      tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100),
      tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0),
      line_subtotal INTEGER NOT NULL DEFAULT 0 CHECK(line_subtotal >= 0),
      line_total INTEGER NOT NULL DEFAULT 0 CHECK(line_total >= 0)
    );
    CREATE TABLE IF NOT EXISTS service_invoice_payments (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL REFERENCES service_invoices(id),
      amount INTEGER NOT NULL CHECK(amount > 0),
      method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','UPI','Card','Other')),
      paid_at INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS vehicles (
      registration TEXT PRIMARY KEY,
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      make_model TEXT NOT NULL,
      current_mileage INTEGER NOT NULL DEFAULT 0 CHECK(current_mileage >= 0),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS service_claims (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      claim_type TEXT NOT NULL CHECK(claim_type IN ('Warranty','Free service')),
      claim_ref TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('Draft','Submitted','Approved','Rejected','Paid')),
      amount INTEGER NOT NULL DEFAULT 0 CHECK(amount >= 0),
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS service_reminders (
      id TEXT PRIMARY KEY,
      registration TEXT NOT NULL REFERENCES vehicles(registration),
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      due_at INTEGER,
      due_mileage INTEGER,
      consent INTEGER NOT NULL CHECK(consent IN (0,1)),
      status TEXT NOT NULL CHECK(status IN ('Pending','Completed','Cancelled')),
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      created_by INTEGER NOT NULL REFERENCES users(id),
      reminder_sent INTEGER NOT NULL DEFAULT 0 CHECK(reminder_sent IN (0,1)),
      whatsapp_sent_at INTEGER,
      whatsapp_message_id TEXT,
      whatsapp_last_error TEXT,
      whatsapp_claim_token TEXT,
      whatsapp_claim_until INTEGER,
      CHECK(due_at IS NOT NULL OR due_mileage IS NOT NULL)
    );
    CREATE TABLE IF NOT EXISTS job_photos (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL CHECK(mime_type IN ('image/jpeg','image/png','image/webp')),
      photo BLOB NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      uploaded_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      contact_name TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      lead_time_days INTEGER NOT NULL DEFAULT 14 CHECK(lead_time_days BETWEEN 1 AND 365),
      opening_balance INTEGER NOT NULL DEFAULT 0 CHECK(opening_balance >= 0),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id TEXT PRIMARY KEY,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      status TEXT NOT NULL CHECK(status IN ('Ordered','Partially Received','Received','Cancelled')),
      ordered_at INTEGER NOT NULL,
      expected_at INTEGER,
      notes TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      is_draft INTEGER NOT NULL DEFAULT 0 CHECK(is_draft IN (0,1)),
      approved_by INTEGER REFERENCES users(id),
      approved_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS purchase_order_items (
      id TEXT PRIMARY KEY,
      purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      received_quantity INTEGER NOT NULL DEFAULT 0 CHECK(received_quantity >= 0 AND received_quantity <= quantity),
      unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
      UNIQUE(purchase_order_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS goods_receipts (
      id TEXT PRIMARY KEY,
      purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id),
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      received_at INTEGER NOT NULL,
      reference TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      total INTEGER NOT NULL CHECK(total >= 0),
      received_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS goods_receipt_items (
      receipt_id TEXT NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
      purchase_order_item_id TEXT NOT NULL REFERENCES purchase_order_items(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
      PRIMARY KEY (receipt_id, purchase_order_item_id)
    );
    CREATE TABLE IF NOT EXISTS supplier_payments (
      id TEXT PRIMARY KEY,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      purchase_order_id TEXT REFERENCES purchase_orders(id),
      amount INTEGER NOT NULL CHECK(amount > 0),
      method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','Cheque','Card','Other')),
      reference TEXT NOT NULL DEFAULT '',
      paid_at INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS supplier_returns (
      id TEXT PRIMARY KEY,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id),
      returned_at INTEGER NOT NULL,
      reference TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL,
      total INTEGER NOT NULL CHECK(total >= 0),
      created_by INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS supplier_return_items (
      return_id TEXT NOT NULL REFERENCES supplier_returns(id) ON DELETE CASCADE,
      purchase_order_item_id TEXT NOT NULL REFERENCES purchase_order_items(id),
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
      PRIMARY KEY (return_id, purchase_order_item_id)
    );
    CREATE TABLE IF NOT EXISTS sale_ledger (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL REFERENCES sales(id),
      entry_type TEXT NOT NULL CHECK(entry_type IN ('payment','refund')),
      amount INTEGER NOT NULL CHECK(amount > 0),
      method TEXT NOT NULL CHECK(method IN ('Cash','Bank transfer','UPI','Card','Other')),
      recorded_at INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS sale_returns (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL REFERENCES sales(id),
      reason TEXT NOT NULL,
      refund_method TEXT NOT NULL CHECK(refund_method IN ('Cash','Bank transfer','UPI','Card','Other')),
      restocked INTEGER NOT NULL CHECK(restocked IN (0,1)),
      total INTEGER NOT NULL CHECK(total >= 0),
      refund_amount INTEGER NOT NULL CHECK(refund_amount >= 0),
      returned_at INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS sale_return_items (
      return_id TEXT NOT NULL REFERENCES sale_returns(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
      unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0),
      line_total INTEGER NOT NULL DEFAULT 0 CHECK(line_total >= 0),
      tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0),
      PRIMARY KEY (return_id, product_id)
    );
    CREATE TABLE IF NOT EXISTS cash_closings (
      id TEXT PRIMARY KEY,
      business_date TEXT NOT NULL UNIQUE,
      opening_float INTEGER NOT NULL CHECK(opening_float >= 0),
      counted_cash INTEGER NOT NULL CHECK(counted_cash >= 0),
      expected_cash INTEGER NOT NULL,
      cash_sales INTEGER NOT NULL CHECK(cash_sales >= 0),
      cash_refunds INTEGER NOT NULL CHECK(cash_refunds >= 0),
      cash_purchases INTEGER NOT NULL DEFAULT 0 CHECK(cash_purchases >= 0),
      variance INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      closed_at INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL REFERENCES products(id),
      movement_type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_cost INTEGER NOT NULL DEFAULT 0 CHECK(unit_cost >= 0),
      reference_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS grn_order_queue (
      product_id TEXT PRIMARY KEY REFERENCES products(id),
      quantity INTEGER CHECK(quantity IS NULL OR quantity BETWEEN 1 AND 100000),
      added_at INTEGER NOT NULL,
      added_by INTEGER NOT NULL REFERENCES users(id),
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS purchase_orders_supplier_date ON purchase_orders(supplier_id,ordered_at);
    CREATE INDEX IF NOT EXISTS goods_receipts_supplier_date ON goods_receipts(supplier_id,received_at);
    CREATE INDEX IF NOT EXISTS supplier_payments_supplier_date ON supplier_payments(supplier_id,paid_at);
    CREATE INDEX IF NOT EXISTS supplier_returns_supplier_date ON supplier_returns(supplier_id,returned_at);
    CREATE INDEX IF NOT EXISTS sale_ledger_sale_date ON sale_ledger(sale_id,recorded_at);
    CREATE INDEX IF NOT EXISTS sale_returns_sale_date ON sale_returns(sale_id,returned_at);
    CREATE INDEX IF NOT EXISTS stock_movements_product_date ON stock_movements(product_id,created_at);
    CREATE INDEX IF NOT EXISTS jobs_registration_date ON jobs(registration,created_at);
    CREATE INDEX IF NOT EXISTS service_part_issues_job ON service_part_issues(job_id);
    CREATE INDEX IF NOT EXISTS service_invoice_items_invoice ON service_invoice_items(invoice_id);
    CREATE INDEX IF NOT EXISTS service_invoice_payments_date ON service_invoice_payments(paid_at);
    CREATE INDEX IF NOT EXISTS service_claims_job_date ON service_claims(job_id,created_at);
    CREATE INDEX IF NOT EXISTS service_reminders_date_status ON service_reminders(status,due_at);
    CREATE INDEX IF NOT EXISTS job_photos_job_date ON job_photos(job_id,created_at);
    CREATE TABLE IF NOT EXISTS sync_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      received_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stock_conflicts (
      id INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES sync_events(event_id),
      product_id TEXT NOT NULL REFERENCES products(id),
      requested INTEGER NOT NULL,
      available INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      action TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_log_created_at ON audit_log(created_at DESC);
    CREATE TABLE IF NOT EXISTS backup_runs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('Verified','Failed')),
      file_name TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0 CHECK(size_bytes >= 0),
      integrity_result TEXT NOT NULL DEFAULT '',
      row_counts_json TEXT NOT NULL DEFAULT '{}',
      error TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS idempotency_requests (
      user_id INTEGER NOT NULL REFERENCES users(id),
      idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      response_status INTEGER,
      response_json TEXT,
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      PRIMARY KEY(user_id,idempotency_key),
      CHECK((response_status IS NULL) = (response_json IS NULL))
    );
  `);
  migrateBankTransferMethods(db);
  const supplierColumns = new Set(db.prepare("PRAGMA table_info(suppliers)").all().map(column => column.name));
  if (!supplierColumns.has("lead_time_days")) {
    db.exec("ALTER TABLE suppliers ADD COLUMN lead_time_days INTEGER NOT NULL DEFAULT 14 CHECK(lead_time_days BETWEEN 1 AND 365)");
  }
  const purchaseOrderColumns = new Set(db.prepare("PRAGMA table_info(purchase_orders)").all().map(column => column.name));
  if (!purchaseOrderColumns.has("is_draft")) {
    db.exec("ALTER TABLE purchase_orders ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0 CHECK(is_draft IN (0,1))");
  }
  if (!purchaseOrderColumns.has("approved_by")) {
    db.exec("ALTER TABLE purchase_orders ADD COLUMN approved_by INTEGER REFERENCES users(id)");
  }
  if (!purchaseOrderColumns.has("approved_at")) {
    db.exec("ALTER TABLE purchase_orders ADD COLUMN approved_at INTEGER");
    db.exec("UPDATE purchase_orders SET approved_at=ordered_at WHERE is_draft=0");
  }
  const productColumns = new Set(db.prepare("PRAGMA table_info(products)").all().map(column => column.name));
  if (!productColumns.has("tax_code")) db.exec("ALTER TABLE products ADD COLUMN tax_code TEXT NOT NULL DEFAULT ''");
  if (!productColumns.has("tax_percent")) db.exec("ALTER TABLE products ADD COLUMN tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100)");
  db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('tax_mode','disabled')").run();
  db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('labour_tax_percent','0')").run();
  const salesColumns = new Set(db.prepare("PRAGMA table_info(sales)").all().map(column => column.name));
  if (!salesColumns.has("subtotal")) db.exec("ALTER TABLE sales ADD COLUMN subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0)");
  if (!salesColumns.has("tax_total")) db.exec("ALTER TABLE sales ADD COLUMN tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0)");
  if (!salesColumns.has("tax_mode")) db.exec("ALTER TABLE sales ADD COLUMN tax_mode TEXT NOT NULL DEFAULT 'disabled' CHECK(tax_mode IN ('disabled','inclusive','exclusive'))");
  db.exec("UPDATE sales SET subtotal=total WHERE subtotal=0 AND total>0 AND tax_total=0");
  const saleItemColumns = new Set(db.prepare("PRAGMA table_info(sale_items)").all().map(column => column.name));
  if (!saleItemColumns.has("unit_cost")) {
    db.exec("ALTER TABLE sale_items ADD COLUMN unit_cost INTEGER NOT NULL DEFAULT 0 CHECK(unit_cost >= 0)");
    db.exec("UPDATE sale_items SET unit_cost=COALESCE((SELECT cost FROM products WHERE products.id=sale_items.product_id),0)");
  }
  if (!saleItemColumns.has("tax_percent")) db.exec("ALTER TABLE sale_items ADD COLUMN tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100)");
  if (!saleItemColumns.has("tax_amount")) db.exec("ALTER TABLE sale_items ADD COLUMN tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0)");
  if (!saleItemColumns.has("line_subtotal")) db.exec("ALTER TABLE sale_items ADD COLUMN line_subtotal INTEGER NOT NULL DEFAULT 0 CHECK(line_subtotal >= 0)");
  if (!saleItemColumns.has("line_total")) db.exec("ALTER TABLE sale_items ADD COLUMN line_total INTEGER NOT NULL DEFAULT 0 CHECK(line_total >= 0)");
  db.exec("UPDATE sale_items SET line_subtotal=quantity*unit_price,line_total=quantity*unit_price WHERE line_total=0");
  const serviceIssueColumns = new Set(db.prepare("PRAGMA table_info(service_part_issues)").all().map(column => column.name));
  if (!serviceIssueColumns.has("tax_percent")) db.exec("ALTER TABLE service_part_issues ADD COLUMN tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100)");
  const serviceInvoiceColumns = new Set(db.prepare("PRAGMA table_info(service_invoices)").all().map(column => column.name));
  if (!serviceInvoiceColumns.has("subtotal")) db.exec("ALTER TABLE service_invoices ADD COLUMN subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0)");
  if (!serviceInvoiceColumns.has("tax_total")) db.exec("ALTER TABLE service_invoices ADD COLUMN tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0)");
  if (!serviceInvoiceColumns.has("tax_mode")) db.exec("ALTER TABLE service_invoices ADD COLUMN tax_mode TEXT NOT NULL DEFAULT 'disabled' CHECK(tax_mode IN ('disabled','inclusive','exclusive'))");
  if (!serviceInvoiceColumns.has("labour_tax_percent")) db.exec("ALTER TABLE service_invoices ADD COLUMN labour_tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(labour_tax_percent BETWEEN 0 AND 100)");
  db.exec("UPDATE service_invoices SET subtotal=total WHERE subtotal=0 AND total>0 AND tax_total=0");
  const serviceInvoiceItemColumns = new Set(db.prepare("PRAGMA table_info(service_invoice_items)").all().map(column => column.name));
  if (!serviceInvoiceItemColumns.has("tax_percent")) db.exec("ALTER TABLE service_invoice_items ADD COLUMN tax_percent INTEGER NOT NULL DEFAULT 0 CHECK(tax_percent BETWEEN 0 AND 100)");
  if (!serviceInvoiceItemColumns.has("tax_amount")) db.exec("ALTER TABLE service_invoice_items ADD COLUMN tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0)");
  if (!serviceInvoiceItemColumns.has("line_subtotal")) db.exec("ALTER TABLE service_invoice_items ADD COLUMN line_subtotal INTEGER NOT NULL DEFAULT 0 CHECK(line_subtotal >= 0)");
  if (!serviceInvoiceItemColumns.has("line_total")) db.exec("ALTER TABLE service_invoice_items ADD COLUMN line_total INTEGER NOT NULL DEFAULT 0 CHECK(line_total >= 0)");
  db.exec("UPDATE service_invoice_items SET line_subtotal=quantity*unit_price,line_total=quantity*unit_price WHERE line_total=0");
  const returnItemColumns = new Set(db.prepare("PRAGMA table_info(sale_return_items)").all().map(column => column.name));
  if (!returnItemColumns.has("line_total")) db.exec("ALTER TABLE sale_return_items ADD COLUMN line_total INTEGER NOT NULL DEFAULT 0 CHECK(line_total >= 0)");
  if (!returnItemColumns.has("tax_amount")) db.exec("ALTER TABLE sale_return_items ADD COLUMN tax_amount INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount >= 0)");
  db.exec("UPDATE sale_return_items SET line_total=quantity*unit_price WHERE line_total=0");
  const cashClosingColumns = new Set(db.prepare("PRAGMA table_info(cash_closings)").all().map(column => column.name));
  if (!cashClosingColumns.has("cash_purchases")) {
    db.exec("ALTER TABLE cash_closings ADD COLUMN cash_purchases INTEGER NOT NULL DEFAULT 0 CHECK(cash_purchases >= 0)");
  }
  const jobColumns = new Set(db.prepare("PRAGMA table_info(jobs)").all().map(column => column.name));
  if (!jobColumns.has("odometer_km")) {
    db.exec("ALTER TABLE jobs ADD COLUMN odometer_km INTEGER NOT NULL DEFAULT 0 CHECK(odometer_km >= 0)");
  }
  if (!jobColumns.has("supervisor")) db.exec("ALTER TABLE jobs ADD COLUMN supervisor TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("completed_at")) {
    db.exec("ALTER TABLE jobs ADD COLUMN completed_at INTEGER");
    db.exec("UPDATE jobs SET completed_at=created_at WHERE status='Completed'");
  }
  if (!jobColumns.has("deleted_at")) db.exec("ALTER TABLE jobs ADD COLUMN deleted_at INTEGER");
  if (!jobColumns.has("deleted_by")) db.exec("ALTER TABLE jobs ADD COLUMN deleted_by INTEGER REFERENCES users(id)");
  const reminderColumns = new Set(db.prepare("PRAGMA table_info(service_reminders)").all().map(column => column.name));
  if (!reminderColumns.has("reminder_sent")) {
    db.exec("ALTER TABLE service_reminders ADD COLUMN reminder_sent INTEGER NOT NULL DEFAULT 0 CHECK(reminder_sent IN (0,1))");
  }
  if (!reminderColumns.has("whatsapp_sent_at")) db.exec("ALTER TABLE service_reminders ADD COLUMN whatsapp_sent_at INTEGER");
  if (!reminderColumns.has("whatsapp_message_id")) db.exec("ALTER TABLE service_reminders ADD COLUMN whatsapp_message_id TEXT");
  if (!reminderColumns.has("whatsapp_last_error")) db.exec("ALTER TABLE service_reminders ADD COLUMN whatsapp_last_error TEXT");
  if (!reminderColumns.has("whatsapp_claim_token")) db.exec("ALTER TABLE service_reminders ADD COLUMN whatsapp_claim_token TEXT");
  if (!reminderColumns.has("whatsapp_claim_until")) db.exec("ALTER TABLE service_reminders ADD COLUMN whatsapp_claim_until INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS service_reminders_whatsapp_due ON service_reminders(status,consent,reminder_sent,due_at)");
  db.exec("CREATE INDEX IF NOT EXISTS service_reminders_whatsapp_claim ON service_reminders(status,consent,reminder_sent,whatsapp_claim_until,due_at)");
  db.exec(`
    UPDATE jobs SET status='In Progress',completed_at=NULL
    WHERE status='Completed' AND deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM service_invoices WHERE service_invoices.job_id=jobs.id)
  `);
  db.exec("CREATE INDEX IF NOT EXISTS jobs_completed_date ON jobs(completed_at)");
  db.exec(`
    INSERT OR IGNORE INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at)
    SELECT registration,customer,phone,vehicle,0,MAX(created_at)
    FROM jobs GROUP BY registration
  `);
  db.exec(`
    INSERT INTO sale_ledger (id,sale_id,entry_type,amount,method,recorded_at,note,user_id)
    SELECT 'legacy-payment-' || s.id,s.id,'payment',s.total,s.method,s.sold_at,'Migrated existing paid sale',s.user_id
    FROM sales s WHERE NOT EXISTS (SELECT 1 FROM sale_ledger l WHERE l.sale_id=s.id)
  `);
  const productInsert = db.prepare(`
    INSERT OR IGNORE INTO products (id,name,sku,barcode,category,rack,stock,min_stock,cost,price,tax_code,tax_percent)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const setImportedPrice = db.prepare(`
    UPDATE products SET price=cost WHERE sku=? COLLATE NOCASE AND price=0
  `);
  for (const product of seedProducts) {
    productInsert.run(
      product.id, product.name, product.sku, product.barcode, product.category, product.rack,
      product.stock, product.minStock, product.cost, product.price, product.taxCode, product.taxPercent
    );
    if (product.id.startsWith("report-p201-") && product.price === product.cost) {
      setImportedPrice.run(product.sku);
    }
  }
  const defaultServiceItems = [
    ["concern-no-start", "No start / starting issue"],
    ["concern-engine-noise", "Engine noise / inspection"],
    ["concern-poor-pickup", "Low power / poor pickup"],
    ["concern-brakes", "Brake noise / weak braking"],
    ["concern-electrical", "Battery / electrical issue"],
    ["concern-oil-leak", "Oil leak inspection"],
    ["concern-vibration", "Vibration / handling issue"],
    ["concern-tyre", "Tyre / puncture issue"],
    ["service-periodic", "Periodic service"],
    ["service-oil-change", "Engine oil change"],
    ["service-brake-service", "Brake inspection / adjustment"],
    ["service-chain", "Chain adjustment / lubrication"],
    ["service-air-filter", "Air filter cleaning / replacement"]
  ];
  const insertServiceItem = db.prepare(`
    INSERT OR IGNORE INTO service_catalog (id,name,unit_price,created_at,updated_at)
    VALUES (?,?,NULL,?,?)
  `);
  for (const [id, name] of defaultServiceItems) {
    insertServiceItem.run(id, name, Date.now(), Date.now());
  }
  let generatedPassword;
  if (db.prepare("SELECT COUNT(*) AS count FROM users").get().count === 0) {
    const username = process.env.TORQUEDESK_ADMIN_USERNAME?.trim() || "owner";
    const configuredPassword = adminPassword || process.env.TORQUEDESK_ADMIN_PASSWORD;
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_";
    const bootstrapPassword = configuredPassword || (generatedPassword =
      Array.from({ length: 24 }, () => alphabet[randomInt(alphabet.length)]).join(""));
    if (bootstrapPassword.length < 12) {
      db.close();
      throw new Error("TORQUEDESK_ADMIN_PASSWORD must be at least 12 characters.");
    }
    db.prepare(`
      INSERT INTO users (username,display_name,role,password_hash,created_at)
      VALUES (?,?,?,?,?)
    `).run(username, "Dealer Owner", "owner", hashPassword(bootstrapPassword), Date.now());
  }
  db.close();
  return generatedPassword;
}

function verifyDatabaseCopy(db) {
  const integrityRows = db.prepare("PRAGMA integrity_check").all();
  const integrityResult = integrityRows.length === 1
    ? String(Object.values(integrityRows[0])[0] || "")
    : "";
  if (integrityResult !== "ok") throw new Error("SQLite integrity_check did not return ok.");
  const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeyViolations.length) {
    throw new Error("Restored database has " + foreignKeyViolations.length + " foreign-key violation(s).");
  }
  const tableNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map(row => row.name));
  const requiredTables = ["users", "products", "sales", "purchase_orders"];
  const missingTables = requiredTables.filter(name => !tableNames.has(name));
  if (missingTables.length) {
    throw new Error("Restored database is missing required tables: " + missingTables.join(", ") + ".");
  }
  const rowCounts = Object.fromEntries(requiredTables.map(name => [
    name,
    db.prepare("SELECT COUNT(*) AS count FROM " + name).get().count
  ]));
  return { integrityResult, rowCounts };
}

async function pruneBackupFiles(backupDir) {
  const entries = (await readdir(backupDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^torquedesk-backup-[\w-]+\.sqlite3$/.test(entry.name));
  const files = await Promise.all(entries.map(async entry => ({
    name: entry.name,
    modifiedAt: (await stat(join(backupDir, entry.name))).mtimeMs
  })));
  files.sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const file of files.slice(BACKUP_RETENTION_COUNT)) {
    await rm(join(backupDir, file.name), { force: true });
  }
}

async function performBackupRecoveryCheck(dbPath, backupDir, createdBy) {
  const id = randomUUID();
  const createdAt = Date.now();
  const fileName = "torquedesk-backup-" +
    new Date(createdAt).toISOString().replace(/[:.]/g, "-") + "-" + id + ".sqlite3";
  const backupPath = join(backupDir, fileName);
  let sourceDb;
  let restoreDirectory;
  let sizeBytes = 0;
  let integrityResult = "";
  let rowCounts = {};
  let backupVerified = false;
  try {
    sourceDb = openDatabase(dbPath);
    await mkdir(backupDir, { recursive: true });
    await backupDatabase(sourceDb, backupPath);
    sizeBytes = (await stat(backupPath)).size;

    const backupDb = openDatabase(backupPath);
    try {
      const backupCheck = verifyDatabaseCopy(backupDb);
      integrityResult = backupCheck.integrityResult;
      rowCounts = backupCheck.rowCounts;
    } finally {
      backupDb.close();
    }

    restoreDirectory = await mkdtemp(join(tmpdir(), "torquedesk-restore-check-"));
    const restoredPath = join(restoreDirectory, "restored.sqlite3");
    await copyFile(backupPath, restoredPath);
    const restoredDb = openDatabase(restoredPath);
    try {
      const restoredCheck = verifyDatabaseCopy(restoredDb);
      if (JSON.stringify(restoredCheck.rowCounts) !== JSON.stringify(rowCounts)) {
        throw new Error("Restored database row counts do not match the verified backup.");
      }
    } finally {
      restoredDb.close();
    }
    backupVerified = true;

    await pruneBackupFiles(backupDir);
    const db = openDatabase(dbPath);
    try {
      db.prepare(`
        INSERT INTO backup_runs
          (id,status,file_name,created_at,size_bytes,integrity_result,row_counts_json,error,created_by)
        VALUES (?,'Verified',?,?,?,?,?,'',?)
      `).run(id, fileName, createdAt, sizeBytes, integrityResult, JSON.stringify(rowCounts), createdBy);
    } finally {
      db.close();
    }
    return { id, status: "Verified", fileName, createdAt, sizeBytes, integrityResult, rowCounts };
  } catch (error) {
    let message = String(error.message || error).slice(0, 1000);
    if (!backupVerified) {
      try {
        await rm(backupPath, { force: true });
      } catch (cleanupError) {
        message = (message + " Incomplete backup cleanup failed: " + cleanupError.message).slice(0, 1000);
      }
    }
    try {
      const db = openDatabase(dbPath);
      try {
        db.prepare(`
          INSERT INTO backup_runs
            (id,status,file_name,created_at,size_bytes,integrity_result,row_counts_json,error,created_by)
          VALUES (?,'Failed',?,?,?,?,?,?,?)
        `).run(id, fileName, createdAt, sizeBytes, integrityResult, JSON.stringify(rowCounts), message, createdBy);
      } finally {
        db.close();
      }
    } catch (recordError) {
      throw new AggregateError([error, recordError], "Backup recovery test failed and its error could not be recorded.");
    }
    throw new Error("Backup recovery test failed: " + message, { cause: error });
  } finally {
    if (sourceDb) sourceDb.close();
    if (restoreDirectory) await rm(restoreDirectory, { recursive: true, force: true });
  }
}

function createBackupManager(dbPath, backupDir) {
  let inFlight = null;
  return {
    run(createdBy = null) {
      if (!inFlight) {
        inFlight = performBackupRecoveryCheck(dbPath, backupDir, createdBy)
          .finally(() => { inFlight = null; });
      }
      return inFlight;
    },
    list() {
      const db = openDatabase(dbPath);
      try {
        return db.prepare(`
          SELECT id,status,file_name AS fileName,created_at AS createdAt,size_bytes AS sizeBytes,
            integrity_result AS integrityResult,row_counts_json AS rowCountsJson,error
          FROM backup_runs ORDER BY created_at DESC LIMIT 10
        `).all().map(row => ({
          id: row.id,
          status: row.status,
          fileName: row.fileName,
          createdAt: row.createdAt,
          sizeBytes: row.sizeBytes,
          integrityResult: row.integrityResult,
          rowCounts: JSON.parse(row.rowCountsJson),
          error: row.error
        }));
      } finally {
        db.close();
      }
    }
  };
}

function jsonResponse(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  persistIdempotencyResponse(res, status, body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function isIdempotentMutation(method, pathname) {
  if (method === "DELETE") return /^\/api\/purchasing\/reorder-queue\/[^/]+$/.test(pathname);
  if (method !== "POST") return false;
  return /^\/api\/(?:purchase-orders(?:\/[^/]+\/(?:approve|discard-draft|receive))?|purchasing\/reorder-queue|suppliers(?:\/[^/]+\/lead-time)?|supplier-payments|supplier-returns|sales\/[^/]+\/(?:payments|returns)|cash-closes|service\/jobs\/[^/]+\/(?:parts|invoice)|service\/invoices\/[^/]+\/payments)$/.test(pathname);
}

function beginIdempotentMutation(dbPath, req, res, pathname, body) {
  if (!isIdempotentMutation(req.method, pathname)) return false;
  const user = getUser(req, dbPath);
  if (!user) return false;
  const key = String(req.headers["idempotency-key"] || "");
  if (!/^[A-Za-z0-9._:-]{16,200}$/.test(key)) {
    jsonResponse(res, 400, { error: "A valid Idempotency-Key header is required for this operation." });
    return true;
  }
  const requestHash = createHash("sha256")
    .update(JSON.stringify([req.method, pathname, body === undefined ? null : body]))
    .digest("hex");
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = db.prepare(`
      SELECT request_hash AS requestHash,response_status AS responseStatus,response_json AS responseJson
      FROM idempotency_requests WHERE user_id=? AND idempotency_key=?
    `).get(user.id, key);
    if (existing) {
      db.exec("ROLLBACK");
      if (existing.requestHash !== requestHash) {
        jsonResponse(res, 409, { error: "Idempotency-Key was already used for a different request." });
      } else if (existing.responseStatus == null || existing.responseJson == null) {
        jsonResponse(res, 409, { error: "This operation is still processing; retry with the same Idempotency-Key." });
      } else {
        jsonResponse(res, existing.responseStatus, JSON.parse(existing.responseJson));
      }
      return true;
    }
    db.prepare(`
      INSERT INTO idempotency_requests
        (user_id,idempotency_key,request_hash,created_at)
      VALUES (?,?,?,?)
    `).run(user.id, key, requestHash, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
  res.idempotencyContext = { dbPath, userId: user.id, key };
  return false;
}

function persistIdempotencyResponse(res, status, body) {
  const context = res.idempotencyContext;
  if (!context || status >= 500) return;
  const db = openDatabase(context.dbPath);
  try {
    const result = db.prepare(`
      UPDATE idempotency_requests
      SET response_status=?,response_json=?,completed_at=?
      WHERE user_id=? AND idempotency_key=? AND response_status IS NULL
    `).run(status, body.toString("utf8"), Date.now(), context.userId, context.key);
    if (result.changes !== 1) {
      console.error("Could not persist the idempotency result for a completed mutation.");
    }
  } finally {
    db.close();
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("Request body exceeds 1 MB.");
    chunks.push(chunk);
  }
  if (!size) throw new Error("Request body is required.");
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("Request body must be a JSON object.");
  }
  return value;
}

function getUser(req, dbPath) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (token.length < 32 || token.length > 256) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const db = openDatabase(dbPath);
  try {
    return db.prepare(`
      SELECT u.id,u.username,u.display_name AS displayName,u.role
      FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>? AND u.active=1
    `).get(tokenHash, Date.now()) || null;
  } finally {
    db.close();
  }
}

function logAudit(db, userId, action, entity, entityId, details, createdAt = Date.now()) {
  db.prepare(`
    INSERT INTO audit_log (user_id,action,entity,entity_id,details,created_at)
    VALUES (?,?,?,?,?,?)
  `).run(userId, action, entity, entityId, JSON.stringify(details), createdAt);
}

function getAuditLog(dbPath, req, res, url) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can view the audit log." });
    return;
  }
  const search = String(url.searchParams.get("search") || "").trim().slice(0, 100);
  const from = String(url.searchParams.get("from") || "");
  const to = String(url.searchParams.get("to") || "");
  const validDate = value => !value || (/^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value + "T00:00:00Z")) &&
    new Date(Date.parse(value + "T00:00:00Z")).toISOString().slice(0, 10) === value);
  if (!validDate(from) || !validDate(to) || (from && to && from > to)) {
    jsonResponse(res, 400, { error: "Choose a valid audit-log date range." });
    return;
  }
  const start = from ? colomboDayBounds(from).start : 0;
  const end = to ? colomboDayBounds(to).end : Number.MAX_SAFE_INTEGER;
  const db = openDatabase(dbPath);
  try {
    const records = db.prepare(`
      SELECT a.id,a.action,a.entity,a.entity_id AS entityId,a.details,
        a.created_at AS createdAt,u.display_name AS actorName,u.username AS actorUsername,u.role AS actorRole
      FROM audit_log a JOIN users u ON u.id=a.user_id
      WHERE a.created_at>=? AND a.created_at<?
        AND (?='' OR instr(lower(a.action),lower(?))>0 OR instr(lower(a.entity),lower(?))>0
          OR instr(lower(a.entity_id),lower(?))>0 OR instr(lower(u.display_name),lower(?))>0
          OR instr(lower(u.username),lower(?))>0 OR instr(lower(a.details),lower(?))>0)
      ORDER BY a.id DESC LIMIT 250
    `).all(start, end, search, search, search, search, search, search, search)
      .map(record => ({ ...record, details: JSON.parse(record.details) }));
    jsonResponse(res, 200, { records, limit: 250 });
  } finally {
    db.close();
  }
}

function saveTaxSettings(dbPath, req, res, body) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can change tax settings." });
    return;
  }
  const mode = body.mode;
  const labourTaxPercent = body.labourTaxPercent;
  if (!["disabled", "inclusive", "exclusive"].includes(mode) ||
      !Number.isSafeInteger(labourTaxPercent) || labourTaxPercent < 0 || labourTaxPercent > 100) {
    jsonResponse(res, 400, { error: "Tax mode or service labour tax rate is invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const previous = getTaxSettings(db);
    db.prepare("INSERT INTO app_settings (key,value) VALUES ('tax_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(mode);
    db.prepare("INSERT INTO app_settings (key,value) VALUES ('labour_tax_percent',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(String(labourTaxPercent));
    logAudit(db, user.id, "tax_settings.updated", "tax_settings", "global", {
      previous, mode, labourTaxPercent
    });
    db.exec("COMMIT");
    jsonResponse(res, 200, { mode, labourTaxPercent });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function saveProductTax(dbPath, req, res, body, productId) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can change a part's tax details." });
    return;
  }
  const taxCode = body.taxCode == null ? "" : body.taxCode;
  const taxPercent = body.taxPercent;
  if (typeof taxCode !== "string" || taxCode.length > 30 ||
      !Number.isSafeInteger(taxPercent) || taxPercent < 0 || taxPercent > 100) {
    jsonResponse(res, 400, { error: "Part tax code or rate is invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const product = db.prepare("SELECT tax_code AS taxCode,tax_percent AS taxPercent FROM products WHERE id=?")
      .get(productId);
    if (!product) {
      jsonResponse(res, 404, { error: "Inventory part was not found." });
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE products SET tax_code=?,tax_percent=? WHERE id=?").run(taxCode.trim(), taxPercent, productId);
    logAudit(db, user.id, "product.tax_updated", "product", productId, {
      previous: product, taxCode: taxCode.trim(), taxPercent
    });
    db.exec("COMMIT");
    jsonResponse(res, 200, { id: productId, taxCode: taxCode.trim(), taxPercent });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function validateEventId(db, event) {
  const eventId = event?.eventId;
  if (typeof eventId !== "string" || eventId.length < 8 || eventId.length > 128) {
    throw new Error("Sync event has an invalid ID.");
  }
  return {
    eventId,
    alreadyProcessed: Boolean(db.prepare("SELECT 1 FROM sync_events WHERE event_id=?").get(eventId))
  };
}

function recordEvent(db, eventId, type, user) {
  db.prepare("INSERT INTO sync_events (event_id,event_type,user_id,received_at) VALUES (?,?,?,?)")
    .run(eventId, type, user.id, Date.now());
}

function applyProductEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const product = event.payload;
  if (!product || typeof product !== "object") throw new Error("Part details are missing.");
  for (const key of ["id", "name", "sku", "category", "rack"]) {
    if (typeof product[key] !== "string" || !product[key].trim() || product[key].length > 120) {
      throw new Error("Part " + key + " is invalid.");
    }
  }
  if (typeof product.barcode !== "string" || product.barcode.length > 256) throw new Error("Part barcode is invalid.");
  for (const key of ["stock", "minStock", "cost", "price"]) {
    if (!Number.isSafeInteger(product[key]) || product[key] < 0 ||
        (key === "minStock" && product[key] > 2_000_000) ||
        (key === "price" && product[key] > 100_000_000)) {
      throw new Error("Part " + key + " must be a valid non-negative whole number.");
    }
  }
  const taxCode = product.taxCode == null ? "" : product.taxCode;
  const taxPercent = product.taxPercent == null ? 0 : product.taxPercent;
  if (typeof taxCode !== "string" || taxCode.length > 30 ||
      !Number.isSafeInteger(taxPercent) || taxPercent < 0 || taxPercent > 100) {
    throw new Error("Part tax details are invalid.");
  }
  recordEvent(db, eventId, event.type, user);
  db.prepare(`
    INSERT INTO products (id,name,sku,barcode,category,rack,stock,min_stock,cost,price,tax_code,tax_percent)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    product.id, product.name.trim(), product.sku.trim(), product.barcode.trim(), product.category,
    product.rack.trim(), product.stock, product.minStock, product.cost, product.price, taxCode, taxPercent
  );
  logAudit(db, user.id, "product.created", "product", product.id, { sku: product.sku });
  return { eventId, conflicts: [] };
}

function applyProductPriceEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || typeof payload.id !== "string" || !payload.id.trim() ||
      !Number.isSafeInteger(payload.price) || payload.price < 0 || payload.price > 100_000_000 ||
      (payload.minStock != null && (!Number.isSafeInteger(payload.minStock) || payload.minStock < 0 || payload.minStock > 2_000_000))) {
    throw new Error("Part selling price or minimum stock is invalid.");
  }
  if (!db.prepare("SELECT 1 FROM products WHERE id=?").get(payload.id)) {
    throw new Error("Inventory item was not found.");
  }
  recordEvent(db, eventId, event.type, user);
  if (payload.minStock == null) {
    db.prepare("UPDATE products SET price=? WHERE id=?").run(payload.price, payload.id);
  } else {
    db.prepare("UPDATE products SET price=?,min_stock=? WHERE id=?").run(payload.price, payload.minStock, payload.id);
  }
  logAudit(db, user.id, "product.settings_changed", "product", payload.id, {
    price: payload.price, ...(payload.minStock == null ? {} : { minStock: payload.minStock })
  });
  return { eventId, conflicts: [] };
}

function applyProductBarcodeEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || typeof payload.id !== "string" || !payload.id.trim() ||
      typeof payload.barcode !== "string" || payload.barcode.length > 256) {
    throw new Error("Part barcode is invalid.");
  }
  if (!db.prepare("SELECT 1 FROM products WHERE id=?").get(payload.id)) {
    throw new Error("Inventory item was not found.");
  }
  const barcode = payload.barcode.trim();
  const duplicate = barcode && db.prepare(`
    SELECT 1 FROM products WHERE barcode=? COLLATE NOCASE AND id<>?
  `).get(barcode, payload.id);
  if (duplicate) throw new Error("That barcode or QR value is already assigned to another part.");
  recordEvent(db, eventId, event.type, user);
  db.prepare("UPDATE products SET barcode=? WHERE id=?").run(barcode, payload.id);
  logAudit(db, user.id, "product.barcode_changed", "product", payload.id, { barcode });
  return { eventId, conflicts: [] };
}

function applyStockAdjustmentEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || typeof payload.productId !== "string" || !Number.isSafeInteger(payload.change) || payload.change === 0) {
    throw new Error("Stock adjustment is invalid.");
  }
  const reason = String(payload.reason || "").trim();
  if (!reason || reason.length > 80 || String(payload.note || "").length > 300) {
    throw new Error("Stock adjustment reason or note is invalid.");
  }
  const product = db.prepare("SELECT stock,cost FROM products WHERE id=?").get(payload.productId);
  if (!product) throw new Error("Unknown inventory item: " + payload.productId);
  const newStock = product.stock + payload.change;
  if (!Number.isSafeInteger(newStock) || newStock < 0) throw new Error("Stock adjustment cannot reduce inventory below zero.");
  recordEvent(db, eventId, event.type, user);
  db.prepare("UPDATE products SET stock=? WHERE id=?").run(newStock, payload.productId);
  db.prepare(`
    INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(randomUUID(), payload.productId, "adjustment: " + reason, payload.change, product.cost, eventId, Date.now(), user.id);
  logAudit(db, user.id, "stock.adjusted", "product", payload.productId, {
    change: payload.change, reason, note: String(payload.note || "")
  });
  return { eventId, conflicts: [] };
}

function applyConflictResolutionEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || !Number.isSafeInteger(payload.conflictId) ||
      !Number.isSafeInteger(payload.physicalCount) || payload.physicalCount < 0) {
    throw new Error("Conflict resolution count is invalid.");
  }
  const conflict = db.prepare("SELECT product_id,resolved_at FROM stock_conflicts WHERE id=?")
    .get(payload.conflictId);
  if (!conflict) throw new Error("Stock conflict was not found.");
  recordEvent(db, eventId, event.type, user);
  if (!conflict.resolved_at) {
    const product = db.prepare("SELECT stock,cost FROM products WHERE id=?").get(conflict.product_id);
    db.prepare("UPDATE products SET stock=? WHERE id=?").run(payload.physicalCount, conflict.product_id);
    db.prepare(`
      INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(randomUUID(), conflict.product_id, "stock count correction", payload.physicalCount - product.stock, product.cost, eventId, Date.now(), user.id);
    db.prepare("UPDATE stock_conflicts SET resolved_at=? WHERE id=?").run(Date.now(), payload.conflictId);
    logAudit(db, user.id, "stock.conflict_resolved", "stock_conflict", String(payload.conflictId), {
      physicalCount: payload.physicalCount
    });
  }
  return { eventId, conflicts: [] };
}

function applyJobCreateEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const job = event.payload;
  if (!job || typeof job !== "object") throw new Error("Job card details are missing.");
  const supervisor = job.supervisor == null ? "" : job.supervisor;
  if (typeof supervisor !== "string" || supervisor.length > 500) {
    throw new Error("Job card supervisor is invalid.");
  }
  for (const key of ["id", "customer", "phone", "vehicle", "registration", "concern", "mechanic"]) {
    const maxLength = key === "concern" ? 4000 : 500;
    if (typeof job[key] !== "string" || !job[key].trim() || job[key].length > maxLength) {
      throw new Error("Job card " + key + " is invalid.");
    }
  }
  const normalizedPhone = job.phone.trim().replace(/[\s().-]/g, "");
  if (!/^\+?\d{7,15}$/.test(normalizedPhone)) {
    throw new Error("Job card phone number is invalid.");
  }
  const estimateItems = job.estimateItems == null ? [] : job.estimateItems;
  if (!Array.isArray(estimateItems) || estimateItems.length > 20) {
    throw new Error("Job estimate items are invalid.");
  }
  const estimateItemIds = new Set();
  let itemizedEstimate = 0;
  for (const item of estimateItems) {
    if (!item || typeof item.serviceItemId !== "string" || !item.serviceItemId ||
        item.serviceItemId.length > 128 || estimateItemIds.has(item.serviceItemId) ||
        typeof item.name !== "string" || !item.name.trim() || item.name.length > 120 ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000 ||
        !Number.isSafeInteger(item.unitPrice) || item.unitPrice < 0 || item.unitPrice > 100_000_000 ||
        !db.prepare("SELECT 1 FROM service_catalog WHERE id=?").get(item.serviceItemId)) {
      throw new Error("A job estimate item is invalid or no longer exists in the service menu.");
    }
    estimateItemIds.add(item.serviceItemId);
    itemizedEstimate += item.quantity * item.unitPrice;
    if (!Number.isSafeInteger(itemizedEstimate) || itemizedEstimate > 100_000_000) {
      throw new Error("Job estimate exceeds the allowed amount.");
    }
  }
  const odometerKm = job.odometerKm == null ? 0 : job.odometerKm;
  if (!Number.isSafeInteger(job.estimate) || job.estimate < 0 ||
      !Number.isSafeInteger(odometerKm) || odometerKm < 0 || odometerKm > 2_000_000 ||
      !Number.isSafeInteger(job.createdAt) || !Number.isSafeInteger(job.dueAt)) {
    throw new Error("Job estimate or dates are invalid.");
  }
  if (estimateItems.length && itemizedEstimate !== job.estimate) {
    throw new Error("Job estimate total does not match the selected service items.");
  }
  const registration = job.registration.trim().toUpperCase();
  recordEvent(db, eventId, event.type, user);
  db.prepare(`
    INSERT INTO jobs (id,customer,phone,vehicle,registration,concern,mechanic,supervisor,status,estimate,created_at,due_at,created_by,odometer_km)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(job.id, job.customer.trim(), job.phone.trim(), job.vehicle.trim(), registration,
    job.concern.trim(), job.mechanic.trim(), supervisor.trim(), "Pending", job.estimate, job.createdAt, job.dueAt, user.id, odometerKm);
  const insertEstimateItem = db.prepare(`
    INSERT INTO job_estimate_items (job_id,service_item_id,name,quantity,unit_price)
    VALUES (?,?,?,?,?)
  `);
  for (const item of estimateItems) {
    insertEstimateItem.run(job.id, item.serviceItemId, item.name.trim(), item.quantity, item.unitPrice);
  }
  db.prepare(`
    INSERT INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(registration) DO UPDATE SET
      customer=excluded.customer,phone=excluded.phone,make_model=excluded.make_model,
      current_mileage=MAX(vehicles.current_mileage,excluded.current_mileage),updated_at=excluded.updated_at
  `).run(registration, job.customer.trim(), job.phone.trim(), job.vehicle.trim(), odometerKm, job.createdAt);
  logAudit(db, user.id, "job.created", "job", job.id, {
    registration, odometerKm, supervisor: supervisor.trim(), estimate: job.estimate, estimateItemCount: estimateItems.length
  });
  return { eventId, conflicts: [] };
}

function applyJobStatusEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || typeof payload.id !== "string" || payload.status !== "In Progress") {
    throw new Error("Job status update is invalid.");
  }
  const job = db.prepare("SELECT mechanic,status,deleted_at AS deletedAt FROM jobs WHERE id=?").get(payload.id);
  if (!job) throw new Error("Job card was not found on the server.");
  if (job.deletedAt != null) throw new Error("Deleted job cards cannot be changed.");
  if (job.status === "Completed" || db.prepare("SELECT 1 FROM service_invoices WHERE job_id=?").get(payload.id)) {
    throw new Error("A job is completed only when its final bill is created.");
  }
  if (user.role === "mechanic" && job.mechanic.toLowerCase() !== user.displayName.toLowerCase()) {
    throw new Error("Mechanics can update only their assigned jobs.");
  }
  recordEvent(db, eventId, event.type, user);
  if (job.status !== "In Progress") {
    db.prepare("UPDATE jobs SET status='In Progress',completed_at=NULL WHERE id=?").run(payload.id);
    logAudit(db, user.id, "job.status_changed", "job", payload.id, {
      previousStatus: job.status, status: "In Progress"
    });
  }
  return { eventId, conflicts: [] };
}

function applyJobMechanicEvent(db, event, user) {
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || typeof payload.id !== "string" || !payload.id.trim() ||
      typeof payload.mechanic !== "string" || !payload.mechanic.trim() || payload.mechanic.length > 500) {
    throw new Error("Job mechanic assignment is invalid.");
  }
  const job = db.prepare("SELECT mechanic,status,deleted_at AS deletedAt FROM jobs WHERE id=?").get(payload.id);
  if (!job) throw new Error("Job card was not found on the server.");
  if (job.deletedAt != null) throw new Error("Deleted job cards cannot be changed.");
  if (job.status === "Completed" || db.prepare("SELECT 1 FROM service_invoices WHERE job_id=?").get(payload.id)) {
    throw new Error("Mechanic assignment cannot be changed after the job is completed or invoiced.");
  }
  const mechanic = payload.mechanic.trim();
  recordEvent(db, eventId, event.type, user);
  if (mechanic !== job.mechanic) {
    db.prepare("UPDATE jobs SET mechanic=? WHERE id=?").run(mechanic, payload.id);
    logAudit(db, user.id, "job.mechanic_changed", "job", payload.id, {
      previousMechanic: job.mechanic, mechanic
    });
  }
  return { eventId, conflicts: [] };
}

function applySyncEvent(db, event, user) {
  if (!canSyncEvent(user.role, event)) throw new Error("Your role cannot sync this event type.");
  if (event.type === "sale") return applySaleEvent(db, event, user);
  if (event.type === "product.create") return applyProductEvent(db, event, user);
  if (event.type === "product.price.update") return applyProductPriceEvent(db, event, user);
  if (event.type === "product.barcode.update") return applyProductBarcodeEvent(db, event, user);
  if (event.type === "stock.adjust") return applyStockAdjustmentEvent(db, event, user);
  if (event.type === "stock.conflict.resolve") return applyConflictResolutionEvent(db, event, user);
  if (event.type === "job.create") return applyJobCreateEvent(db, event, user);
  if (event.type === "job.mechanic") return applyJobMechanicEvent(db, event, user);
  return applyJobStatusEvent(db, event, user);
}

function canSyncEvent(role, event) {
  const permissions = {
    sale: ["owner", "cashier"],
    "product.create": ["owner", "storekeeper"],
    "product.price.update": ["owner", "storekeeper"],
    "product.barcode.update": ["owner", "storekeeper"],
    "stock.adjust": ["owner", "storekeeper"],
    "stock.conflict.resolve": ["owner", "storekeeper"],
    "job.create": ["owner", "supervisor"],
    "job.mechanic": ["owner", "supervisor"],
    "job.status": ["owner", "supervisor", "mechanic"]
  };
  return Boolean(event && permissions[event.type]?.includes(role));
}

function applySaleEvent(db, event, user) {
  if (!event || typeof event !== "object" || event.type !== "sale") throw new Error("Unsupported sync event.");
  const { eventId, alreadyProcessed } = validateEventId(db, event);
  if (alreadyProcessed) return { eventId, conflicts: [] };
  const payload = event.payload;
  if (!payload || typeof payload !== "object") throw new Error("Sale payload is missing.");
  if (typeof payload.id !== "string" || payload.id.length < 3 || payload.id.length > 80) {
    throw new Error("Sale ID is invalid.");
  }
  const customer = String(payload.customer || "Walk-in customer").trim().slice(0, 120);
  if (!customer || !ALLOWED_PAYMENT_METHODS.has(payload.method)) throw new Error("Sale customer or payment method is invalid.");
  if (!Number.isSafeInteger(payload.date) || payload.date < 0) throw new Error("Sale date is invalid.");
  if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > 100) {
    throw new Error("Sale must contain between 1 and 100 items.");
  }
  if (db.prepare("SELECT 1 FROM sales WHERE id=?").get(payload.id)) throw new Error("Sale ID already exists.");
  const settings = getTaxSettings(db);
  const taxMode = payload.taxMode == null ? settings.mode : payload.taxMode;
  if (!["disabled", "inclusive", "exclusive"].includes(taxMode)) throw new Error("Sale tax mode is invalid.");
  if (taxMode !== settings.mode) {
    throw new Error("Tax settings changed; reload and review the sale before syncing.");
  }
  const parsedItems = [];
  const taxLines = [];
  for (const item of payload.items) {
    if (!item || typeof item.productId !== "string") throw new Error("Sale item is invalid.");
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000) {
      throw new Error("Sale item quantity is invalid.");
    }
    if (!Number.isSafeInteger(item.price) || item.price < 0) throw new Error("Sale item price is invalid.");
    const product = db.prepare("SELECT id,stock,price,cost,tax_percent AS taxPercent FROM products WHERE id=?").get(item.productId);
    if (!product) throw new Error("Unknown inventory item: " + item.productId);
    if (product.price <= 0) throw new Error("Part does not have a selling price yet.");
    if (item.price !== product.price) throw new Error("Part price changed; review the sale before syncing.");
    const amount = item.quantity * item.price;
    if (!Number.isSafeInteger(amount)) throw new Error("Sale item amount exceeds the allowed limit.");
    taxLines.push({ amount, taxPercent: product.taxPercent });
    parsedItems.push({ ...item, available: product.stock, unitCost: product.cost, taxPercent: product.taxPercent });
  }
  const calculated = calculateTaxLines(taxLines, taxMode);
  const total = calculated.total;
  if (total > 100_000_000) throw new Error("Sale total exceeds the allowed limit.");
  if (payload.total !== total) throw new Error("Sale total does not match the configured tax calculation.");
  const paymentAmount = payload.paymentAmount == null ? total : payload.paymentAmount;
  if (!Number.isSafeInteger(paymentAmount) || paymentAmount < 0 || paymentAmount > total) {
    throw new Error("Initial sale payment must be between zero and the sale total.");
  }

  recordEvent(db, eventId, "sale", user);
  db.prepare(`
    INSERT INTO sales (id,customer,total,subtotal,tax_total,tax_mode,method,sold_at,user_id)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(payload.id, customer, total, calculated.subtotal, calculated.taxTotal, taxMode,
    payload.method, payload.date, user.id);

  const conflicts = [];
  const saleItem = db.prepare(`
    INSERT INTO sale_items
      (sale_id,product_id,quantity,unit_price,unit_cost,tax_percent,tax_amount,line_subtotal,line_total)
    VALUES (?,?,?,?,?,?,?,?,?)
  `);
  const movement = db.prepare(`
    INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
    VALUES (?,?, 'sale', ?,?,?,?,?)
  `);
  const stockUpdate = db.prepare("UPDATE products SET stock=? WHERE id=?");
  const conflictInsert = db.prepare(`
    INSERT INTO stock_conflicts (event_id,product_id,requested,available) VALUES (?,?,?,?)
  `);
  for (let index = 0; index < parsedItems.length; index += 1) {
    const item = parsedItems[index];
    const taxLine = calculated.items[index];
    saleItem.run(payload.id, item.productId, item.quantity, item.price, item.unitCost,
      item.taxPercent, taxLine.taxAmount, taxLine.subtotal, taxLine.total);
    movement.run(randomUUID(), item.productId, -item.quantity, item.unitCost, payload.id, payload.date, user.id);
    if (item.quantity > item.available) {
      stockUpdate.run(0, item.productId);
      const conflict = conflictInsert.run(eventId, item.productId, item.quantity, item.available);
      conflicts.push({ id: Number(conflict.lastInsertRowid), productId: item.productId, requested: item.quantity, available: item.available });
    } else {
      stockUpdate.run(item.available - item.quantity, item.productId);
    }
    if (paymentAmount > 0) {
      db.prepare(`
        INSERT INTO sale_ledger (id,sale_id,entry_type,amount,method,recorded_at,note,user_id)
        VALUES (?,?,'payment',?,?,?,'Initial sale payment',?)
      `).run(randomUUID(), payload.id, paymentAmount, payload.method, payload.date, user.id);
    }
  }
  logAudit(db, user.id, "sale.synced", "sale", payload.id, {
    method: payload.method, total, subtotal: calculated.subtotal, taxTotal: calculated.taxTotal, taxMode
  });
  return { eventId, conflicts };
}

function createUser(dbPath, req, res, body) {
  const owner = getUser(req, dbPath);
  if (!owner) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (owner.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can create user accounts." });
    return;
  }
  const username = String(body.username || "").trim();
  const displayName = String(body.displayName || "").trim();
  if (!username || username.length > 80 || !displayName || displayName.length > 120) {
    jsonResponse(res, 400, { error: "A valid username and display name are required." });
    return;
  }
  if (!ROLES.has(body.role) || body.role === "owner") {
    jsonResponse(res, 400, { error: "Choose a supported non-owner role." });
    return;
  }
  if (typeof body.password !== "string" || body.password.length < 12 || body.password.length > 1024) {
    jsonResponse(res, 400, { error: "Password must be at least 12 characters." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const result = db.prepare(`
      INSERT INTO users (username,display_name,role,password_hash,created_at)
      VALUES (?,?,?,?,?)
    `).run(username, displayName, body.role, hashPassword(body.password), Date.now());
    logAudit(db, owner.id, "user.created", "user", String(result.lastInsertRowid), { username, role: body.role });
    jsonResponse(res, 201, { id: Number(result.lastInsertRowid), username, displayName, role: body.role });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      jsonResponse(res, 409, { error: "That username already exists." });
    } else {
      throw error;
    }
  } finally {
    db.close();
  }
}

function purchasingUser(req, dbPath, res) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return null;
  }
  if (!["owner", "storekeeper"].includes(user.role)) {
    jsonResponse(res, 403, { error: "Purchasing access is limited to owners and storekeepers." });
    return null;
  }
  return user;
}

function reorderSuggestions(db, now = Date.now()) {
  const lookbackStart = now - REORDER_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const soldByProduct = new Map(db.prepare(`
    SELECT si.product_id AS productId,SUM(si.quantity) AS quantity
    FROM sale_items si JOIN sales s ON s.id=si.sale_id
    WHERE s.sold_at>=? AND s.sold_at<=?
    GROUP BY si.product_id
  `).all(lookbackStart, now).map(row => [row.productId, row.quantity]));
  const returnedByProduct = new Map(db.prepare(`
    SELECT sri.product_id AS productId,SUM(sri.quantity) AS quantity
    FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.return_id
    WHERE sr.returned_at>=? AND sr.returned_at<=?
    GROUP BY sri.product_id
  `).all(lookbackStart, now).map(row => [row.productId, row.quantity]));
  const onOrderByProduct = new Map(db.prepare(`
    SELECT poi.product_id AS productId,SUM(poi.quantity-poi.received_quantity) AS quantity
    FROM purchase_order_items poi JOIN purchase_orders po ON po.id=poi.purchase_order_id
    WHERE po.is_draft=0 AND po.status IN ('Ordered','Partially Received')
      AND poi.quantity>poi.received_quantity
    GROUP BY poi.product_id
  `).all().map(row => [row.productId, row.quantity]));
  const draftByProduct = new Map(db.prepare(`
    SELECT poi.product_id AS productId,SUM(poi.quantity-poi.received_quantity) AS quantity
    FROM purchase_order_items poi JOIN purchase_orders po ON po.id=poi.purchase_order_id
    WHERE po.is_draft=1 AND poi.quantity>poi.received_quantity
    GROUP BY poi.product_id
  `).all().map(row => [row.productId, row.quantity]));
  const latestSuppliers = new Map();
  for (const row of db.prepare(`
    SELECT poi.product_id AS productId,s.id AS supplierId,s.name AS supplierName,
      s.lead_time_days AS leadTimeDays
    FROM purchase_order_items poi
    JOIN purchase_orders po ON po.id=poi.purchase_order_id
    JOIN suppliers s ON s.id=po.supplier_id
    WHERE po.is_draft=0 AND po.status<>'Cancelled'
    ORDER BY po.ordered_at DESC
  `).all()) {
    if (!latestSuppliers.has(row.productId)) latestSuppliers.set(row.productId, row);
  }
  const recommendations = [];
  for (const product of db.prepare(`
    SELECT id AS productId,name,sku,stock,min_stock AS minStock,cost
    FROM products ORDER BY name COLLATE NOCASE
  `).all()) {
    const soldQuantity = Math.max(0, (soldByProduct.get(product.productId) || 0) -
      (returnedByProduct.get(product.productId) || 0));
    const averageDailyDemand = soldQuantity / REORDER_LOOKBACK_DAYS;
    const preferredSupplier = latestSuppliers.get(product.productId) || null;
    const leadTimeDays = preferredSupplier
      ? preferredSupplier.leadTimeDays
      : DEFAULT_SUPPLIER_LEAD_TIME_DAYS;
    const onOrderQuantity = onOrderByProduct.get(product.productId) || 0;
    const draftQuantity = draftByProduct.get(product.productId) || 0;
    const targetStock = Math.max(
      product.minStock,
      Math.ceil(averageDailyDemand * (leadTimeDays + REORDER_BUFFER_DAYS))
    );
    const suggestedQuantity = Math.max(0, targetStock - product.stock - onOrderQuantity - draftQuantity);
    if (!suggestedQuantity) continue;
    recommendations.push({
      ...product,
      soldLast90Days: soldQuantity,
      averageDailyDemand: Math.round(averageDailyDemand * 100) / 100,
      onOrderQuantity,
      draftQuantity,
      targetStock,
      suggestedQuantity,
      leadTimeDays,
      leadTimeSource: preferredSupplier ? "Supplier setting" : "Default estimate",
      supplierId: preferredSupplier ? preferredSupplier.supplierId : null,
      supplierName: preferredSupplier ? preferredSupplier.supplierName : null,
      daysOfStock: averageDailyDemand > 0
        ? Math.floor(product.stock / averageDailyDemand)
        : null,
      reason: product.stock + onOrderQuantity < product.minStock
        ? "Below minimum stock"
        : "Demand during delivery lead time and buffer"
    });
  }
  recommendations.sort((left, right) =>
    (left.daysOfStock ?? Number.MAX_SAFE_INTEGER) - (right.daysOfStock ?? Number.MAX_SAFE_INTEGER) ||
    right.suggestedQuantity - left.suggestedQuantity ||
    left.name.localeCompare(right.name, "en", { sensitivity: "base" })
  );
  return {
    policy: {
      lookbackDays: REORDER_LOOKBACK_DAYS,
      bufferDays: REORDER_BUFFER_DAYS,
      defaultLeadTimeDays: DEFAULT_SUPPLIER_LEAD_TIME_DAYS
    },
    items: recommendations
  };
}

function purchasingData(db) {
  const suppliers = db.prepare(`
    SELECT s.id,s.name,s.contact_name AS contactName,s.phone,s.email,s.address,
      s.lead_time_days AS leadTimeDays,s.opening_balance AS openingBalance,s.created_at AS createdAt,
      s.opening_balance
        + COALESCE((SELECT SUM(gr.total) FROM goods_receipts gr WHERE gr.supplier_id=s.id),0)
        - COALESCE((SELECT SUM(sp.amount) FROM supplier_payments sp WHERE sp.supplier_id=s.id),0)
        - COALESCE((SELECT SUM(sr.total) FROM supplier_returns sr WHERE sr.supplier_id=s.id),0) AS balance
    FROM suppliers s ORDER BY s.name COLLATE NOCASE
  `).all();
  const orders = db.prepare(`
    SELECT po.id,po.supplier_id AS supplierId,s.name AS supplierName,po.status,
      po.is_draft AS isDraft,po.approved_at AS approvedAt,
      po.ordered_at AS orderedAt,po.expected_at AS expectedAt,po.notes,
      COALESCE(SUM(poi.quantity*poi.unit_cost),0) AS orderedTotal,
      COALESCE(SUM(poi.received_quantity*poi.unit_cost),0) AS receivedTotal
    FROM purchase_orders po
    JOIN suppliers s ON s.id=po.supplier_id
    LEFT JOIN purchase_order_items poi ON poi.purchase_order_id=po.id
    GROUP BY po.id ORDER BY po.ordered_at DESC
  `).all();
  const items = db.prepare(`
    SELECT poi.id,poi.purchase_order_id AS purchaseOrderId,poi.product_id AS productId,
      p.name AS productName,p.sku,poi.quantity,poi.received_quantity AS receivedQuantity,
      poi.unit_cost AS unitCost,
      poi.received_quantity-COALESCE((SELECT SUM(sri.quantity) FROM supplier_return_items sri
        WHERE sri.purchase_order_item_id=poi.id),0) AS returnableQuantity
    FROM purchase_order_items poi JOIN products p ON p.id=poi.product_id
  `).all();
  const itemsByOrder = new Map();
  for (const item of items) {
    if (!itemsByOrder.has(item.purchaseOrderId)) itemsByOrder.set(item.purchaseOrderId, []);
    itemsByOrder.get(item.purchaseOrderId).push(item);
  }
  const receipts = db.prepare(`
    SELECT gr.id,gr.purchase_order_id AS purchaseOrderId,s.name AS supplierName,
      gr.received_at AS receivedAt,gr.reference,gr.note,gr.total
    FROM goods_receipts gr JOIN suppliers s ON s.id=gr.supplier_id
    ORDER BY gr.received_at DESC LIMIT 100
  `).all();
  const payments = db.prepare(`
    SELECT sp.id,sp.supplier_id AS supplierId,s.name AS supplierName,
      sp.purchase_order_id AS purchaseOrderId,sp.amount,sp.method,sp.reference,
      sp.paid_at AS paidAt,sp.note
    FROM supplier_payments sp JOIN suppliers s ON s.id=sp.supplier_id
    ORDER BY sp.paid_at DESC LIMIT 100
  `).all();
  const returns = db.prepare(`
    SELECT sr.id,sr.supplier_id AS supplierId,s.name AS supplierName,
      sr.purchase_order_id AS purchaseOrderId,sr.returned_at AS returnedAt,
      sr.reference,sr.reason,sr.total
    FROM supplier_returns sr JOIN suppliers s ON s.id=sr.supplier_id
    ORDER BY sr.returned_at DESC LIMIT 100
  `).all();
  const lowStockProducts = db.prepare(`
    SELECT id AS productId,name,sku,stock,cost
    FROM products WHERE stock<=5
    ORDER BY stock,name COLLATE NOCASE
  `).all();
  const grnQueue = db.prepare(`
    SELECT p.id AS productId,p.name,p.sku,p.stock,q.added_at AS addedAt
    FROM grn_order_queue q JOIN products p ON p.id=q.product_id
    ORDER BY q.added_at,q.product_id
  `).all();
  return {
    suppliers,
    orders: orders.map(order => ({ ...order, items: itemsByOrder.get(order.id) || [] })),
    reorderSuggestions: reorderSuggestions(db),
    lowStockProducts,
    grnQueue,
    receipts,
    payments,
    returns
  };
}

function changeOwnPassword(dbPath, req, res, body) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (typeof body.currentPassword !== "string" || typeof body.newPassword !== "string" ||
      body.currentPassword.length > 1024 || body.newPassword.length < 12 || body.newPassword.length > 1024) {
    jsonResponse(res, 400, { error: "Enter your current password and a new password of at least 12 characters." });
    return;
  }
  const token = String(req.headers.authorization || "").slice(7).trim();
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const account = db.prepare("SELECT password_hash AS passwordHash FROM users WHERE id=? AND active=1").get(user.id);
    if (!account || !verifyPassword(body.currentPassword, account.passwordHash)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Current password is incorrect." });
      return;
    }
    if (verifyPassword(body.newPassword, account.passwordHash)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Choose a new password different from your current password." });
      return;
    }
    db.prepare("UPDATE users SET password_hash=? WHERE id=?")
      .run(hashPassword(body.newPassword), user.id);
    db.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?")
      .run(user.id, tokenHash);
    logAudit(db, user.id, "user.password_changed", "user", String(user.id), {});
    db.exec("COMMIT");
    jsonResponse(res, 200, { ok: true });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function addLowStockToGrnQueue(dbPath, req, res, body) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const productId = String(body.productId || "");
  if (!productId || productId.length > 100) {
    jsonResponse(res, 400, { error: "Select a valid inventory part." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const product = db.prepare("SELECT id,name,sku,stock FROM products WHERE id=?").get(productId);
    if (!product) {
      jsonResponse(res, 404, { error: "Inventory part was not found." });
      return;
    }
    if (product.stock > 5) {
      jsonResponse(res, 409, { error: "This part is no longer at or below the 5-unit reorder threshold." });
      return;
    }
    const now = Date.now();
    const inserted = db.prepare(`
      INSERT INTO grn_order_queue (product_id,quantity,added_at,added_by,updated_at)
      VALUES (?,NULL,?,?,?) ON CONFLICT(product_id) DO NOTHING
    `).run(productId, now, user.id, now);
    if (inserted.changes) {
      logAudit(db, user.id, "grn_queue.item_added", "product", productId, {
        sku: product.sku, stock: product.stock
      }, now);
    }
    const queueItem = db.prepare(`
      SELECT product_id AS productId,added_at AS addedAt
      FROM grn_order_queue WHERE product_id=?
    `).get(productId);
    jsonResponse(res, inserted.changes ? 201 : 200, { ...product, ...queueItem, added: Boolean(inserted.changes) });
  } finally {
    db.close();
  }
}

function removeGrnQueueItem(dbPath, req, res, productId) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    const queued = db.prepare("SELECT product_id FROM grn_order_queue WHERE product_id=?").get(productId);
    if (!queued) {
      jsonResponse(res, 404, { error: "Part was not found in the client order list." });
      return;
    }
    db.prepare("DELETE FROM grn_order_queue WHERE product_id=?").run(productId);
    logAudit(db, user.id, "grn_queue.item_removed", "product", productId, {});
    jsonResponse(res, 200, { productId, removed: true });
  } finally {
    db.close();
  }
}

function getPurchasingData(dbPath, req, res) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    jsonResponse(res, 200, purchasingData(db));
  } finally {
    db.close();
  }
}

function createSupplier(dbPath, req, res, body) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const name = String(body.name || "").trim();
  const contactName = String(body.contactName || "").trim();
  const phone = String(body.phone || "").trim();
  const email = String(body.email || "").trim();
  const address = String(body.address || "").trim();
  const leadTimeDays = body.leadTimeDays == null ? DEFAULT_SUPPLIER_LEAD_TIME_DAYS : body.leadTimeDays;
  const openingBalance = body.openingBalance == null ? 0 : body.openingBalance;
  if (!name || name.length > 160 || contactName.length > 120 || phone.length > 60 ||
      email.length > 160 || address.length > 500 ||
      !Number.isSafeInteger(leadTimeDays) || leadTimeDays < 1 || leadTimeDays > 365 ||
      !Number.isSafeInteger(openingBalance) || openingBalance < 0 || openingBalance > 100_000_000) {
    jsonResponse(res, 400, { error: "Supplier details or opening balance are invalid." });
    return;
  }
  const id = randomUUID();
  const createdAt = Date.now();
  const db = openDatabase(dbPath);
  try {
    db.prepare(`
      INSERT INTO suppliers (id,name,contact_name,phone,email,address,lead_time_days,opening_balance,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(id, name, contactName, phone, email, address, leadTimeDays, openingBalance, createdAt);
    logAudit(db, user.id, "supplier.created", "supplier", id, { name, openingBalance, leadTimeDays });
    jsonResponse(res, 201, { supplier: { id, name, contactName, phone, email, address, leadTimeDays, openingBalance, balance: openingBalance, createdAt } });
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      jsonResponse(res, 409, { error: "A supplier with that name already exists." });
    } else {
      throw error;
    }
  } finally {
    db.close();
  }
}

function updateSupplierLeadTime(dbPath, req, res, body, supplierId) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const leadTimeDays = body.leadTimeDays;
  if (!Number.isSafeInteger(leadTimeDays) || leadTimeDays < 1 || leadTimeDays > 365) {
    jsonResponse(res, 400, { error: "Supplier lead time must be a whole number from 1 to 365 days." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const supplier = db.prepare("SELECT id,name FROM suppliers WHERE id=?").get(supplierId);
    if (!supplier) {
      jsonResponse(res, 404, { error: "Supplier was not found." });
      return;
    }
    db.prepare("UPDATE suppliers SET lead_time_days=? WHERE id=?").run(leadTimeDays, supplierId);
    logAudit(db, user.id, "supplier.lead_time_updated", "supplier", supplierId, { leadTimeDays });
    jsonResponse(res, 200, { supplierId, leadTimeDays });
  } finally {
    db.close();
  }
}

function createPurchaseOrder(dbPath, req, res, body) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const isDraft = body.draft === true;
  const supplierId = String(body.supplierId || "");
  const notes = String(body.notes || "").trim();
  const expectedAt = body.expectedAt == null || body.expectedAt === "" ? null : body.expectedAt;
  if (!supplierId || notes.length > 500 ||
      (expectedAt !== null && (!Number.isSafeInteger(expectedAt) || expectedAt < 0)) ||
      !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    jsonResponse(res, 400, { error: "Purchase order details are invalid." });
    return;
  }
  const products = new Set();
  let orderedTotal = 0;
  for (const item of body.items) {
    if (!item || typeof item.productId !== "string" ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100_000 ||
        !Number.isSafeInteger(item.unitCost) || item.unitCost < 0 || item.unitCost > 100_000_000 ||
        products.has(item.productId)) {
      jsonResponse(res, 400, { error: "Each purchase order line must have a unique part, positive quantity, and valid unit cost." });
      return;
    }
    products.add(item.productId);
    orderedTotal += item.quantity * item.unitCost;
  }
  if (!Number.isSafeInteger(orderedTotal) || orderedTotal > 100_000_000) {
    jsonResponse(res, 400, { error: "Purchase order total exceeds the allowed limit." });
    return;
  }
  const id = randomUUID();
  const orderedAt = Date.now();
  const db = openDatabase(dbPath);
  try {
    if (!db.prepare("SELECT 1 FROM suppliers WHERE id=?").get(supplierId)) {
      jsonResponse(res, 400, { error: "Select an existing supplier." });
      return;
    }
    for (const item of body.items) {
      if (!db.prepare("SELECT 1 FROM products WHERE id=?").get(item.productId)) {
        jsonResponse(res, 400, { error: "One or more purchase order parts do not exist in inventory." });
        return;
      }
    }
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`
      INSERT INTO purchase_orders
        (id,supplier_id,status,ordered_at,expected_at,notes,created_by,is_draft,approved_by,approved_at)
      VALUES (?,?,'Ordered',?,?,?,?,?,?,?)
    `).run(id, supplierId, orderedAt, expectedAt, notes, user.id, isDraft ? 1 : 0,
      isDraft ? null : user.id, isDraft ? null : orderedAt);
    const insertItem = db.prepare(`
      INSERT INTO purchase_order_items (id,purchase_order_id,product_id,quantity,unit_cost)
      VALUES (?,?,?,?,?)
    `);
    for (const item of body.items) insertItem.run(randomUUID(), id, item.productId, item.quantity, item.unitCost);
    logAudit(db, user.id, isDraft ? "purchase_order.draft_created" : "purchase_order.created",
      "purchase_order", id, { supplierId, orderedTotal, requiresOwnerApproval: isDraft });
    db.exec("COMMIT");
    jsonResponse(res, 201, { id, status: isDraft ? "Draft" : "Ordered", orderedAt, orderedTotal });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function approveDraftPurchaseOrder(dbPath, req, res, orderId) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can approve a reorder draft." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const order = db.prepare("SELECT id,is_draft,status FROM purchase_orders WHERE id=?").get(orderId);
    if (!order) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Purchase order was not found." });
      return;
    }
    if (!order.is_draft || order.status !== "Ordered") {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "This purchase order is not awaiting approval." });
      return;
    }
    const approvedAt = Date.now();
    db.prepare("UPDATE purchase_orders SET is_draft=0,approved_by=?,approved_at=? WHERE id=?")
      .run(user.id, approvedAt, orderId);
    logAudit(db, user.id, "purchase_order.reorder_approved", "purchase_order", orderId, {
      approvedAt
    });
    db.exec("COMMIT");
    jsonResponse(res, 200, { id: orderId, status: "Ordered", approvedAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function discardDraftPurchaseOrder(dbPath, req, res, orderId) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can discard a reorder draft." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const order = db.prepare("SELECT id,is_draft FROM purchase_orders WHERE id=?").get(orderId);
    if (!order) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Purchase order was not found." });
      return;
    }
    if (!order.is_draft) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "Only an unapproved draft can be discarded." });
      return;
    }
    db.prepare("UPDATE purchase_orders SET is_draft=0,status='Cancelled' WHERE id=?").run(orderId);
    logAudit(db, user.id, "purchase_order.reorder_discarded", "purchase_order", orderId, {});
    db.exec("COMMIT");
    jsonResponse(res, 200, { id: orderId, status: "Cancelled" });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function receivePurchaseOrder(dbPath, req, res, body, orderId) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const reference = String(body.reference || "").trim();
  const note = String(body.note || "").trim();
  if (reference.length > 120 || note.length > 500 ||
      !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    jsonResponse(res, 400, { error: "Goods receipt details are invalid." });
    return;
  }
  const lineIds = new Set();
  for (const item of body.items) {
    if (!item || typeof item.purchaseItemId !== "string" ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100_000 ||
        lineIds.has(item.purchaseItemId)) {
      jsonResponse(res, 400, { error: "Each received line must have a unique purchase order item and positive quantity." });
      return;
    }
    lineIds.add(item.purchaseItemId);
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const order = db.prepare("SELECT id,supplier_id AS supplierId,status,is_draft AS isDraft FROM purchase_orders WHERE id=?").get(orderId);
    if (!order || order.isDraft || order.status === "Cancelled" || order.status === "Received") {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "This purchase order cannot receive more stock." });
      return;
    }
    const receiptLines = [];
    let total = 0;
    for (const requested of body.items) {
      const line = db.prepare(`
        SELECT poi.id,poi.product_id AS productId,poi.quantity,poi.received_quantity AS receivedQuantity,
          poi.unit_cost AS unitCost,p.name AS productName,p.stock
        FROM purchase_order_items poi JOIN products p ON p.id=poi.product_id
        WHERE poi.id=? AND poi.purchase_order_id=?
      `).get(requested.purchaseItemId, orderId);
      if (!line || requested.quantity > line.quantity - line.receivedQuantity) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Received quantity exceeds the outstanding quantity on this order." });
        return;
      }
      if (!Number.isSafeInteger(line.stock + requested.quantity) || line.stock + requested.quantity > 1_000_000) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Received stock would exceed the allowed inventory quantity." });
        return;
      }
      total += requested.quantity * line.unitCost;
      receiptLines.push({ ...line, quantity: requested.quantity });
    }
    if (!Number.isSafeInteger(total) || total > 100_000_000) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Goods receipt total exceeds the allowed limit." });
      return;
    }
    const receiptId = randomUUID();
    const receivedAt = Date.now();
    db.prepare(`
      INSERT INTO goods_receipts (id,purchase_order_id,supplier_id,received_at,reference,note,total,received_by)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(receiptId, orderId, order.supplierId, receivedAt, reference, note, total, user.id);
    const insertReceiptItem = db.prepare(`
      INSERT INTO goods_receipt_items (receipt_id,purchase_order_item_id,product_id,quantity,unit_cost)
      VALUES (?,?,?,?,?)
    `);
    const insertMovement = db.prepare(`
      INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
      VALUES (?,?,'purchase receipt',?,?,?,?,?)
    `);
    const updateOrderItem = db.prepare("UPDATE purchase_order_items SET received_quantity=received_quantity+? WHERE id=?");
    const updateProduct = db.prepare("UPDATE products SET stock=stock+?,cost=? WHERE id=?");
    for (const line of receiptLines) {
      insertReceiptItem.run(receiptId, line.id, line.productId, line.quantity, line.unitCost);
      updateOrderItem.run(line.quantity, line.id);
      updateProduct.run(line.quantity, line.unitCost, line.productId);
      insertMovement.run(randomUUID(), line.productId, line.quantity, line.unitCost, receiptId, receivedAt, user.id);
    }
    const remaining = db.prepare(`
      SELECT COUNT(*) AS count FROM purchase_order_items
      WHERE purchase_order_id=? AND received_quantity<quantity
    `).get(orderId).count;
    const status = remaining === 0 ? "Received" : "Partially Received";
    db.prepare("UPDATE purchase_orders SET status=? WHERE id=?").run(status, orderId);
    logAudit(db, user.id, "goods_receipt.created", "goods_receipt", receiptId, { orderId, total, reference });
    db.exec("COMMIT");
    jsonResponse(res, 201, { receiptId, orderId, total, receivedAt, status });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function createSupplierPayment(dbPath, req, res, body) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const supplierId = String(body.supplierId || "");
  const orderId = body.purchaseOrderId ? String(body.purchaseOrderId) : null;
  const method = String(body.method || "");
  const reference = String(body.reference || "").trim();
  const note = String(body.note || "").trim();
  if (!supplierId || !Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > 100_000_000 ||
      !["Cash", "Bank transfer", "Cheque", "Other"].includes(method) ||
      reference.length > 120 || note.length > 500) {
    jsonResponse(res, 400, { error: "Supplier payment details are invalid." });
    return;
  }
  const id = randomUUID();
  const paidAt = Date.now();
  const db = openDatabase(dbPath);
  try {
    const supplier = db.prepare("SELECT id FROM suppliers WHERE id=?").get(supplierId);
    const order = orderId ? db.prepare("SELECT supplier_id FROM purchase_orders WHERE id=?").get(orderId) : null;
    if (!supplier || (orderId && (!order || order.supplier_id !== supplierId))) {
      jsonResponse(res, 400, { error: "Select a valid supplier and purchase order." });
      return;
    }
    db.prepare(`
      INSERT INTO supplier_payments (id,supplier_id,purchase_order_id,amount,method,reference,paid_at,note,created_by)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(id, supplierId, orderId, body.amount, method, reference, paidAt, note, user.id);
    logAudit(db, user.id, "supplier_payment.created", "supplier_payment", id, { supplierId, orderId, amount: body.amount, method });
    jsonResponse(res, 201, { id, supplierId, purchaseOrderId: orderId, amount: body.amount, method, paidAt });
  } finally {
    db.close();
  }
}

function returnToSupplier(dbPath, req, res, body) {
  const user = purchasingUser(req, dbPath, res);
  if (!user) return;
  const orderId = String(body.purchaseOrderId || "");
  const reason = String(body.reason || "").trim();
  const reference = String(body.reference || "").trim();
  if (!orderId || !reason || reason.length > 300 || reference.length > 120 ||
      !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    jsonResponse(res, 400, { error: "Supplier return details are invalid." });
    return;
  }
  const lineIds = new Set();
  for (const item of body.items) {
    if (!item || typeof item.purchaseItemId !== "string" ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100_000 ||
        lineIds.has(item.purchaseItemId)) {
      jsonResponse(res, 400, { error: "Each returned line must have a unique received item and positive quantity." });
      return;
    }
    lineIds.add(item.purchaseItemId);
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const order = db.prepare("SELECT id,supplier_id AS supplierId FROM purchase_orders WHERE id=?").get(orderId);
    if (!order) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Purchase order not found." });
      return;
    }
    const returnLines = [];
    let total = 0;
    for (const requested of body.items) {
      const line = db.prepare(`
        SELECT poi.id,poi.product_id AS productId,poi.unit_cost AS unitCost,p.stock,
          poi.received_quantity-COALESCE((SELECT SUM(sri.quantity) FROM supplier_return_items sri
            WHERE sri.purchase_order_item_id=poi.id),0) AS returnableQuantity
        FROM purchase_order_items poi JOIN products p ON p.id=poi.product_id
        WHERE poi.id=? AND poi.purchase_order_id=?
      `).get(requested.purchaseItemId, orderId);
      if (!line || requested.quantity > line.returnableQuantity || requested.quantity > line.stock) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Return quantity exceeds the received, unreturned stock currently available." });
        return;
      }
      total += requested.quantity * line.unitCost;
      returnLines.push({ ...line, quantity: requested.quantity });
    }
    if (!Number.isSafeInteger(total) || total > 100_000_000) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Supplier return total exceeds the allowed limit." });
      return;
    }
    const id = randomUUID();
    const returnedAt = Date.now();
    db.prepare(`
      INSERT INTO supplier_returns (id,supplier_id,purchase_order_id,returned_at,reference,reason,total,created_by)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(id, order.supplierId, orderId, returnedAt, reference, reason, total, user.id);
    const insertItem = db.prepare(`
      INSERT INTO supplier_return_items (return_id,purchase_order_item_id,product_id,quantity,unit_cost)
      VALUES (?,?,?,?,?)
    `);
    const insertMovement = db.prepare(`
      INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
      VALUES (?,?,'supplier return',?,?,?,?,?)
    `);
    const stockUpdate = db.prepare("UPDATE products SET stock=stock-? WHERE id=?");
    for (const line of returnLines) {
      insertItem.run(id, line.id, line.productId, line.quantity, line.unitCost);
      stockUpdate.run(line.quantity, line.productId);
      insertMovement.run(randomUUID(), line.productId, -line.quantity, line.unitCost, id, returnedAt, user.id);
    }
    logAudit(db, user.id, "supplier_return.created", "supplier_return", id, { supplierId: order.supplierId, orderId, total, reason });
    db.exec("COMMIT");
    jsonResponse(res, 201, { id, supplierId: order.supplierId, purchaseOrderId: orderId, total, returnedAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function billingUser(req, dbPath, res) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return null;
  }
  if (!["owner", "cashier"].includes(user.role)) {
    jsonResponse(res, 403, { error: "Billing access is limited to owners and cashiers." });
    return null;
  }
  return user;
}

function colomboDate(timestamp = Date.now()) {
  return new Date(timestamp + 330 * 60 * 1000).toISOString().slice(0, 10);
}

function colomboDayBounds(date) {
  const start = Date.parse(date + "T00:00:00+05:30");
  return { start, end: start + 86400000 };
}

function billingData(db, includeCosts, search = "") {
  const sales = db.prepare(`
    SELECT s.id,s.customer,s.total,s.subtotal,s.tax_total AS taxTotal,s.tax_mode AS taxMode,
      s.method,s.sold_at AS soldAt,
      COALESCE(SUM(CASE WHEN l.entry_type='payment' THEN l.amount ELSE -l.amount END),0) AS netPaid,
      COALESCE((SELECT SUM(r.total) FROM sale_returns r WHERE r.sale_id=s.id),0) AS returnedTotal
    FROM sales s LEFT JOIN sale_ledger l ON l.sale_id=s.id
    WHERE (?='' OR instr(lower(s.id),lower(?))>0 OR instr(lower(s.customer),lower(?))>0)
    GROUP BY s.id ORDER BY s.sold_at DESC LIMIT 200
  `).all(search, search, search).map(sale => ({
    ...sale,
    balanceDue: Math.max(0, sale.total - sale.returnedTotal - sale.netPaid)
  }));
  const saleIds = sales.map(sale => sale.id);
  const saleItems = saleIds.length ? db.prepare(`
    SELECT i.sale_id AS saleId,i.product_id AS productId,p.name AS productName,
      i.quantity,i.unit_price AS unitPrice,i.unit_cost AS unitCost,
      i.tax_percent AS taxPercent,i.tax_amount AS taxAmount,
      i.line_subtotal AS lineSubtotal,i.line_total AS lineTotal,
      i.quantity-COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri
        JOIN sale_returns sr ON sr.id=ri.return_id
        WHERE sr.sale_id=i.sale_id AND ri.product_id=i.product_id),0) AS returnableQuantity
    FROM sale_items i JOIN products p ON p.id=i.product_id
    WHERE i.sale_id IN (${saleIds.map(() => "?").join(",")})
    ORDER BY p.name
  `).all(...saleIds) : [];
  const itemsBySale = new Map();
  for (const item of saleItems) {
    if (!itemsBySale.has(item.saleId)) itemsBySale.set(item.saleId, []);
    if (includeCosts) {
      itemsBySale.get(item.saleId).push(item);
    } else {
      const { unitCost, ...visibleItem } = item;
      itemsBySale.get(item.saleId).push(visibleItem);
    }
  }
  const ledger = db.prepare(`
    SELECT l.id,l.sale_id AS saleId,l.entry_type AS entryType,l.amount,l.method,
      l.recorded_at AS recordedAt,l.note,u.display_name AS staffName
    FROM sale_ledger l JOIN users u ON u.id=l.user_id
    ORDER BY l.recorded_at DESC LIMIT 200
  `).all();
  const returns = db.prepare(`
    SELECT r.id,r.sale_id AS saleId,r.reason,r.refund_method AS refundMethod,
      r.restocked,r.total,r.refund_amount AS refundAmount,r.returned_at AS returnedAt
    FROM sale_returns r ORDER BY r.returned_at DESC LIMIT 100
  `).all();
  const today = colomboDate();
  const { start, end } = colomboDayBounds(today);
  const cash = db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN entry_type='payment' AND method='Cash' THEN amount ELSE 0 END),0) AS sales,
      COALESCE(SUM(CASE WHEN entry_type='refund' AND method='Cash' THEN amount ELSE 0 END),0) AS refunds
    FROM sale_ledger WHERE recorded_at>=? AND recorded_at<?
  `).get(start, end);
  const serviceCash = db.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total FROM service_invoice_payments
    WHERE method='Cash' AND paid_at>=? AND paid_at<?
  `).get(start, end).total;
  const cashPurchases = db.prepare(`
    SELECT COALESCE(SUM(amount),0) AS total FROM supplier_payments
    WHERE method='Cash' AND paid_at>=? AND paid_at<?
  `).get(start, end).total;
  const closing = db.prepare(`
    SELECT id,business_date AS businessDate,opening_float AS openingFloat,counted_cash AS countedCash,
      expected_cash AS expectedCash,cash_sales AS cashSales,cash_refunds AS cashRefunds,
      cash_purchases AS cashPurchases,variance,note,closed_at AS closedAt
    FROM cash_closings WHERE business_date=?
  `).get(today) || null;
  return {
    sales: sales.map(sale => ({ ...sale, items: itemsBySale.get(sale.id) || [] })),
    serviceInvoices: getServiceInvoiceRecords(db, includeCosts),
    ledger,
    returns,
    businessDate: today,
    cashSummary: { sales: cash.sales + serviceCash, refunds: cash.refunds, purchases: cashPurchases },
    closing
  };
}

function getBillingData(dbPath, req, res) {
  const user = billingUser(req, dbPath, res);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    const search = (new URL(req.url, "http://localhost").searchParams.get("search") || "").trim();
    if (search.length > 100) {
      jsonResponse(res, 400, { error: "Billing search must be 100 characters or fewer." });
      return;
    }
    jsonResponse(res, 200, billingData(db, user.role === "owner", search));
  } finally {
    db.close();
  }
}

function recordSalePayment(dbPath, req, res, body, saleId) {
  const user = billingUser(req, dbPath, res);
  if (!user) return;
  const method = String(body.method || "");
  const note = String(body.note || "").trim();
  if (!Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > 100_000_000 ||
      !["Cash", "Bank transfer", "Other"].includes(method) || note.length > 300) {
    jsonResponse(res, 400, { error: "Payment amount, method or note is invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const sale = db.prepare(`
      SELECT s.total-COALESCE((SELECT SUM(r.total) FROM sale_returns r WHERE r.sale_id=s.id),0)
        -COALESCE((SELECT SUM(CASE WHEN l.entry_type='payment' THEN l.amount ELSE -l.amount END)
          FROM sale_ledger l WHERE l.sale_id=s.id),0) AS balanceDue
      FROM sales s WHERE s.id=?
    `).get(saleId);
    if (!sale || sale.balanceDue <= 0 || body.amount > sale.balanceDue) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Payment exceeds the outstanding balance or the sale was not found." });
      return;
    }
    const id = randomUUID();
    const recordedAt = Date.now();
    db.prepare(`
      INSERT INTO sale_ledger (id,sale_id,entry_type,amount,method,recorded_at,note,user_id)
      VALUES (?,?,'payment',?,?,?,?,?)
    `).run(id, saleId, body.amount, method, recordedAt, note, user.id);
    logAudit(db, user.id, "sale_payment.created", "sale", saleId, { amount: body.amount, method });
    db.exec("COMMIT");
    jsonResponse(res, 201, { id, saleId, amount: body.amount, method, recordedAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function returnSaleItems(dbPath, req, res, body, saleId) {
  const user = billingUser(req, dbPath, res);
  if (!user) return;
  const reason = String(body.reason || "").trim();
  const method = String(body.method || "");
  const restock = body.restock === true;
  if (!reason || reason.length > 300 || !["Cash", "Bank transfer", "Other"].includes(method) ||
      !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    jsonResponse(res, 400, { error: "Return details are invalid." });
    return;
  }
  const ids = new Set();
  for (const item of body.items) {
    if (!item || typeof item.productId !== "string" ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000 ||
        ids.has(item.productId)) {
      jsonResponse(res, 400, { error: "Returned item quantities are invalid." });
      return;
    }
    ids.add(item.productId);
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const sale = db.prepare("SELECT id,total FROM sales WHERE id=?").get(saleId);
    if (!sale) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Sale was not found." });
      return;
    }
    const lines = [];
    let total = 0;
    for (const requested of body.items) {
      const line = db.prepare(`
        SELECT i.product_id AS productId,i.quantity,i.unit_price AS unitPrice,i.unit_cost AS unitCost,
          i.line_total AS lineTotal,i.tax_amount AS taxAmount,
          COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri
            JOIN sale_returns sr ON sr.id=ri.return_id
            WHERE sr.sale_id=? AND ri.product_id=i.product_id),0) AS alreadyReturnedQuantity,
          COALESCE((SELECT SUM(ri.line_total) FROM sale_return_items ri
            JOIN sale_returns sr ON sr.id=ri.return_id
            WHERE sr.sale_id=? AND ri.product_id=i.product_id),0) AS alreadyReturnedAmount,
          COALESCE((SELECT SUM(ri.tax_amount) FROM sale_return_items ri
            JOIN sale_returns sr ON sr.id=ri.return_id
            WHERE sr.sale_id=? AND ri.product_id=i.product_id),0) AS alreadyReturnedTax,
          p.stock, i.quantity-COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri
            JOIN sale_returns sr ON sr.id=ri.return_id
            WHERE sr.sale_id=? AND ri.product_id=i.product_id),0) AS returnable
        FROM sale_items i JOIN products p ON p.id=i.product_id
        WHERE i.sale_id=? AND i.product_id=?
      `).get(saleId, saleId, saleId, saleId, saleId, requested.productId);
      if (!line || requested.quantity > line.returnable ||
          (restock && line.stock + requested.quantity > 1_000_000)) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Return quantity exceeds the sold quantity or stock limit." });
        return;
      }
      const lineTotal = allocateReturnedAmount(line.lineTotal, line.quantity,
        line.alreadyReturnedQuantity, line.alreadyReturnedAmount, requested.quantity);
      const taxAmount = allocateReturnedAmount(line.taxAmount, line.quantity,
        line.alreadyReturnedQuantity, line.alreadyReturnedTax, requested.quantity);
      total += lineTotal;
      lines.push({ ...line, quantity: requested.quantity, lineTotal, taxAmount });
    }
    if (!Number.isSafeInteger(total) || total > 100_000_000) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Return value exceeds the allowed limit." });
      return;
    }
    const alreadyReturned = db.prepare("SELECT COALESCE(SUM(total),0) AS total FROM sale_returns WHERE sale_id=?").get(saleId).total;
    const netPaid = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN entry_type='payment' THEN amount ELSE -amount END),0) AS total
      FROM sale_ledger WHERE sale_id=?
    `).get(saleId).total;
    const refundAmount = Math.max(0, netPaid - (sale.total - alreadyReturned - total));
    const id = randomUUID();
    const returnedAt = Date.now();
    db.prepare(`
      INSERT INTO sale_returns (id,sale_id,reason,refund_method,restocked,total,refund_amount,returned_at,user_id)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(id, saleId, reason, method, restock ? 1 : 0, total, refundAmount, returnedAt, user.id);
    const insertItem = db.prepare(`
      INSERT INTO sale_return_items
        (return_id,product_id,quantity,unit_price,unit_cost,line_total,tax_amount)
      VALUES (?,?,?,?,?,?,?)
    `);
    for (const line of lines) {
      insertItem.run(id, line.productId, line.quantity, line.unitPrice, line.unitCost,
        line.lineTotal, line.taxAmount);
      if (restock) {
        db.prepare("UPDATE products SET stock=stock+? WHERE id=?").run(line.quantity, line.productId);
        db.prepare(`
          INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
          VALUES (?,?,'sale return',?,?,?,?,?)
        `).run(randomUUID(), line.productId, line.quantity, line.unitCost, id, returnedAt, user.id);
      }
    }
    if (refundAmount > 0) {
      db.prepare(`
        INSERT INTO sale_ledger (id,sale_id,entry_type,amount,method,recorded_at,note,user_id)
        VALUES (?,?,'refund',?,?,?,'Sale return refund',?)
      `).run(randomUUID(), saleId, refundAmount, method, returnedAt, user.id);
    }
    logAudit(db, user.id, "sale.returned", "sale", saleId, { returnId: id, total, refundAmount, restocked: restock });
    db.exec("COMMIT");
    jsonResponse(res, 201, { id, saleId, total, refundAmount, restocked: restock, returnedAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function closeCashDay(dbPath, req, res, body) {
  const user = billingUser(req, dbPath, res);
  if (!user) return;
  const businessDate = String(body.businessDate || "");
  const note = String(body.note || "").trim();
  if (businessDate !== colomboDate() || !Number.isSafeInteger(body.openingFloat) ||
      body.openingFloat < 0 || body.openingFloat > 100_000_000 ||
      !Number.isSafeInteger(body.countedCash) || body.countedCash < 0 || body.countedCash > 100_000_000 ||
      note.length > 500) {
    jsonResponse(res, 400, { error: "Cash closing date, amounts or note are invalid." });
    return;
  }
  const { start, end } = colomboDayBounds(businessDate);
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const cash = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN entry_type='payment' AND method='Cash' THEN amount ELSE 0 END),0) AS sales,
        COALESCE(SUM(CASE WHEN entry_type='refund' AND method='Cash' THEN amount ELSE 0 END),0) AS refunds
      FROM sale_ledger WHERE recorded_at>=? AND recorded_at<?
    `).get(start, end);
    const serviceCash = db.prepare(`
      SELECT COALESCE(SUM(amount),0) AS total FROM service_invoice_payments
      WHERE method='Cash' AND paid_at>=? AND paid_at<?
    `).get(start, end).total;
    const cashPurchases = db.prepare(`
      SELECT COALESCE(SUM(amount),0) AS total FROM supplier_payments
      WHERE method='Cash' AND paid_at>=? AND paid_at<?
    `).get(start, end).total;
    const cashSales = cash.sales + serviceCash;
    const expectedCash = body.openingFloat + cashSales - cash.refunds - cashPurchases;
    const id = randomUUID();
    const closedAt = Date.now();
    db.prepare(`
      INSERT INTO cash_closings (
        id,business_date,opening_float,counted_cash,expected_cash,cash_sales,cash_refunds,
        cash_purchases,variance,note,closed_at,user_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, businessDate, body.openingFloat, body.countedCash, expectedCash,
      cashSales, cash.refunds, cashPurchases, body.countedCash - expectedCash, note, closedAt, user.id);
    logAudit(db, user.id, "cash_day.closed", "cash_closing", id, {
      businessDate, expectedCash, countedCash: body.countedCash, variance: body.countedCash - expectedCash
    });
    db.exec("COMMIT");
    jsonResponse(res, 201, {
      id, businessDate, expectedCash, countedCash: body.countedCash,
      cashSales, cashRefunds: cash.refunds, cashPurchases,
      variance: body.countedCash - expectedCash, closedAt
    });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    if (String(error.message).includes("UNIQUE")) {
      jsonResponse(res, 409, { error: "Cash for this business date has already been closed." });
    } else {
      throw error;
    }
  } finally {
    db.close();
  }
}

function serviceUser(req, dbPath, res) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return null;
  }
  if (!["owner", "supervisor"].includes(user.role)) {
    jsonResponse(res, 403, { error: "Service history, claims and pricing are limited to owners and supervisors." });
    return null;
  }
  return user;
}

function updateServiceJob(dbPath, req, res, body, jobId) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const textFields = {
    customer: 500,
    phone: 100,
    vehicle: 500,
    registration: 100,
    concern: 4000,
    mechanic: 500,
    supervisor: 500
  };
  for (const [key, maxLength] of Object.entries(textFields)) {
    if (typeof body[key] !== "string" || !body[key].trim() || body[key].length > maxLength) {
      jsonResponse(res, 400, { error: "Job card " + key + " is invalid." });
      return;
    }
  }
  const phone = body.phone.trim().replace(/[\s().-]/g, "");
  if (!/^\+?\d{7,15}$/.test(phone)) {
    jsonResponse(res, 400, { error: "Job card phone number is invalid." });
    return;
  }
  if (!Number.isSafeInteger(body.odometerKm) || body.odometerKm < 0 || body.odometerKm > 2_000_000 ||
      !Number.isSafeInteger(body.dueAt)) {
    jsonResponse(res, 400, { error: "Job card odometer or due date is invalid." });
    return;
  }
  const estimateItems = body.estimateItems == null ? [] : body.estimateItems;
  if (!Array.isArray(estimateItems) || estimateItems.length > 20) {
    jsonResponse(res, 400, { error: "Job estimate items are invalid." });
    return;
  }
  const registration = body.registration.trim().toUpperCase();
  const fields = {
    customer: body.customer.trim(),
    phone: body.phone.trim(),
    vehicle: body.vehicle.trim(),
    registration,
    concern: body.concern.trim(),
    mechanic: body.mechanic.trim(),
    supervisor: body.supervisor.trim(),
    odometerKm: body.odometerKm,
    dueAt: body.dueAt
  };
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const job = db.prepare(`
      SELECT id,customer,phone,vehicle,registration,concern,mechanic,supervisor,status,estimate,
        odometer_km AS odometerKm,due_at AS dueAt,created_at AS createdAt
      FROM jobs WHERE id=? AND deleted_at IS NULL
    `).get(jobId);
    if (!job) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Service job was not found." });
      return;
    }
    if (db.prepare("SELECT 1 FROM service_invoices WHERE job_id=?").get(jobId)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "A job card cannot be edited after its final bill is created." });
      return;
    }
    const previousItems = db.prepare(`
      SELECT service_item_id AS serviceItemId,name,quantity,unit_price AS unitPrice
      FROM job_estimate_items WHERE job_id=? ORDER BY rowid
    `).all(jobId);
    const itemIds = new Set();
    let estimate = 0;
    for (const item of estimateItems) {
      if (!item || typeof item.serviceItemId !== "string" || !item.serviceItemId ||
          item.serviceItemId.length > 128 || itemIds.has(item.serviceItemId) ||
          typeof item.name !== "string" || !item.name.trim() || item.name.length > 120 ||
          !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000 ||
          !Number.isSafeInteger(item.unitPrice) || item.unitPrice < 0 || item.unitPrice > 100_000_000 ||
          !db.prepare("SELECT 1 FROM service_catalog WHERE id=?").get(item.serviceItemId)) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "A job estimate item is invalid or no longer exists in the service menu." });
        return;
      }
      itemIds.add(item.serviceItemId);
      estimate += item.quantity * item.unitPrice;
      if (!Number.isSafeInteger(estimate) || estimate > 100_000_000) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Job estimate exceeds the allowed amount." });
        return;
      }
    }
    const updatedAt = Date.now();
    db.prepare(`
      UPDATE jobs SET customer=?,phone=?,vehicle=?,registration=?,concern=?,mechanic=?,supervisor=?,
        estimate=?,odometer_km=?,due_at=? WHERE id=?
    `).run(fields.customer, fields.phone, fields.vehicle, fields.registration, fields.concern,
      fields.mechanic, fields.supervisor, estimate, fields.odometerKm, fields.dueAt, jobId);
    db.prepare("DELETE FROM job_estimate_items WHERE job_id=?").run(jobId);
    const insertItem = db.prepare(`
      INSERT INTO job_estimate_items (job_id,service_item_id,name,quantity,unit_price)
      VALUES (?,?,?,?,?)
    `);
    for (const item of estimateItems) {
      insertItem.run(jobId, item.serviceItemId, item.name.trim(), item.quantity, item.unitPrice);
    }
    db.prepare(`
      INSERT INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(registration) DO UPDATE SET
        customer=excluded.customer,phone=excluded.phone,make_model=excluded.make_model,
        current_mileage=MAX(vehicles.current_mileage,excluded.current_mileage),updated_at=excluded.updated_at
    `).run(registration, fields.customer, fields.phone, fields.vehicle, fields.odometerKm, updatedAt);
    logAudit(db, user.id, "job.updated", "job", jobId, {
      before: { ...job, estimateItems: previousItems },
      after: { ...fields, estimate, estimateItems }
    }, updatedAt);
    db.exec("COMMIT");
    jsonResponse(res, 200, { jobId, estimate, updatedAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function softDeleteServiceJob(dbPath, req, res, jobId) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const job = db.prepare(`
      SELECT id,customer,registration,mechanic,status FROM jobs
      WHERE id=? AND deleted_at IS NULL
    `).get(jobId);
    if (!job) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Service job was not found." });
      return;
    }
    if (db.prepare("SELECT 1 FROM service_invoices WHERE job_id=?").get(jobId)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "A job card cannot be deleted after its final bill is created." });
      return;
    }
    if (db.prepare("SELECT 1 FROM service_part_issues WHERE job_id=?").get(jobId)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "Return or remove issued parts before deleting this job card." });
      return;
    }
    const deletedAt = Date.now();
    db.prepare("UPDATE jobs SET deleted_at=?,deleted_by=? WHERE id=?").run(deletedAt, user.id, jobId);
    logAudit(db, user.id, "job.deleted", "job", jobId, {
      customer: job.customer, registration: job.registration, mechanic: job.mechanic, status: job.status
    }, deletedAt);
    db.exec("COMMIT");
    jsonResponse(res, 200, { jobId, deletedAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function issueServiceParts(dbPath, req, res, body, jobId) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const batchId = typeof body.batchId === "string" ? body.batchId.trim() : "";
  if (batchId.length < 8 || batchId.length > 128 ||
      !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) {
    jsonResponse(res, 400, { error: "Part issue batch or item list is invalid." });
    return;
  }
  const productIds = new Set();
  for (const item of body.items) {
    if (!item || typeof item.productId !== "string" ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000 ||
        productIds.has(item.productId)) {
      jsonResponse(res, 400, { error: "Each issued part must be unique and have a positive whole-number quantity." });
      return;
    }
    productIds.add(item.productId);
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const previousBatch = db.prepare("SELECT job_id AS jobId FROM service_part_issue_batches WHERE id=?").get(batchId);
    if (previousBatch) {
      db.exec("ROLLBACK");
      if (previousBatch.jobId !== jobId) {
        jsonResponse(res, 409, { error: "Part issue request ID was already used for a different job." });
        return;
      }
      jsonResponse(res, 200, { batchId, duplicate: true });
      return;
    }
    const job = db.prepare("SELECT status FROM jobs WHERE id=? AND deleted_at IS NULL").get(jobId);
    if (!job) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Service job was not found." });
      return;
    }
    if (db.prepare("SELECT 1 FROM service_invoices WHERE job_id=?").get(jobId)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "Parts cannot be issued after the final service bill is created." });
      return;
    }
    if (job.status !== "In Progress") {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Start the job before issuing parts." });
      return;
    }
    const lines = [];
    let total = 0;
    for (const requested of body.items) {
      const product = db.prepare(`
        SELECT id,name,stock,cost,price,tax_percent AS taxPercent FROM products WHERE id=?
      `).get(requested.productId);
      if (!product || product.stock < requested.quantity) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Part not found or the requested quantity exceeds stock." });
        return;
      }
      if (product.price <= 0) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: product.name + " needs a selling price before it can be billed." });
        return;
      }
      total += requested.quantity * product.price;
      if (!Number.isSafeInteger(total) || total > 100_000_000) {
        db.exec("ROLLBACK");
        jsonResponse(res, 400, { error: "Issued part value exceeds the allowed limit." });
        return;
      }
      lines.push({ ...product, quantity: requested.quantity });
    }
    const createdAt = Date.now();
    db.prepare(`
      INSERT INTO service_part_issue_batches (id,job_id,created_at,created_by) VALUES (?,?,?,?)
    `).run(batchId, jobId, createdAt, user.id);
    const insertIssue = db.prepare(`
      INSERT INTO service_part_issues
        (batch_id,job_id,product_id,product_name,quantity,unit_price,unit_cost,tax_percent)
      VALUES (?,?,?,?,?,?,?,?)
    `);
    const insertMovement = db.prepare(`
      INSERT INTO stock_movements (id,product_id,movement_type,quantity,unit_cost,reference_id,created_at,user_id)
      VALUES (?,?, 'service issue', ?,?,?,?,?)
    `);
    for (const line of lines) {
      const updated = db.prepare("UPDATE products SET stock=stock-? WHERE id=? AND stock>=?")
        .run(line.quantity, line.id, line.quantity);
      if (!updated.changes) {
        db.exec("ROLLBACK");
        jsonResponse(res, 409, { error: "Stock changed while issuing parts. Reload inventory and try again." });
        return;
      }
      insertIssue.run(batchId, jobId, line.id, line.name, line.quantity, line.price, line.cost, line.taxPercent);
      insertMovement.run(randomUUID(), line.id, -line.quantity, line.cost, batchId, createdAt, user.id);
    }
    logAudit(db, user.id, "service_parts.issued", "job", jobId, {
      batchId, items: lines.map(line => ({ productId: line.id, quantity: line.quantity }))
    });
    db.exec("COMMIT");
    jsonResponse(res, 201, { batchId, issuedAt: createdAt, items: lines.map(line => ({
      productId: line.id, productName: line.name, quantity: line.quantity,
      unitPrice: line.price, lineTotal: line.quantity * line.price
    })) });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function createServiceInvoice(dbPath, req, res, body, jobId) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const labourTotal = body.labourTotal;
  const paymentAmount = body.paymentAmount == null ? 0 : body.paymentAmount;
  const method = String(body.method || "");
  const note = String(body.note || "").trim();
  if (!Number.isSafeInteger(labourTotal) || labourTotal < 0 || labourTotal > 100_000_000 ||
      !Number.isSafeInteger(paymentAmount) || paymentAmount < 0 || paymentAmount > 100_000_000 ||
      (paymentAmount > 0 && !["Cash", "Bank transfer", "Other"].includes(method)) ||
      note.length > 300) {
    jsonResponse(res, 400, { error: "Final service bill amount or payment details are invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const job = db.prepare("SELECT id,status,concern FROM jobs WHERE id=? AND deleted_at IS NULL").get(jobId);
    if (!job) {
      db.exec("ROLLBACK");
      jsonResponse(res, 404, { error: "Service job was not found." });
      return;
    }
    const existing = db.prepare("SELECT id FROM service_invoices WHERE job_id=?").get(jobId);
    if (existing) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "A final bill already exists for this job." });
      return;
    }
    if (job.status !== "In Progress") {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Start the job before creating its final bill." });
      return;
    }
    const parts = db.prepare(`
      SELECT product_id AS productId,product_name AS productName,quantity,
        unit_price AS unitPrice,unit_cost AS unitCost,tax_percent AS taxPercent
      FROM service_part_issues WHERE job_id=? ORDER BY rowid
    `).all(jobId);
    if (parts.length > 100) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "This job has too many issued part lines to invoice." });
      return;
    }
    const settings = getTaxSettings(db);
    const partsTotal = parts.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
    const taxLines = parts.map(item => ({
      amount: item.quantity * item.unitPrice,
      taxPercent: item.taxPercent
    }));
    if (labourTotal > 0) taxLines.push({ amount: labourTotal, taxPercent: settings.labourTaxPercent });
    const calculated = calculateTaxLines(taxLines, settings.mode);
    const total = calculated.total;
    if (!Number.isSafeInteger(total) || total > 100_000_000) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Final service bill exceeds the allowed limit." });
      return;
    }
    if (paymentAmount > total) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Payment cannot exceed the final bill total." });
      return;
    }
    const invoiceId = "SV-" + randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
    const issuedAt = Date.now();
    db.prepare(`
      INSERT INTO service_invoices
        (id,job_id,labour_total,subtotal,tax_total,tax_mode,labour_tax_percent,total,issued_at,issued_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(invoiceId, jobId, labourTotal, calculated.subtotal, calculated.taxTotal,
      settings.mode, settings.labourTaxPercent, total, issuedAt, user.id);
    const insertItem = db.prepare(`
      INSERT INTO service_invoice_items
        (id,invoice_id,item_type,description,product_id,quantity,unit_price,unit_cost,
         tax_percent,tax_amount,line_subtotal,line_total)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    for (let index = 0; index < parts.length; index += 1) {
      const item = parts[index];
      const taxLine = calculated.items[index];
      insertItem.run(randomUUID(), invoiceId, "part", item.productName, item.productId,
        item.quantity, item.unitPrice, item.unitCost, item.taxPercent,
        taxLine.taxAmount, taxLine.subtotal, taxLine.total);
    }
    if (labourTotal > 0) {
      const taxLine = calculated.items[parts.length];
      insertItem.run(randomUUID(), invoiceId, "labour", "Labour / service: " + job.concern,
        null, 1, labourTotal, 0, settings.labourTaxPercent,
        taxLine.taxAmount, taxLine.subtotal, taxLine.total);
    }
    if (paymentAmount > 0) {
      db.prepare(`
        INSERT INTO service_invoice_payments (id,invoice_id,amount,method,paid_at,note,user_id)
        VALUES (?,?,?,?,?,?,?)
      `).run(randomUUID(), invoiceId, paymentAmount, method, issuedAt, note, user.id);
    }
    db.prepare("UPDATE jobs SET status='Completed',completed_at=COALESCE(completed_at,?) WHERE id=?")
      .run(issuedAt, jobId);
    logAudit(db, user.id, "service_invoice.created", "service_invoice", invoiceId, {
      jobId, total, subtotal: calculated.subtotal, taxTotal: calculated.taxTotal,
      taxMode: settings.mode, labourTotal, partsTotal, paymentAmount, method: paymentAmount ? method : null
    });
    db.exec("COMMIT");
    jsonResponse(res, 201, {
      id: invoiceId, jobId, total, subtotal: calculated.subtotal, taxTotal: calculated.taxTotal,
      taxMode: settings.mode, labourTotal, partsTotal, paymentAmount, issuedAt
    });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function recordServiceInvoicePayment(dbPath, req, res, body, invoiceId) {
  const user = billingUser(req, dbPath, res);
  if (!user) return;
  const method = String(body.method || "");
  const note = String(body.note || "").trim();
  if (!Number.isSafeInteger(body.amount) || body.amount < 1 || body.amount > 100_000_000 ||
      !["Cash", "Bank transfer", "Other"].includes(method) || note.length > 300) {
    jsonResponse(res, 400, { error: "Service payment amount, method or note is invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const invoice = db.prepare(`
      SELECT i.total-COALESCE(SUM(p.amount),0) AS balanceDue
      FROM service_invoices i LEFT JOIN service_invoice_payments p ON p.invoice_id=i.id
      WHERE i.id=? GROUP BY i.id
    `).get(invoiceId);
    if (!invoice || invoice.balanceDue <= 0 || body.amount > invoice.balanceDue) {
      db.exec("ROLLBACK");
      jsonResponse(res, 400, { error: "Payment exceeds the outstanding service balance or invoice was not found." });
      return;
    }
    const id = randomUUID();
    const paidAt = Date.now();
    db.prepare(`
      INSERT INTO service_invoice_payments (id,invoice_id,amount,method,paid_at,note,user_id)
      VALUES (?,?,?,?,?,?,?)
    `).run(id, invoiceId, body.amount, method, paidAt, note, user.id);
    logAudit(db, user.id, "service_invoice_payment.created", "service_invoice", invoiceId, {
      amount: body.amount, method
    });
    db.exec("COMMIT");
    jsonResponse(res, 201, { id, invoiceId, amount: body.amount, method, paidAt });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

function getServiceInvoiceRecords(db, includeCosts) {
  const invoices = db.prepare(`
    SELECT i.id,i.job_id AS jobId,i.total,i.subtotal,i.tax_total AS taxTotal,
      i.tax_mode AS taxMode,i.labour_tax_percent AS labourTaxPercent,
      i.labour_total AS labourTotal,
      i.issued_at AS issuedAt,j.customer,j.phone,j.vehicle,j.registration,j.mechanic,
      COALESCE(SUM(p.amount),0) AS paidAmount
    FROM service_invoices i
    JOIN jobs j ON j.id=i.job_id
    LEFT JOIN service_invoice_payments p ON p.invoice_id=i.id
    GROUP BY i.id ORDER BY i.issued_at DESC LIMIT 200
  `).all().map(invoice => ({
    ...invoice,
    balanceDue: Math.max(0, invoice.total - invoice.paidAmount)
  }));
  if (!invoices.length) return [];
  const items = db.prepare(`
    SELECT invoice_id AS invoiceId,item_type AS itemType,description,
      product_id AS productId,quantity,unit_price AS unitPrice,unit_cost AS unitCost,
      tax_percent AS taxPercent,tax_amount AS taxAmount,
      line_subtotal AS lineSubtotal,line_total AS lineTotal
    FROM service_invoice_items
    WHERE invoice_id IN (${invoices.map(() => "?").join(",")})
    ORDER BY rowid
  `).all(...invoices.map(invoice => invoice.id));
  const itemsByInvoice = new Map();
  for (const item of items) {
    if (!itemsByInvoice.has(item.invoiceId)) itemsByInvoice.set(item.invoiceId, []);
    if (includeCosts) {
      itemsByInvoice.get(item.invoiceId).push(item);
    } else {
      const { unitCost, ...visibleItem } = item;
      itemsByInvoice.get(item.invoiceId).push(visibleItem);
    }
  }
  return invoices.map(invoice => ({
    ...invoice,
    items: itemsByInvoice.get(invoice.id) || []
  }));
}

function getServiceItems(dbPath, req, res) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    const items = db.prepare(`
      SELECT id,name,unit_price AS unitPrice
      FROM service_catalog ORDER BY name
    `).all();
    jsonResponse(res, 200, { items });
  } finally {
    db.close();
  }
}

function saveServiceItems(dbPath, req, res, body) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const updates = body.items;
  const newItem = body.newItem;
  if (!Array.isArray(updates) || updates.length > 100 ||
      (updates.length === 0 && newItem == null) ||
      (newItem != null && (!newItem || typeof newItem !== "object" || Array.isArray(newItem)))) {
    jsonResponse(res, 400, { error: "Service menu details are invalid." });
    return;
  }
  const names = new Set();
  const ids = new Set();
  const normalizedUpdates = [];
  for (const item of updates) {
    const id = typeof item?.id === "string" ? item.id : "";
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    const unitPrice = item?.unitPrice;
    const normalizedName = name.toLocaleLowerCase();
    if (!id || id.length > 128 || !name || name.length > 120 || ids.has(id) || names.has(normalizedName) ||
        (unitPrice !== null && (!Number.isSafeInteger(unitPrice) || unitPrice < 0 || unitPrice > 100_000_000))) {
      jsonResponse(res, 400, { error: "Each saved service item needs a unique name and a valid LKR price." });
      return;
    }
    ids.add(id);
    names.add(normalizedName);
    normalizedUpdates.push({ id, name, unitPrice });
  }
  let normalizedNewItem = null;
  if (newItem != null) {
    const name = typeof newItem.name === "string" ? newItem.name.trim() : "";
    const unitPrice = newItem.unitPrice;
    if (!name || name.length > 120 || names.has(name.toLocaleLowerCase()) ||
        !Number.isSafeInteger(unitPrice) || unitPrice < 0 || unitPrice > 100_000_000) {
      jsonResponse(res, 400, { error: "A new service item needs a unique name and a valid LKR price." });
      return;
    }
    normalizedNewItem = { name, unitPrice };
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const update = db.prepare(`
      UPDATE service_catalog SET name=?,unit_price=?,updated_at=? WHERE id=?
    `);
    for (const item of normalizedUpdates) {
      const previous = db.prepare(`
        SELECT name,unit_price AS unitPrice FROM service_catalog WHERE id=?
      `).get(item.id);
      if (!previous) {
        db.exec("ROLLBACK");
        jsonResponse(res, 404, { error: "A service item was not found. Reload the service menu and try again." });
        return;
      }
      update.run(item.name, item.unitPrice, Date.now(), item.id);
      logAudit(db, user.id, "service_item.updated", "service_item", item.id, {
        before: previous, after: { name: item.name, unitPrice: item.unitPrice }
      });
    }
    if (normalizedNewItem) {
      const id = randomUUID();
      const now = Date.now();
      db.prepare(`
        INSERT INTO service_catalog (id,name,unit_price,created_at,updated_at,created_by)
        VALUES (?,?,?,?,?,?)
      `).run(id, normalizedNewItem.name, normalizedNewItem.unitPrice, now, now, user.id);
      logAudit(db, user.id, "service_item.created", "service_item", id, normalizedNewItem);
    }
    db.exec("COMMIT");
    const items = db.prepare(`
      SELECT id,name,unit_price AS unitPrice
      FROM service_catalog ORDER BY name
    `).all();
    jsonResponse(res, 200, { items });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    if (String(error.message).includes("UNIQUE")) {
      jsonResponse(res, 409, { error: "A service item with that name already exists." });
    } else {
      throw error;
    }
  } finally {
    db.close();
  }
}

function loadJobEstimateItems(db, jobs, includeCosts = false) {
  if (!jobs.length) return jobs;
  const placeholders = jobs.map(() => "?").join(",");
  const rows = db.prepare(`
    SELECT job_id AS jobId,service_item_id AS serviceItemId,name,quantity,unit_price AS unitPrice
    FROM job_estimate_items WHERE job_id IN (${placeholders}) ORDER BY name
  `).all(...jobs.map(job => job.id));
  const itemsByJob = new Map();
  for (const row of rows) {
    if (!itemsByJob.has(row.jobId)) itemsByJob.set(row.jobId, []);
    itemsByJob.get(row.jobId).push(row);
  }
  const issuedRows = db.prepare(`
    SELECT job_id AS jobId,product_id AS productId,product_name AS productName,
      quantity,unit_price AS unitPrice,unit_cost AS unitCost,tax_percent AS taxPercent
    FROM service_part_issues WHERE job_id IN (${placeholders}) ORDER BY rowid
  `).all(...jobs.map(job => job.id));
  const issuedByJob = new Map();
  for (const row of issuedRows) {
    if (!issuedByJob.has(row.jobId)) issuedByJob.set(row.jobId, []);
    if (includeCosts) {
      issuedByJob.get(row.jobId).push(row);
    } else {
      const { unitCost, ...visibleRow } = row;
      issuedByJob.get(row.jobId).push(visibleRow);
    }
  }
  const invoices = db.prepare(`
    SELECT i.id,i.job_id AS jobId,i.total,i.subtotal,i.tax_total AS taxTotal,
      i.tax_mode AS taxMode,i.labour_tax_percent AS labourTaxPercent,
      i.labour_total AS labourTotal,
      i.issued_at AS issuedAt,COALESCE(SUM(p.amount),0) AS paidAmount
    FROM service_invoices i LEFT JOIN service_invoice_payments p ON p.invoice_id=i.id
    WHERE i.job_id IN (${placeholders}) GROUP BY i.id
  `).all(...jobs.map(job => job.id));
  const invoiceItems = invoices.length ? db.prepare(`
    SELECT invoice_id AS invoiceId,item_type AS itemType,description,
      product_id AS productId,quantity,unit_price AS unitPrice,unit_cost AS unitCost,
      tax_percent AS taxPercent,tax_amount AS taxAmount,
      line_subtotal AS lineSubtotal,line_total AS lineTotal
    FROM service_invoice_items
    WHERE invoice_id IN (${invoices.map(() => "?").join(",")})
    ORDER BY rowid
  `).all(...invoices.map(invoice => invoice.id)) : [];
  const invoiceItemsById = new Map();
  for (const item of invoiceItems) {
    if (!invoiceItemsById.has(item.invoiceId)) invoiceItemsById.set(item.invoiceId, []);
    if (includeCosts) {
      invoiceItemsById.get(item.invoiceId).push(item);
    } else {
      const { unitCost, ...visibleItem } = item;
      invoiceItemsById.get(item.invoiceId).push(visibleItem);
    }
  }
  const invoicesByJob = new Map(invoices.map(invoice => [invoice.jobId, {
    ...invoice,
    balanceDue: Math.max(0, invoice.total - invoice.paidAmount),
    items: invoiceItemsById.get(invoice.id) || []
  }]));
  return jobs.map(job => ({
    ...job,
    estimateItems: itemsByJob.get(job.id) || [],
    issuedParts: issuedByJob.get(job.id) || [],
    invoice: invoicesByJob.get(job.id) || null
  }));
}

function serviceData(db, registration, includeCosts) {
  const search = String(registration || "").trim();
  const normalized = search.toUpperCase().replace(/\s+/g, " ");
  const jobs = normalized ? db.prepare(`
    SELECT j.id,j.customer,j.phone,j.vehicle,j.registration,j.concern,j.mechanic,j.supervisor,j.status,
      j.estimate,j.odometer_km AS odometerKm,j.created_at AS createdAt,j.due_at AS dueAt,
      (SELECT COUNT(*) FROM job_photos p WHERE p.job_id=j.id) AS photoCount
    FROM jobs j
    WHERE j.deleted_at IS NULL AND (j.registration=? OR instr(lower(j.registration),lower(?))>0
      OR instr(lower(j.customer),lower(?))>0 OR instr(lower(j.phone),lower(?))>0)
    ORDER BY j.created_at DESC LIMIT 200
  `).all(normalized, search, search, search) : db.prepare(`
    SELECT j.id,j.customer,j.phone,j.vehicle,j.registration,j.concern,j.mechanic,j.supervisor,j.status,
      j.estimate,j.odometer_km AS odometerKm,j.created_at AS createdAt,j.due_at AS dueAt,
      (SELECT COUNT(*) FROM job_photos p WHERE p.job_id=j.id) AS photoCount
    FROM jobs j WHERE j.deleted_at IS NULL ORDER BY j.created_at DESC LIMIT 100
  `).all();
  const jobsWithItems = loadJobEstimateItems(db, jobs, includeCosts);
  const claims = db.prepare(`
    SELECT c.id,c.job_id AS jobId,j.registration,j.customer,c.claim_type AS claimType,
      c.claim_ref AS claimReference,c.status,c.amount,c.notes,c.created_at AS createdAt,c.updated_at AS updatedAt
    FROM service_claims c JOIN jobs j ON j.id=c.job_id
    WHERE j.deleted_at IS NULL
    ORDER BY c.created_at DESC LIMIT 200
  `).all();
  const reminders = db.prepare(`
    SELECT id,registration,customer,phone,due_at AS dueAt,due_mileage AS dueMileage,
      consent,status,notes,created_at AS createdAt,completed_at AS completedAt,
      reminder_sent AS reminderSent,whatsapp_sent_at AS whatsappSentAt,
      whatsapp_last_error AS whatsappLastError
    FROM service_reminders ORDER BY CASE status WHEN 'Pending' THEN 0 ELSE 1 END,due_at LIMIT 200
  `).all();
  const vehicles = normalized
    ? db.prepare(`
      SELECT registration,customer,phone,make_model AS vehicle,current_mileage AS currentMileage,updated_at AS updatedAt
      FROM vehicles
      WHERE registration=? OR instr(lower(registration),lower(?))>0
        OR instr(lower(customer),lower(?))>0 OR instr(lower(phone),lower(?))>0
      ORDER BY updated_at DESC LIMIT 500
    `).all(normalized, search, search, search)
    : db.prepare(`
      SELECT registration,customer,phone,make_model AS vehicle,current_mileage AS currentMileage,updated_at AS updatedAt
      FROM vehicles ORDER BY updated_at DESC LIMIT 100
    `).all();
  return { registration: normalized, vehicles, jobs: jobsWithItems, claims, reminders };
}

function validateVehicleImportRows(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 500) {
    return { rows: [], errors: ["Upload between 1 and 500 vehicle rows."] };
  }
  const normalizedRows = [];
  const errors = [];
  const seenRegistrations = new Map();
  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      errors.push("Row " + rowNumber + ": record is invalid.");
      return;
    }
    const text = key => typeof row[key] === "string" ? row[key].trim() : "";
    const registration = text("registration").toUpperCase().replace(/\s+/g, " ");
    const customer = text("customer");
    const phone = text("phone");
    const vehicle = text("vehicle");
    const rawMileage = row.currentMileage == null ? "" : String(row.currentMileage).trim();
    const invalidChars = value => /[\u0000-\u001f\u007f]/.test(value);
    let rowInvalid = false;
    if (!registration || registration.length > 40 || invalidChars(registration)) {
      errors.push("Row " + rowNumber + ": registration is required and must be 40 characters or fewer.");
      rowInvalid = true;
    }
    if (!customer || customer.length > 120 || invalidChars(customer)) {
      errors.push("Row " + rowNumber + ": customer name is required and must be 120 characters or fewer.");
      rowInvalid = true;
    }
    if (phone.length > 60 || invalidChars(phone)) {
      errors.push("Row " + rowNumber + ": phone must be 60 characters or fewer.");
      rowInvalid = true;
    }
    if (!vehicle || vehicle.length > 120 || invalidChars(vehicle)) {
      errors.push("Row " + rowNumber + ": vehicle make/model is required and must be 120 characters or fewer.");
      rowInvalid = true;
    }
    const currentMileage = rawMileage === "" ? 0 : Number(rawMileage);
    if ((rawMileage !== "" && !/^\d+$/.test(rawMileage)) ||
        !Number.isSafeInteger(currentMileage) || currentMileage < 0 || currentMileage > 2_000_000) {
      errors.push("Row " + rowNumber + ": mileage must be a whole number from 0 to 2,000,000 km.");
      rowInvalid = true;
    }
    if (registration) {
      if (seenRegistrations.has(registration)) {
        errors.push("Row " + rowNumber + ": registration duplicates row " + seenRegistrations.get(registration) + ".");
        rowInvalid = true;
      } else {
        seenRegistrations.set(registration, rowNumber);
      }
    }
    if (!rowInvalid) normalizedRows.push({ registration, customer, phone, vehicle, currentMileage });
  });
  return { rows: normalizedRows, errors: errors.slice(0, 30) };
}

function vehicleImportUser(req, dbPath, res) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return null;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can import customer and vehicle records." });
    return null;
  }
  return user;
}

function previewVehicleImport(dbPath, req, res, body) {
  if (!vehicleImportUser(req, dbPath, res)) return;
  const validation = validateVehicleImportRows(body.rows);
  if (validation.errors.length) {
    jsonResponse(res, 400, { error: "Fix the CSV rows before importing.", errors: validation.errors });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const findVehicle = db.prepare("SELECT current_mileage AS currentMileage FROM vehicles WHERE registration=?");
    const rows = validation.rows.map(row => {
      const existing = findVehicle.get(row.registration);
      return {
        registration: row.registration,
        customer: row.customer,
        phone: row.phone,
        vehicle: row.vehicle,
        currentMileage: row.currentMileage,
        existing: Boolean(existing),
        savedMileage: existing ? existing.currentMileage : null,
        mileagePreserved: Boolean(existing && existing.currentMileage > row.currentMileage)
      };
    });
    const updateCount = rows.filter(row => row.existing).length;
    jsonResponse(res, 200, {
      rowCount: rows.length,
      newCount: rows.length - updateCount,
      updateCount,
      mileagePreservedCount: rows.filter(row => row.mileagePreserved).length,
      rows
    });
  } finally {
    db.close();
  }
}

function importVehicleRecords(dbPath, req, res, body) {
  const user = vehicleImportUser(req, dbPath, res);
  if (!user) return;
  const validation = validateVehicleImportRows(body.rows);
  if (validation.errors.length) {
    jsonResponse(res, 400, { error: "Fix the CSV rows before importing.", errors: validation.errors });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const existingVehicle = db.prepare("SELECT current_mileage AS currentMileage FROM vehicles WHERE registration=?");
    const upsert = db.prepare(`
      INSERT INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(registration) DO UPDATE SET
        customer=excluded.customer,phone=excluded.phone,make_model=excluded.make_model,
        current_mileage=MAX(vehicles.current_mileage,excluded.current_mileage),
        updated_at=excluded.updated_at
    `);
    let inserted = 0;
    let updated = 0;
    let mileagePreserved = 0;
    const now = Date.now();
    for (const row of validation.rows) {
      const existing = existingVehicle.get(row.registration);
      if (existing) {
        updated += 1;
        if (existing.currentMileage > row.currentMileage) mileagePreserved += 1;
      } else {
        inserted += 1;
      }
      upsert.run(row.registration, row.customer, row.phone, row.vehicle, row.currentMileage, now);
    }
    const importId = randomUUID();
    logAudit(db, user.id, "customer_vehicle.imported", "customer_vehicle_import", importId, {
      inserted, updated, mileagePreserved, rowCount: validation.rows.length
    });
    db.exec("COMMIT");
    jsonResponse(res, 201, { id: importId, rowCount: validation.rows.length, inserted, updated, mileagePreserved });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* No transaction may be active. */ }
    throw error;
  } finally {
    db.close();
  }
}

function getServiceData(dbPath, req, res, registration) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    jsonResponse(res, 200, serviceData(db, registration, user.role === "owner"));
  } finally {
    db.close();
  }
}

function createServiceClaim(dbPath, req, res, body) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const jobId = String(body.jobId || "");
  const claimType = String(body.claimType || "");
  const claimReference = String(body.claimReference || "").trim();
  const notes = String(body.notes || "").trim();
  const amount = body.amount == null || body.amount === "" ? 0 : body.amount;
  if (!jobId || !["Warranty", "Free service"].includes(claimType) ||
      claimReference.length > 120 || notes.length > 500 ||
      !Number.isSafeInteger(amount) || amount < 0 || amount > 100_000_000) {
    jsonResponse(res, 400, { error: "Claim details are invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    if (!db.prepare("SELECT 1 FROM jobs WHERE id=? AND deleted_at IS NULL").get(jobId)) {
      jsonResponse(res, 400, { error: "Choose an existing service job." });
      return;
    }
    const id = randomUUID();
    const now = Date.now();
    db.prepare(`
      INSERT INTO service_claims (id,job_id,claim_type,claim_ref,status,amount,notes,created_at,updated_at,created_by)
      VALUES (?,?,?,?,'Draft',?,?,?,?,?)
    `).run(id, jobId, claimType, claimReference, amount, notes, now, now, user.id);
    logAudit(db, user.id, "service_claim.created", "service_claim", id, { jobId, claimType, amount });
    jsonResponse(res, 201, { id, jobId, claimType, status: "Draft", amount, createdAt: now });
  } finally {
    db.close();
  }
}

function updateServiceClaim(dbPath, req, res, body, claimId) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const status = String(body.status || "");
  const notes = body.notes == null ? null : String(body.notes).trim();
  if (!["Draft", "Submitted", "Approved", "Rejected", "Paid"].includes(status) ||
      (notes !== null && notes.length > 500)) {
    jsonResponse(res, 400, { error: "Claim status or note is invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const claim = db.prepare("SELECT id,status FROM service_claims WHERE id=?").get(claimId);
    if (!claim) {
      jsonResponse(res, 404, { error: "Service claim was not found." });
      return;
    }
    db.prepare("UPDATE service_claims SET status=?,notes=COALESCE(?,notes),updated_at=? WHERE id=?")
      .run(status, notes, Date.now(), claimId);
    logAudit(db, user.id, "service_claim.status_changed", "service_claim", claimId, { from: claim.status, to: status });
    jsonResponse(res, 200, { id: claimId, status });
  } finally {
    db.close();
  }
}

function createServiceReminder(dbPath, req, res, body) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const registration = String(body.registration || "").trim().toUpperCase();
  const customer = String(body.customer || "").trim();
  const phone = String(body.phone || "").trim();
  const notes = String(body.notes || "").trim();
  const dueAt = body.dueAt == null || body.dueAt === "" ? null : body.dueAt;
  const dueMileage = body.dueMileage == null || body.dueMileage === "" ? null : body.dueMileage;
  if (!registration || registration.length > 40 || !customer || customer.length > 120 ||
      !phone || phone.length > 60 || notes.length > 500 ||
      (dueAt !== null && (!Number.isSafeInteger(dueAt) || dueAt < 0)) ||
      (dueMileage !== null && (!Number.isSafeInteger(dueMileage) || dueMileage < 0 || dueMileage > 2_000_000)) ||
      (dueAt === null && dueMileage === null) || typeof body.consent !== "boolean") {
    jsonResponse(res, 400, { error: "Reminder details, due date/mileage or consent are invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const vehicle = db.prepare("SELECT make_model,current_mileage FROM vehicles WHERE registration=?").get(registration);
    if (!vehicle) {
      jsonResponse(res, 400, { error: "Vehicle history was not found; create a service job first." });
      return;
    }
    const id = randomUUID();
    const now = Date.now();
    db.prepare(`
      INSERT INTO service_reminders (
        id,registration,customer,phone,due_at,due_mileage,consent,status,notes,created_at,created_by
      ) VALUES (?,?,?,?,?,?,?,'Pending',?,?,?)
    `).run(id, registration, customer, phone, dueAt, dueMileage, body.consent ? 1 : 0, notes, now, user.id);
    logAudit(db, user.id, "service_reminder.created", "service_reminder", id, { registration, consent: body.consent });
    jsonResponse(res, 201, { id, registration, dueAt, dueMileage, consent: body.consent, status: "Pending", createdAt: now });
  } finally {
    db.close();
  }
}

function updateServiceReminder(dbPath, req, res, body, reminderId) {
  const user = serviceUser(req, dbPath, res);
  if (!user) return;
  const status = String(body.status || "");
  if (!["Pending", "Completed", "Cancelled"].includes(status)) {
    jsonResponse(res, 400, { error: "Reminder status is invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const reminder = db.prepare("SELECT status FROM service_reminders WHERE id=?").get(reminderId);
    if (!reminder) {
      jsonResponse(res, 404, { error: "Service reminder was not found." });
      return;
    }
    const completedAt = status === "Completed" ? Date.now() : null;
    db.prepare("UPDATE service_reminders SET status=?,completed_at=? WHERE id=?")
      .run(status, completedAt, reminderId);
    logAudit(db, user.id, "service_reminder.status_changed", "service_reminder", reminderId, { from: reminder.status, to: status });
    jsonResponse(res, 200, { id: reminderId, status });
  } finally {
    db.close();
  }
}

function jobPhotoUser(req, dbPath, res, jobId) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return null;
  }
  const db = openDatabase(dbPath);
  try {
    const job = db.prepare("SELECT mechanic FROM jobs WHERE id=? AND deleted_at IS NULL").get(jobId);
    if (!job) {
      jsonResponse(res, 404, { error: "Service job was not found." });
      return null;
    }
    if (!["owner", "supervisor"].includes(user.role) &&
        !(user.role === "mechanic" && job.mechanic.toLowerCase() === user.displayName.toLowerCase())) {
      jsonResponse(res, 403, { error: "Only the assigned mechanic or a supervisor can access these photos." });
      return null;
    }
    return user;
  } finally {
    db.close();
  }
}

function saveJobPhoto(dbPath, req, res, body, jobId) {
  const user = jobPhotoUser(req, dbPath, res, jobId);
  if (!user) return;
  const dataUrl = String(body.dataUrl || "");
  const fileName = String(body.fileName || "vehicle-photo.jpg").trim().slice(0, 120);
  const caption = String(body.caption || "").trim();
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match || dataUrl.length > 950_000 || caption.length > 300) {
    jsonResponse(res, 400, { error: "Upload a JPEG, PNG or WebP vehicle photo under 700 KB." });
    return;
  }
  const photo = Buffer.from(match[2], "base64");
  if (!photo.length || photo.length > 700_000 || photo.toString("base64") !== match[2]) {
    jsonResponse(res, 400, { error: "Vehicle photo is empty, too large or malformed." });
    return;
  }
  const id = randomUUID();
  const createdAt = Date.now();
  const db = openDatabase(dbPath);
  try {
    db.prepare(`
      INSERT INTO job_photos (id,job_id,file_name,mime_type,photo,caption,created_at,uploaded_by)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(id, jobId, fileName || "vehicle-photo.jpg", match[1], photo, caption, createdAt, user.id);
    logAudit(db, user.id, "job_photo.uploaded", "job_photo", id, { jobId, fileName, mimeType: match[1] });
    jsonResponse(res, 201, { id, jobId, fileName, mimeType: match[1], caption, createdAt });
  } finally {
    db.close();
  }
}

function getJobPhotos(dbPath, req, res, jobId) {
  const user = jobPhotoUser(req, dbPath, res, jobId);
  if (!user) return;
  const db = openDatabase(dbPath);
  try {
    const photos = db.prepare(`
      SELECT id,file_name AS fileName,mime_type AS mimeType,photo,caption,created_at AS createdAt
      FROM job_photos WHERE job_id=? ORDER BY created_at DESC LIMIT 20
    `).all(jobId).map(photo => ({ ...photo, dataUrl: "data:" + photo.mimeType + ";base64," + Buffer.from(photo.photo).toString("base64"), photo: undefined }));
    jsonResponse(res, 200, { jobId, photos });
  } finally {
    db.close();
  }
}

function getReports(dbPath, req, res, url) {
  const user = getUser(req, dbPath);
  if (!user) {
    jsonResponse(res, 401, { error: "Sign in required." });
    return;
  }
  if (user.role !== "owner") {
    jsonResponse(res, 403, { error: "Only an owner can access financial and operational reports." });
    return;
  }
  const from = String(url.searchParams.get("from") || "");
  const to = String(url.searchParams.get("to") || "");
  const validDate = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const timestamp = Date.parse(value + "T00:00:00Z");
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
  };
  if (!validDate(from) || !validDate(to) || from > to) {
    jsonResponse(res, 400, { error: "Choose a valid report start date and end date." });
    return;
  }
  const { start } = colomboDayBounds(from);
  const { end: endDate } = colomboDayBounds(to);
  const end = endDate;
  if (end - start > 366 * 86400000) {
    jsonResponse(res, 400, { error: "Report range cannot exceed 366 days." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const sales = db.prepare(`
      SELECT COALESCE(SUM(total),0) AS grossSales,COALESCE(SUM(tax_total),0) AS taxTotal,
        COUNT(*) AS saleCount
      FROM sales WHERE sold_at>=? AND sold_at<?
    `).get(start, end);
    const returns = db.prepare(`
      SELECT COALESCE(SUM(total),0) AS total FROM sale_returns
      WHERE returned_at>=? AND returned_at<?
    `).get(start, end).total;
    const returnedTax = db.prepare(`
      SELECT COALESCE(SUM(i.tax_amount),0) AS total
      FROM sale_return_items i JOIN sale_returns r ON r.id=i.return_id
      WHERE r.returned_at>=? AND r.returned_at<?
    `).get(start, end).total;
    const soldCost = db.prepare(`
      SELECT COALESCE(SUM(i.quantity*i.unit_cost),0) AS total
      FROM sale_items i JOIN sales s ON s.id=i.sale_id
      WHERE s.sold_at>=? AND s.sold_at<?
    `).get(start, end).total;
    const returnedCost = db.prepare(`
      SELECT COALESCE(SUM(i.quantity*i.unit_cost),0) AS total
      FROM sale_return_items i JOIN sale_returns r ON r.id=i.return_id
      WHERE r.restocked=1 AND r.returned_at>=? AND r.returned_at<?
    `).get(start, end).total;
    const paymentsCollected = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN entry_type='payment' THEN amount ELSE -amount END),0) AS total
      FROM sale_ledger WHERE recorded_at>=? AND recorded_at<?
    `).get(start, end).total;
    const completedJobs = db.prepare(`
      SELECT COUNT(*) AS count,COALESCE(SUM(estimate),0) AS amount
      FROM jobs WHERE deleted_at IS NULL AND status='Completed' AND completed_at>=? AND completed_at<?
    `).get(start, end);
    const serviceInvoices = db.prepare(`
      SELECT COUNT(*) AS count,COALESCE(SUM(subtotal),0) AS revenue,
        COALESCE(SUM(tax_total),0) AS taxTotal
      FROM service_invoices WHERE issued_at>=? AND issued_at<?
    `).get(start, end);
    const servicePartCost = db.prepare(`
      SELECT COALESCE(SUM(ii.quantity*ii.unit_cost),0) AS total
      FROM service_invoice_items ii JOIN service_invoices si ON si.id=ii.invoice_id
      WHERE ii.item_type='part' AND si.issued_at>=? AND si.issued_at<?
    `).get(start, end).total;
    const servicePaymentsCollected = db.prepare(`
      SELECT COALESCE(SUM(amount),0) AS total
      FROM service_invoice_payments WHERE paid_at>=? AND paid_at<?
    `).get(start, end).total;
    const technicians = db.prepare(`
      SELECT j.mechanic,COUNT(*) AS completedJobs,COALESCE(SUM(j.estimate),0) AS estimateTotal,
        COALESCE(SUM(si.subtotal),0) AS invoicedTotal
      FROM jobs j LEFT JOIN service_invoices si ON si.job_id=j.id
      WHERE j.deleted_at IS NULL AND j.status='Completed' AND j.completed_at>=? AND j.completed_at<?
      GROUP BY j.mechanic ORDER BY completedJobs DESC,invoicedTotal DESC
    `).all(start, end);
    const movements = db.prepare(`
      SELECT m.id,m.product_id AS productId,p.name AS productName,p.sku,
        m.movement_type AS movementType,m.quantity,m.unit_cost AS unitCost,
        m.reference_id AS referenceId,m.created_at AS createdAt
      FROM stock_movements m JOIN products p ON p.id=m.product_id
      WHERE m.created_at>=? AND m.created_at<?
      ORDER BY m.created_at DESC LIMIT 200
    `).all(start, end);
    const fastMoving = db.prepare(`
      SELECT p.id AS productId,p.name,p.sku,SUM(i.quantity) AS quantitySold,
        p.stock AS currentStock
      FROM sale_items i JOIN sales s ON s.id=i.sale_id JOIN products p ON p.id=i.product_id
      WHERE s.sold_at>=? AND s.sold_at<?
      GROUP BY p.id ORDER BY quantitySold DESC,p.name LIMIT 20
    `).all(start, end);
    const deadStock = db.prepare(`
      SELECT p.id AS productId,p.name,p.sku,p.stock,p.rack,
        MAX(s.sold_at) AS lastSoldAt
      FROM products p LEFT JOIN sale_items i ON i.product_id=p.id
      LEFT JOIN sales s ON s.id=i.sale_id AND s.sold_at>=?
      WHERE p.stock>0
      GROUP BY p.id HAVING MAX(s.sold_at) IS NULL
      ORDER BY p.stock DESC,p.name LIMIT 100
    `).all(end - 90 * 86400000);
    const customerReturns = returns;
    const taxCollected = sales.taxTotal - returnedTax + serviceInvoices.taxTotal;
    const netRevenue = sales.grossSales - sales.taxTotal - (customerReturns - returnedTax);
    const costOfGoodsSold = Math.max(0, soldCost - returnedCost);
    jsonResponse(res, 200, {
      from, to,
      summary: {
        saleCount: sales.saleCount, grossSales: sales.grossSales, customerReturns,
        taxCollected,
        netRevenue, paymentsCollected, costOfGoodsSold, grossProfit: netRevenue - costOfGoodsSold,
        completedServiceJobs: completedJobs.count, completedServiceEstimate: completedJobs.amount,
        serviceInvoiceCount: serviceInvoices.count, serviceRevenue: serviceInvoices.revenue,
        servicePartCost, serviceGrossProfit: serviceInvoices.revenue - servicePartCost,
        servicePaymentsCollected,
        combinedGrossProfitBeforeLabourCost: netRevenue - costOfGoodsSold + serviceInvoices.revenue - servicePartCost
      },
      technicians,
      stockMovements: movements.map(movement => ({ ...movement, value: movement.quantity * movement.unitCost })),
      fastMoving,
      deadStock
    });
  } finally {
    db.close();
  }
}

function websiteIntegrationAuthorized(req, expectedKey) {
  const expected = Buffer.from(String(expectedKey || ""));
  const provided = Buffer.from(String(req.headers["x-torquedesk-integration-key"] || ""));
  return expected.length >= 32 && expected.length === provided.length &&
    timingSafeEqual(expected, provided);
}

function getWebsiteIntegrationSnapshot(dbPath, url) {
  const db = openDatabase(dbPath);
  try {
    const jobNumber = String(url.searchParams.get("job") || "").trim();
    const registration = String(url.searchParams.get("registration") || "").trim().toUpperCase();
    if (jobNumber.length > 120 || registration.length > 40) {
      throw new Error("The job or registration lookup is too long.");
    }
    const jobs = db.prepare(`
      SELECT j.id AS jobNumber,j.customer AS ownerName,j.phone,j.vehicle AS bike,
        j.registration AS reg,j.concern AS service,j.status AS posStatus,j.estimate,
        j.mechanic,j.supervisor,j.odometer_km AS odometerKm,j.created_at AS createdAt,
        j.due_at AS dueAt,j.completed_at AS completedAt,
        si.id AS invoiceNumber,si.total AS invoiceTotal,si.issued_at AS invoiceIssuedAt
      FROM jobs j LEFT JOIN service_invoices si ON si.job_id=j.id
      WHERE j.deleted_at IS NULL
        AND (?='' OR
          replace(replace(replace(replace(upper(j.id),' ',''),'-',''),'.',''),'/','')=
            replace(replace(replace(replace(upper(?),' ',''),'-',''),'.',''),'/','') OR
          replace(replace(replace(replace(upper(j.registration),' ',''),'-',''),'.',''),'/','')=
            replace(replace(replace(replace(upper(?),' ',''),'-',''),'.',''),'/',''))
      ORDER BY j.created_at DESC LIMIT ?
    `).all(jobNumber || registration, jobNumber, registration, jobNumber || registration ? 5000 : 500);
    const estimateItems = db.prepare(`
      SELECT name,quantity,unit_price AS unitPrice
      FROM job_estimate_items WHERE job_id=? ORDER BY rowid
    `);
    const invoiceItems = db.prepare(`
      SELECT item_type AS itemType,description,quantity,unit_price AS unitPrice,
        line_subtotal AS lineSubtotal,line_total AS lineTotal
      FROM service_invoice_items WHERE invoice_id=? ORDER BY rowid
    `);
    const mappedJobs = jobs.map(job => ({
      ...job,
      estimateItems: estimateItems.all(job.jobNumber),
      invoiceItems: job.invoiceNumber ? invoiceItems.all(job.invoiceNumber) : [],
      invoiceNumber: job.invoiceNumber || null,
      invoiceTotal: job.invoiceTotal == null ? null : Number(job.invoiceTotal),
      invoiceIssuedAt: job.invoiceIssuedAt == null ? null : Number(job.invoiceIssuedAt),
      createdAt: Number(job.createdAt),
      dueAt: Number(job.dueAt),
      completedAt: job.completedAt == null ? null : Number(job.completedAt),
      odometerKm: Number(job.odometerKm),
      estimate: Number(job.estimate)
    }));
    const products = db.prepare(`
      SELECT id,sku,name,category,price
      FROM products WHERE price>0 ORDER BY name COLLATE NOCASE
    `).all();
    const serviceItems = db.prepare(`
      SELECT id,name,unit_price AS unitPrice
      FROM service_catalog WHERE unit_price IS NOT NULL ORDER BY name COLLATE NOCASE
    `).all();
    return { generatedAt: Date.now(), jobs: mappedJobs, products, serviceItems };
  } finally {
    db.close();
  }
}

function createWebsiteBooking(dbPath, req, res, body) {
  const booking = body && body.job;
  if (!booking || typeof booking !== "object" ||
      typeof booking.jobNumber !== "string" || !booking.jobNumber.trim() || booking.jobNumber.length > 120 ||
      typeof booking.ownerName !== "string" || !booking.ownerName.trim() || booking.ownerName.length > 120 ||
      typeof booking.phone !== "string" || !booking.phone.trim() || booking.phone.length > 40 ||
      typeof booking.bike !== "string" || !booking.bike.trim() || booking.bike.length > 120 ||
      typeof booking.reg !== "string" || !booking.reg.trim() || booking.reg.length > 40 ||
      typeof booking.service !== "string" || !booking.service.trim() || booking.service.length > 1000 ||
      typeof booking.notes !== "string" || booking.notes.length > 1000 ||
      !Number.isSafeInteger(booking.estimate) || booking.estimate < 0 || booking.estimate > 100_000_000 ||
      !Number.isSafeInteger(booking.dueAt) || booking.dueAt < Date.now() - 86400000) {
    jsonResponse(res, 400, { error: "Website booking details are invalid." });
    return;
  }
  const db = openDatabase(dbPath);
  try {
    const owner = db.prepare("SELECT id FROM users WHERE role='owner' AND active=1 ORDER BY id LIMIT 1").get();
    if (!owner) {
      jsonResponse(res, 503, { error: "No active owner account is available to record the website booking." });
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    if (db.prepare("SELECT 1 FROM jobs WHERE id=?").get(booking.jobNumber)) {
      db.exec("ROLLBACK");
      jsonResponse(res, 409, { error: "This website booking has already been recorded." });
      return;
    }
    const now = Date.now();
    const registration = booking.reg.trim().toUpperCase();
    db.prepare(`
      INSERT INTO jobs
        (id,customer,phone,vehicle,registration,concern,mechanic,supervisor,status,estimate,
         created_at,due_at,created_by,odometer_km)
      VALUES (?,?,?,?,?,?,'Website booking','', 'Pending', ?,?,?,?,0)
    `).run(booking.jobNumber.trim(), booking.ownerName.trim(), booking.phone.trim(),
      booking.bike.trim(), registration,
      [booking.service.trim(), booking.notes.trim()].filter(Boolean).join(" — "),
      booking.estimate, now, booking.dueAt, owner.id);
    db.prepare(`
      INSERT INTO vehicles (registration,customer,phone,make_model,current_mileage,updated_at)
      VALUES (?,?,?, ?,0,?)
      ON CONFLICT(registration) DO UPDATE SET
        customer=excluded.customer,phone=excluded.phone,make_model=excluded.make_model,
        updated_at=excluded.updated_at
    `).run(registration, booking.ownerName.trim(), booking.phone.trim(), booking.bike.trim(), now);
    logAudit(db, owner.id, "website_booking.created", "job", booking.jobNumber.trim(), {
      registration, source: "Sachintha Motors website"
    }, now);
    db.exec("COMMIT");
    jsonResponse(res, 201, { jobNumber: booking.jobNumber.trim(), posStatus: "Pending", synced: true });
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
    throw error;
  } finally {
    db.close();
  }
}

async function handleRequest(req, res, options, failedLogins) {
  const { dbPath, root, backupManager, bankTransferDetails, requireHttps, trustProxy, websiteIntegrationKey } = options;
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;
  const forwardedProto = trustProxy
    ? String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase()
    : "";
  if (requireHttps && !req.socket.encrypted && forwardedProto !== "https") {
    jsonResponse(res, 426, { error: "HTTPS is required for this service." });
    return;
  }
  if (req.method === "GET" && pathname === "/api/integrations/website") {
    if (!String(websiteIntegrationKey || "").trim()) {
      jsonResponse(res, 503, { error: "Website integration is not configured." });
      return;
    }
    if (!websiteIntegrationAuthorized(req, websiteIntegrationKey)) {
      jsonResponse(res, 401, { error: "Website integration authorization required." });
      return;
    }
    try {
      jsonResponse(res, 200, getWebsiteIntegrationSnapshot(dbPath, url));
    } catch (error) {
      jsonResponse(res, 400, { error: error.message });
    }
    return;
  }
  if (req.method === "GET" && pathname === "/api/health") {
    jsonResponse(res, 200, { ok: true, service: "torquedesk" });
    return;
  }
  if (req.method === "GET" && pathname === "/api/purchasing") {
    getPurchasingData(dbPath, req, res);
    return;
  }
  if (req.method === "GET" && pathname === "/api/admin/backup-check") {
    const user = getUser(req, dbPath);
    if (!user) {
      jsonResponse(res, 401, { error: "Sign in required." });
      return;
    }
    if (user.role !== "owner") {
      jsonResponse(res, 403, { error: "Only an owner can view backup recovery checks." });
      return;
    }
    jsonResponse(res, 200, { runs: backupManager.list() });
    return;
  }
  if (req.method === "GET" && pathname === "/api/billing") {
    getBillingData(dbPath, req, res);
    return;
  }
  const photoPath = pathname.match(/^\/api\/service\/jobs\/([^/]+)\/photos$/);
  if (req.method === "GET" && photoPath) {
    getJobPhotos(dbPath, req, res, photoPath[1]);
    return;
  }
  if (req.method === "GET" && pathname === "/api/service") {
    getServiceData(dbPath, req, res,
      url.searchParams.get("search") || url.searchParams.get("registration"));
    return;
  }
  if (req.method === "GET" && pathname === "/api/service-items") {
    getServiceItems(dbPath, req, res);
    return;
  }
  if (req.method === "GET" && pathname === "/api/reports") {
    getReports(dbPath, req, res, url);
    return;
  }
  if (req.method === "GET" && pathname === "/api/audit-log") {
    getAuditLog(dbPath, req, res, url);
    return;
  }
  if (req.method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      jsonResponse(res, 400, { error: error.message });
      return;
    }
    if (pathname === "/api/integrations/website") {
      if (!String(websiteIntegrationKey || "").trim()) {
        jsonResponse(res, 503, { error: "Website integration is not configured." });
        return;
      }
      if (!websiteIntegrationAuthorized(req, websiteIntegrationKey)) {
        jsonResponse(res, 401, { error: "Website integration authorization required." });
        return;
      }
      createWebsiteBooking(dbPath, req, res, body);
      return;
    }
    if (beginIdempotentMutation(dbPath, req, res, pathname, body)) return;
    if (pathname === "/api/login") {
      const ip = req.socket.remoteAddress || "unknown";
      const previous = failedLogins.get(ip);
      if (previous && previous.count >= 5 && Date.now() - previous.lastFailure < 60_000) {
        jsonResponse(res, 429, { error: "Too many sign-in attempts. Wait one minute and try again." });
        return;
      }
      const db = openDatabase(dbPath);
      try {
        const row = db.prepare(`
          SELECT id,username,display_name,role,password_hash,active FROM users WHERE username=?
        `).get(String(body.username || "").trim());
        const valid = row && row.active && typeof body.password === "string" &&
          body.password.length <= 1024 && verifyPassword(body.password, row.password_hash);
        if (!valid) {
          const current = failedLogins.get(ip);
          failedLogins.set(ip, { count: current && Date.now() - current.lastFailure < 60_000 ? current.count + 1 : 1, lastFailure: Date.now() });
          jsonResponse(res, 401, { error: "Invalid username or password." });
          return;
        }
        failedLogins.delete(ip);
        const token = randomBytes(48).toString("base64url");
        const expiresAt = Date.now() + SESSION_SECONDS * 1000;
        db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)")
          .run(createHash("sha256").update(token).digest("hex"), row.id, expiresAt);
        jsonResponse(res, 200, {
          token, expiresAt,
          user: { id: row.id, username: row.username, displayName: row.display_name, role: row.role }
        });
      } finally {
        db.close();
      }
      return;
    }
    if (pathname === "/api/admin/backup-check") {
      const user = getUser(req, dbPath);
      if (!user) {
        jsonResponse(res, 401, { error: "Sign in required." });
        return;
      }
      if (user.role !== "owner") {
        jsonResponse(res, 403, { error: "Only an owner can run a backup recovery check." });
        return;
      }
      try {
        const result = await backupManager.run(user.id);
        const db = openDatabase(dbPath);
        try {
          logAudit(db, user.id, "backup.recovery_checked", "backup_run", result.id, {
            status: result.status, integrityResult: result.integrityResult
          }, result.createdAt);
        } finally {
          db.close();
        }
        jsonResponse(res, 201, result);
      } catch (error) {
        console.error("Owner-triggered backup recovery test failed.", error);
        jsonResponse(res, 500, { error: error.message });
      }
      return;
    }
    if (pathname === "/api/sync") {
      const user = getUser(req, dbPath);
      if (!user) {
        jsonResponse(res, 401, { error: "Sign in required." });
        return;
      }
      if (!Array.isArray(body.events) || body.events.length < 1 || body.events.length > 100) {
        jsonResponse(res, 400, { error: "Provide between 1 and 100 sync events." });
        return;
      }
      const db = openDatabase(dbPath);
      try {
        db.exec("BEGIN IMMEDIATE");
        const synced = [];
        const rejected = [];
        const conflicts = [];
        for (const event of body.events) {
          db.exec("SAVEPOINT sync_event");
          try {
            const result = applySyncEvent(db, event, user);
            db.exec("RELEASE SAVEPOINT sync_event");
            synced.push(result.eventId);
            conflicts.push(...result.conflicts);
          } catch (error) {
            db.exec("ROLLBACK TO SAVEPOINT sync_event");
            db.exec("RELEASE SAVEPOINT sync_event");
            rejected.push({ eventId: event?.eventId || null, error: error.message });
          }
        }
        db.exec("COMMIT");
        const stocks = ["owner", "cashier", "storekeeper"].includes(user.role)
          ? Object.fromEntries(db.prepare("SELECT id,stock FROM products").all().map(row => [row.id, row.stock]))
          : {};
        jsonResponse(res, 200, { synced, rejected, conflicts, stocks });
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* The transaction may already have rolled back. */ }
        console.error("Sync transaction failed.", error);
        jsonResponse(res, 500, { error: "Database transaction failed; queued sales were not acknowledged." });
      } finally {
        db.close();
      }
      return;
    }
    if (pathname === "/api/users") {
      createUser(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/session/password") {
      changeOwnPassword(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/vehicles/import/preview") {
      previewVehicleImport(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/vehicles/import") {
      importVehicleRecords(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/tax-settings") {
      saveTaxSettings(dbPath, req, res, body);
      return;
    }
    const productTax = pathname.match(/^\/api\/products\/([^/]+)\/tax$/);
    if (productTax) {
      saveProductTax(dbPath, req, res, body, productTax[1]);
      return;
    }
    if (pathname === "/api/suppliers") {
      createSupplier(dbPath, req, res, body);
      return;
    }
    const supplierLeadTime = pathname.match(/^\/api\/suppliers\/([^/]+)\/lead-time$/);
    if (supplierLeadTime) {
      updateSupplierLeadTime(dbPath, req, res, body, supplierLeadTime[1]);
      return;
    }
    if (pathname === "/api/purchase-orders") {
      createPurchaseOrder(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/purchasing/reorder-queue") {
      addLowStockToGrnQueue(dbPath, req, res, body);
      return;
    }
    const approvalOrder = pathname.match(/^\/api\/purchase-orders\/([^/]+)\/approve$/);
    if (approvalOrder) {
      approveDraftPurchaseOrder(dbPath, req, res, approvalOrder[1]);
      return;
    }
    const discardOrder = pathname.match(/^\/api\/purchase-orders\/([^/]+)\/discard-draft$/);
    if (discardOrder) {
      discardDraftPurchaseOrder(dbPath, req, res, discardOrder[1]);
      return;
    }
    const receivingOrder = pathname.match(/^\/api\/purchase-orders\/([^/]+)\/receive$/);
    if (receivingOrder) {
      receivePurchaseOrder(dbPath, req, res, body, receivingOrder[1]);
      return;
    }
    if (pathname === "/api/supplier-payments") {
      createSupplierPayment(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/supplier-returns") {
      returnToSupplier(dbPath, req, res, body);
      return;
    }
    const salePayment = pathname.match(/^\/api\/sales\/([^/]+)\/payments$/);
    if (salePayment) {
      recordSalePayment(dbPath, req, res, body, salePayment[1]);
      return;
    }
    const saleReturn = pathname.match(/^\/api\/sales\/([^/]+)\/returns$/);
    if (saleReturn) {
      returnSaleItems(dbPath, req, res, body, saleReturn[1]);
      return;
    }
    if (pathname === "/api/cash-closes") {
      closeCashDay(dbPath, req, res, body);
      return;
    }
    if (pathname === "/api/service-items") {
      saveServiceItems(dbPath, req, res, body);
      return;
    }
    const serviceParts = pathname.match(/^\/api\/service\/jobs\/([^/]+)\/parts$/);
    if (serviceParts) {
      issueServiceParts(dbPath, req, res, body, serviceParts[1]);
      return;
    }
    const serviceJobEdit = pathname.match(/^\/api\/service\/jobs\/([^/]+)\/edit$/);
    if (serviceJobEdit) {
      updateServiceJob(dbPath, req, res, body, serviceJobEdit[1]);
      return;
    }
    const serviceInvoice = pathname.match(/^\/api\/service\/jobs\/([^/]+)\/invoice$/);
    if (serviceInvoice) {
      createServiceInvoice(dbPath, req, res, body, serviceInvoice[1]);
      return;
    }
    const serviceInvoicePayment = pathname.match(/^\/api\/service\/invoices\/([^/]+)\/payments$/);
    if (serviceInvoicePayment) {
      recordServiceInvoicePayment(dbPath, req, res, body, serviceInvoicePayment[1]);
      return;
    }
    if (pathname === "/api/service/claims") {
      createServiceClaim(dbPath, req, res, body);
      return;
    }
    const claimStatus = pathname.match(/^\/api\/service\/claims\/([^/]+)\/status$/);
    if (claimStatus) {
      updateServiceClaim(dbPath, req, res, body, claimStatus[1]);
      return;
    }
    if (pathname === "/api/service/reminders") {
      createServiceReminder(dbPath, req, res, body);
      return;
    }
    const reminderStatus = pathname.match(/^\/api\/service\/reminders\/([^/]+)\/status$/);
    if (reminderStatus) {
      updateServiceReminder(dbPath, req, res, body, reminderStatus[1]);
      return;
    }
    const photoUpload = pathname.match(/^\/api\/service\/jobs\/([^/]+)\/photos$/);
    if (photoUpload) {
      saveJobPhoto(dbPath, req, res, body, photoUpload[1]);
      return;
    }
    jsonResponse(res, 404, { error: "Endpoint not found." });
    return;
  }
  if (req.method === "DELETE" && beginIdempotentMutation(dbPath, req, res, pathname, undefined)) return;
  const grnQueueDelete = pathname.match(/^\/api\/purchasing\/reorder-queue\/([^/]+)$/);
  if (req.method === "DELETE" && grnQueueDelete) {
    removeGrnQueueItem(dbPath, req, res, grnQueueDelete[1]);
    return;
  }
  const serviceJobDelete = pathname.match(/^\/api\/service\/jobs\/([^/]+)$/);
  if (req.method === "DELETE" && serviceJobDelete) {
    softDeleteServiceJob(dbPath, req, res, serviceJobDelete[1]);
    return;
  }
  if (req.method === "DELETE" && pathname === "/api/session") {
    const header = req.headers.authorization || "";
    const user = getUser(req, dbPath);
    if (!user) {
      jsonResponse(res, 401, { error: "Sign in required." });
      return;
    }
    const token = header.slice(7).trim();
    const db = openDatabase(dbPath);
    try {
      db.prepare("DELETE FROM sessions WHERE token_hash=?")
        .run(createHash("sha256").update(token).digest("hex"));
    } finally {
      db.close();
    }
    jsonResponse(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && pathname === "/api/bootstrap") {
    const user = getUser(req, dbPath);
    if (!user) {
      jsonResponse(res, 401, { error: "Sign in required." });
      return;
    }
    const db = openDatabase(dbPath);
    try {
      const products = db.prepare(`
        SELECT id,name,sku,barcode,category,rack,stock,min_stock AS minStock,cost,price,
               tax_code AS taxCode,tax_percent AS taxPercent
        FROM products ORDER BY name
      `);
      const sales = db.prepare(`
        SELECT s.id,s.customer,s.total,s.method,s.sold_at AS date,COALESCE(SUM(i.quantity),0) AS items
        FROM sales s LEFT JOIN sale_items i ON i.sale_id=s.id
        GROUP BY s.id ORDER BY s.sold_at DESC LIMIT 200
      `);
      const jobs = db.prepare(`
        SELECT id,customer,phone,vehicle,registration,concern,mechanic,supervisor,status,estimate,
               odometer_km AS odometerKm,created_at AS createdAt,due_at AS dueAt,
               (SELECT COUNT(*) FROM job_photos p WHERE p.job_id=jobs.id) AS photoCount
        FROM jobs WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 500
      `);
      const serviceItems = db.prepare(`
        SELECT id,name,unit_price AS unitPrice
        FROM service_catalog ORDER BY name
      `);
      const conflicts = db.prepare(`
        SELECT c.id,c.event_id AS eventId,c.product_id AS productId,p.name AS product,
               c.requested,c.available,c.resolved_at AS resolvedAt
        FROM stock_conflicts c JOIN products p ON p.id=c.product_id
        WHERE c.resolved_at IS NULL ORDER BY c.id DESC LIMIT 100
      `);
      const productRows = ["owner", "storekeeper"].includes(user.role) ? products.all()
        : user.role === "cashier" ? db.prepare(`
          SELECT id,name,sku,barcode,category,stock,price,
                 tax_code AS taxCode,tax_percent AS taxPercent
          FROM products ORDER BY name
        `).all()
        : user.role === "supervisor" ? db.prepare(`
          SELECT id,name,sku,barcode,stock,price
          FROM products ORDER BY name
        `).all() : [];
      const salesRows = ["owner", "cashier"].includes(user.role) ? sales.all() : [];
      const jobRows = user.role === "mechanic"
        ? db.prepare(`
          SELECT id,customer,phone,vehicle,registration,concern,mechanic,supervisor,status,estimate,
                 odometer_km AS odometerKm,created_at AS createdAt,due_at AS dueAt,
                 (SELECT COUNT(*) FROM job_photos p WHERE p.job_id=jobs.id) AS photoCount
          FROM jobs WHERE deleted_at IS NULL AND mechanic=? ORDER BY created_at DESC LIMIT 500
        `).all(user.displayName)
        : ["owner", "supervisor"].includes(user.role) ? jobs.all() : [];
      const conflictRows = ["owner", "storekeeper"].includes(user.role) ? conflicts.all() : [];
      const jobsWithItems = loadJobEstimateItems(db, jobRows, user.role === "owner");
      const serviceItemRows = ["owner", "supervisor"].includes(user.role) ? serviceItems.all() : [];
      jsonResponse(res, 200, {
        user, products: productRows, sales: salesRows, jobs: jobsWithItems,
        serviceItems: serviceItemRows, taxSettings: getTaxSettings(db),
        ...(["owner", "cashier", "supervisor"].includes(user.role) ? { bankTransferDetails } : {}),
        conflicts: conflictRows, serverTime: Date.now()
      });
    } finally {
      db.close();
    }
    return;
  }
  if (req.method === "GET" && pathname === "/api/users") {
    const user = getUser(req, dbPath);
    if (!user) {
      jsonResponse(res, 401, { error: "Sign in required." });
      return;
    }
    if (user.role !== "owner") {
      jsonResponse(res, 403, { error: "Only an owner can view user accounts." });
      return;
    }
    const db = openDatabase(dbPath);
    try {
      const users = db.prepare("SELECT id,username,display_name AS displayName,role,active FROM users ORDER BY id").all();
      jsonResponse(res, 200, { users });
    } finally {
      db.close();
    }
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    jsonResponse(res, 405, { error: "Method not allowed." });
    return;
  }

  const appEntryPath = ["/APP", "/APP/", "/APP/index.html"].includes(pathname);
  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname === "/" || appEntryPath ? "/index.html" : pathname);
  } catch {
    jsonResponse(res, 400, { error: "URL path contains invalid encoding." });
    return;
  }
  const filePath = resolve(root, "." + relativePath);
  const pathFromRoot = relative(root, filePath);
  const publicPath = pathFromRoot.split(sep).join("/");
  const allowedNestedPath = publicPath.startsWith("APP/") && PUBLIC_FILES.has(publicPath);
  if (pathFromRoot.startsWith(".." + sep) || pathFromRoot === ".." ||
      (pathFromRoot.includes(sep) && !allowedNestedPath) || !PUBLIC_FILES.has(publicPath) || !existsSync(filePath)) {
    jsonResponse(res, 404, { error: "File not found." });
    return;
  }
  try {
    const content = await readFile(filePath);
    const headers = {
      "Content-Type": MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream",
      "Content-Length": content.length,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    };
    if (filePath.endsWith("service-worker.js")) headers["Service-Worker-Allowed"] = "/";
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : content);
  } catch (error) {
    if (error.code === "ENOENT") jsonResponse(res, 404, { error: "File not found." });
    else throw error;
  }
}

export function createAppServer({
  dbPath = join(ROOT, "torquedesk.sqlite3"),
  backupDir,
  root = ROOT,
  bankTransferDetails = getBankTransferDetails(),
  adminPassword,
  requireHttps = process.env.TORQUEDESK_REQUIRE_HTTPS === "true",
  trustProxy = process.env.TORQUEDESK_TRUST_PROXY === "true",
  websiteIntegrationKey = process.env.TORQUEDESK_WEBSITE_INTEGRATION_KEY || "",
  seedProducts = SEED_PRODUCTS
} = {}) {
  const generatedPassword = initializeDatabase(dbPath, adminPassword, seedProducts);
  const resolvedBackupDir = backupDir || process.env.TORQUEDESK_BACKUP_DIR || dbPath + ".backups";
  const backupManager = createBackupManager(dbPath, resolvedBackupDir);
  const failedLogins = new Map();
  const server = createServer((req, res) => {
    handleRequest(req, res, {
      dbPath, root, backupManager, bankTransferDetails, requireHttps, trustProxy, websiteIntegrationKey
    }, failedLogins).catch(error => {
      console.error("Request failed.", error);
      if (!res.headersSent) jsonResponse(res, 500, { error: "Unexpected server error." });
      else res.destroy(error);
    });
  });
  return { server, generatedPassword, backupManager };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dbPath = process.env.TORQUEDESK_DB || join(ROOT, "torquedesk.sqlite3");
  const { server, generatedPassword, backupManager } = createAppServer({ dbPath });
  if (generatedPassword) {
    console.log("One-time owner sign-in; save this password now:");
    console.log("  username: " + (process.env.TORQUEDESK_ADMIN_USERNAME || "owner"));
    console.log("  password: " + generatedPassword);
  }
  const host = process.env.TORQUEDESK_HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  const port = Number(process.env.PORT || process.env.TORQUEDESK_PORT || 8000);
  const runBackupIfDue = async () => {
    try {
      const latest = backupManager.list()[0];
      if (latest && Date.now() - latest.createdAt < BACKUP_INTERVAL_MS) return;
      await backupManager.run();
    } catch (error) {
      console.error("Scheduled backup recovery test failed.", error);
    }
  };
  let backupTimer;
  const whatsappReminderTask = startWhatsAppReminderSchedule({ dbPath: process.env.TORQUEDESK_DB || join(ROOT, "torquedesk.sqlite3") });
  server.on("close", () => {
    clearInterval(backupTimer);
    if (whatsappReminderTask) whatsappReminderTask.stop();
  });
  server.listen(port, host, () => {
    console.log("TorqueDesk listening at http://%s:%s", host, port);
    console.log("For multi-device use, deploy behind HTTPS; do not expose this development server directly.");
    setTimeout(() => { void runBackupIfDue(); }, 2000).unref();
    backupTimer = setInterval(() => { void runBackupIfDue(); }, 60 * 60 * 1000);
    backupTimer.unref();
  });
  process.on("SIGINT", () => server.close(() => process.exit(0)));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}
