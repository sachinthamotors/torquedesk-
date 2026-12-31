# TorqueDesk

TorqueDesk is an in-progress dealer operations web app. It has a browser UI, a small authenticated API and a local SQLite database. It requires Node.js 24 or newer because the API currently uses Node's built-in `node:sqlite` module.

## Run locally

In PowerShell, from this folder:

```powershell
npm install
$env:TORQUEDESK_ADMIN_PASSWORD = "choose-a-private-password-of-at-least-12-characters"
node server.mjs
```

Open `http://127.0.0.1:8000`. If no admin password is configured on the first run, the server generates and prints a one-time owner password. Save it before closing the terminal. The database is created as `torquedesk.sqlite3`; set `TORQUEDESK_DB` to choose another location.

The installable mobile web app is served from the separate `APP` folder at `http://127.0.0.1:8000/APP/`. On Android, open the deployed HTTPS address in Chrome and choose **Install app** or **Add to Home screen**. The PWA uses the same frontend, accounts, database and offline app-shell cache as the web app.

The native Android WebView project is in `APP/android`. It opens the same TorqueDesk app on a dealership HTTPS server, supports camera permission, photo selection and Android system printing, and is not a standalone/offline server. See [APP/android/README.md](APP/android/README.md) for APK build steps. An HTTPS deployment is required for phone access and camera scanning.

For local WhatsApp reminders, copy `.env.example` to `.env` and enter the Meta WhatsApp Cloud API credentials. Never commit `.env` or share the access token. On Railway, configure these values as service variables instead.

Run the API and sync tests with:

```powershell
npm test
```

## Deploy on Railway

1. Create a Railway project from the `sachinthamotors/torquedesk-` GitHub repository and deploy the `main` branch.
2. Use Railway's automatic Node/Railpack build detection. The start command is `npm start`; no custom build command is needed.
3. Add a Railway Volume to the app service and set its mount path to `/data`. Set `TORQUEDESK_DB` to `/data/torquedesk.sqlite3` so the SQLite database survives redeploys.
4. Add the environment variables below before the first deployment. Railway supplies `PORT`; the server binds to `0.0.0.0` when it is present.
5. Generate a public Railway domain in the service's Networking settings. Set the health check path to `/`.
6. Keep the service to one replica: SQLite on a Railway Volume is not a shared multi-replica database. TorqueDesk creates and restore-tests daily backups on the configured disk, but that disk is still one failure domain; arrange an off-site copy before using real business data.

Required service variables:

| Variable | Value |
| --- | --- |
| `TORQUEDESK_DB` | `/data/torquedesk.sqlite3` |
| `TORQUEDESK_BACKUP_DIR` | Optional; defaults to `/data/torquedesk.sqlite3.backups` |
| `TORQUEDESK_REQUIRE_HTTPS` | Set to `true` in production; the server returns HTTP 426 for unencrypted requests |
| `TORQUEDESK_TRUST_PROXY` | Set to `true` only when every request reaches the app through Railway's trusted HTTPS proxy |
| `TORQUEDESK_ADMIN_USERNAME` | `owner` (or another chosen login name) |
| `TORQUEDESK_ADMIN_PASSWORD` | A private, randomly generated password of at least 12 characters |
| `TORQUEDESK_BANK_NAME` | Business bank name, configured privately in Railway |
| `TORQUEDESK_BANK_ACCOUNT_NAME` | Business account holder name, configured privately in Railway |
| `TORQUEDESK_BANK_ACCOUNT_NUMBER` | Business account number, digits only; never commit it to source control |
| `TORQUEDESK_BANK_BRANCH` | Business bank branch, configured privately in Railway |
| `WHATSAPP_ACCESS_TOKEN` | Meta WhatsApp Cloud API bearer token; configure privately |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta WhatsApp sender phone number ID |
| `WHATSAPP_TEMPLATE_NAME` | Approved Utility template name; defaults to `service_reminder_template` |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Approved template language code: `en` or `si`; defaults to `en` |
| `WHATSAPP_REMINDER_DAYS_BEFORE` | Sri Lanka calendar days before the service date; defaults to `3` |
| `TORQUEDESK_WEBSITE_INTEGRATION_KEY` | Optional private shared key (at least 32 characters) for the Sachintha Motors website integration |

Do not manually set `PORT`; Railway supplies it. `TORQUEDESK_HOST` and `TORQUEDESK_PORT` are optional local overrides. Set `TORQUEDESK_REQUIRE_HTTPS=true` and `TORQUEDESK_TRUST_PROXY=true` for the Railway edge; do not enable trusted-proxy mode if clients can connect directly to the Node process. Set the owner password before the first deployment: changing this variable after the database has initialized does not reset the existing account password. Owners can rotate their account password in **Staff & access → Change my password**. Enter secrets in Railway's Variables settings, not in source control or chat.

Financial and purchasing mutation APIs require an `Idempotency-Key` header (16–200 URL-safe characters). The app reuses a key when retrying the same request, replays the original result after success, and rejects reuse of a key with different request data. Sync events use their own persistent event IDs.

The app shell is cached by a service worker when served from localhost or HTTPS. Sales, part creation, stock adjustments and stock-conflict resolutions are stored on-device until sync succeeds; the sync control shows offline/pending status and can retry queued changes. Sync event IDs make retries safe. When disconnected sales disagree with server stock, the sale is retained and a stock-count conflict is created for reconciliation.

Opening `index.html` directly runs the local demo mode and does not connect to the API.

## Available modules

- Overview, inventory list/search, new parts, stock adjustments and CSV inventory export.
- Inventory preloaded from `Report-P201.xlsx`: 174 unique parts, 602 units, rack locations, costs and source tax rates. Duplicate part rows are consolidated. Currency is LKR, and each imported part's selling price is initialized to its listed cost with no markup. Existing imported rows with an unset price are updated this way on startup; nonzero prices are left unchanged. Inventory setup lets owners/storekeepers edit selling price and minimum stock and filter parts needing review. Owners can maintain per-part tax codes and rates, but imported rates remain unverified reference values until the dealership confirms them.
- Counter POS with USB scanner input and browser-camera scanning for common 1D barcode and QR formats using a locally hosted `barcode-detector`/ZXing-WASM decoder. The decoder and WASM file are cached with the app shell for offline use; scan results include the code format and visible detection outline. Camera requests rear-facing 1080p video, makes a best-effort continuous-autofocus request, and provides a Refocus control plus device-supported zoom. Very close focus still depends on the phone's lens; move the camera back and zoom in if needed. Scans match an exact SKU or assigned code; Inventory lets staff scan a barcode while adding a part or assign one to an existing part. Its **Barcode labels** action can generate internal EAN-13 codes for every part missing one, save them to inventory for later scans, print labels on A4 sheets, and reprint saved labels. Generated codes are internal TorqueDesk labels, not manufacturer barcodes. Camera access requires permission and HTTPS or localhost.
- POS part selection is sorted A–Z by part name, filterable by category, and shows low/out-of-stock status. The scan/search field auto-focuses on desktop; mobile checkout keeps the current bill total and checkout action visible. It supports cash and bank transfer, customer names, optional part payments, checkout and a local offline sales queue. Bank-transfer checkout reads account details from private Railway environment variables, displays the account number in grouped digits with a copy button, and requires the cashier to confirm receipt for a positive payment; the transfer is recorded manually and is not verified with a bank. Bank-transfer checkout cannot be confirmed until all bank details are configured. The protected details dialog ignores backdrop clicks and Escape; deliberate closing requires a second confirmation and keeps the cart. New UPI and card payments are not accepted, while historical transactions retain their original method. Owner-controlled tax setup defaults to disabled; inclusive/exclusive calculation and per-part rates are applied to new sales only after the dealership confirms the rules. Bills store tax snapshots, receipts show tax, returns prorate the saved tax totals, and reports separate tax from net revenue. The Billing view tracks balances and later payments, processes item returns/refunds with optional restocking, and supports one cash closing per Sri Lanka business date. Financial actions use idempotency keys to prevent duplicate effects on retries. Sales remain in the SQLite database; the view lists the latest 200 bills by default and can search older bills by receipt ID or customer.
- Customer receipts use an 80mm thermal-paper layout and purchase orders use A4 through separate browser print windows (allow pop-ups). Select the matching 80mm roll in the printer/driver settings if it overrides the page size. Direct cash-drawer kick depends on compatible printer/OS configuration or a separate hardware bridge; it is not sent by the web app.
- Service job cards use a three-step check-in, assignment/work-details and review flow with field validation and an estimate preview. Owners and supervisors can edit the full card before final billing, including mechanic and estimate, or soft-delete it before parts are issued; each change is recorded with its actor and timestamp. Work can move from Pending to In Progress, but only creating the final service invoice marks the job Completed. Job estimates are built from selectable service concerns with saved LKR prices; owners and supervisors can update common items or add priced custom items before creating a card. Parts can be issued to an active job; stock is deducted transactionally, and the issue price, cost and tax rate are snapshotted. A final service invoice combines issued parts with an editable labour/service charge, can accept a part payment, completes the job, and prints on 80mm thermal paper. Confirmed product and labour tax rules are saved on each invoice. Cashiers can collect later payments from Billing. Vehicle history can be looked up by registration number and includes odometer readings. Owners and supervisors can track warranty/free-service claims, record consent and create date- or mileage-based reminders, and upload, view and download job photos.
- Service jobs include a **Print customer job card** action that prints an 80mm customer copy with the job number, vehicle, requested work, estimate and expected delivery date. Customers can use the printed job number to check progress on the website.
- Owner-only customer/vehicle import accepts CSV files using the downloadable template columns `registration,customer_name,phone,vehicle_make_model,current_mileage` (up to 500 rows and 1 MB per import). The preview checks required fields, duplicate registrations and existing vehicles before applying. Existing registrations update the customer/phone/model; saved mileage is never reduced. Importing does not alter existing jobs, invoices, claims or reminders. Vehicle history search accepts registration, customer name or phone.
- Owner reports for POS sales, returns, collected payments, POS gross profit, finalized service revenue, service part cost, service margin before mechanic wages, technician performance, stock movement, fast-moving parts and dead stock. Revenue excludes recorded tax and tax collected is reported separately. Only jobs with a final invoice count as completed. Profit for older POS sales may be estimated from current product cost if no sale-time cost was captured.
- Purchasing for owners and storekeepers: supplier records and opening balances, multi-part purchase orders, partial goods receipts, supplier payments and returns. Purchase orders can be printed or saved as PDF using the browser print dialog; they are not automatically sent to suppliers. Received quantities update stock and current purchase cost while preserving the separately configured selling price; supplier balance is opening balance + receipts - payments - returns. Add a new part to Inventory before adding it to a purchase order. These purchasing actions require a live server connection and are recorded in the audit log; they are not yet queued for offline sync.
- Smart reorder suggestions use net POS sales over the last 90 days, saved supplier lead times, current stock, approved open orders, and quantities already sitting in reorder drafts, preventing duplicate suggestions. The target also includes a 14-day buffer; suppliers without purchase history use a clearly marked 14-day default. Staff can create draft orders, which cannot be received or printed until an owner approves them. Owners can discard drafts that should not be ordered. Approval records the order in TorqueDesk but does not email or send it to a supplier.
- Parts at or below five units also appear in low-stock suggestions and can be queued by owners and storekeepers for a client order list. Purchasing can print the queued part code, name and current stock as an A4 PDF using the browser or Android print dialog; order quantities are left for the client to decide. The queue is shared across authorized users and recorded in the audit log. This list does not submit an order to a supplier.
- Daily SQLite backups are saved to `TORQUEDESK_BACKUP_DIR` (by default, beside the database). Each backup is opened, integrity/foreign-key checked, copied to a disposable restore location, and checked again without replacing the live database. Fourteen recent backup files are retained. Owners can run a test and review its history in Reports. The default backup directory is on the same disk or Railway Volume as the database, so it is not protection from losing that volume; use a separate off-site backup for disaster recovery.
- Password-hashed sign-in, expiring bearer sessions, owner-created role accounts, role checks for inventory/POS actions, and an owner-only audit log of meaningful business changes with actor, timestamp, action, and record details. The log can be filtered by text and date; it intentionally excludes navigation and search clicks.
- SQLite persistence and server bootstrap for inventory, sales and payment/refund ledger, cash closings, service jobs, vehicles, claims, reminders, job photos, suppliers, purchases, supplier payments/returns, sync events and stock conflicts. Additive migrations preserve existing application data.
- Service-worker app-shell caching for offline access to the web UI.

## Integrations and deployment still required

- Consent-based WhatsApp service reminders use the official Meta Cloud API and the approved Utility template `service_reminder_template`. A daily job runs at 09:00 Asia/Colombo and sends for pending date reminders exactly three Sri Lanka calendar days before their due date; mileage-only reminders and reminders without consent are not sent. A database-backed five-minute lease prevents concurrent workers sharing the same database from claiming the same reminder. Configure `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and the matching approved template (including its three body parameters) before enabling delivery. Successful HTTP 200 responses are recorded; failed sends are logged and remain unsent for an owner to investigate. Meta/network ambiguity can still make delivery at-least-once, so do not interpret the lease as a guarantee of exactly-once delivery. WhatsApp delivery depends on Meta template approval, token validity, customer opt-in, and Railway service uptime at the scheduled time.
- Thermal receipt printing uses the browser print dialog; direct cash-drawer control requires compatible printer configuration or a separately deployed bridge.
- Receipt pop-up behavior and physical printing still need acceptance testing with the dealership's browser and printer.
- This repository provides the web application, not an Android APK.
- Tax functionality supports per-part rates, inclusive/exclusive modes, an optional service labour rate, tax snapshots on new POS/service invoices, prorated return tax, and tax-separated revenue reports. Tax is disabled by default and the workbook's rates are not validated against current legal obligations; the dealership must confirm applicable rates, price treatment, exemptions and invoicing rules with its tax adviser before enabling it. The system is not a tax filing/accounting package. Full accounting and finalized service profit reporting are also outside the current model.
- Supplier purchasing requires a live connection. Offline billing/sync behavior should be validated for the intended devices and network conditions.
- Supplier workflows, imported inventory and customer/vehicle data, and printer/scanner hardware still need acceptance testing with the dealership's real operational data and devices.
- The Sachintha Motors website can connect through the read-only-and-booking API at `/api/integrations/website`. Set `TORQUEDESK_WEBSITE_INTEGRATION_KEY` here and configure the identical secret plus the TorqueDesk HTTPS base URL in the website deployment. Generate a random key locally and keep it in both deployments' secret managers; do not commit it. The API returns jobs, public retail prices, service catalog prices and itemized invoice work, but omits stock quantities, supplier costs and private job notes. Website bookings create TorqueDesk jobs. Customers must verify their booking phone number to view their service history; public price listings do not include inventory levels. See the separate website README for setup and verification steps.

Node's built-in SQLite module is marked experimental. The local server binds to `127.0.0.1`; do not expose it directly to the internet or use plain HTTP for multi-device access. Production requires a supported database, HTTPS deployment, off-site backups with tested recovery, operational monitoring and end-to-end testing against the dealership's printer, scanners and business rules. Do not import live customer or financial data into this build until the production deployment and backup plan are ready.
