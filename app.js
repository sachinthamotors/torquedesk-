(function () {
  "use strict";
  const calculateTaxLines = globalThis.TorqueDeskTax.calculateTaxLines;

  const STORAGE_KEY = "torquedesk-mvp-v1";
  const DEFAULT_SUPERVISOR = "T.K.D.Saman Sirimanna";
  const DEFAULT_SUPPLIER_LEAD_TIME_DAYS = 14;
  const LOW_STOCK_REORDER_THRESHOLD = 5;
  const MECHANIC_NAMES = ["Sachintha Dilshan", "Sumith jeewakumara", "JANIDU KESHARA", "Sithum manahara"];
  const currency = new Intl.NumberFormat("en-LK", {
    style: "currency",
    currency: "LKR",
    maximumFractionDigits: 0
  });
  const day = 86400000;
  const defaultBankTransferDetails = {
    bankName: "",
    accountName: "",
    accountNumber: "",
    branch: "",
    configured: false
  };
  let bankTransferDetails = Object.assign({}, defaultBankTransferDetails);
  let pendingServiceBankTransfer = null;
  const initialData = {
    products: Array.isArray(globalThis.TORQUEDESK_IMPORT_PRODUCTS) ? globalThis.TORQUEDESK_IMPORT_PRODUCTS : [
      { id: "p1", name: "Engine Oil 10W30", sku: "TVS-EO-10W30", barcode: "8901234500012", category: "TVS Genuine", rack: "A-01", stock: 18, minStock: 8, cost: 410, price: 520 },
      { id: "p2", name: "Oil Filter Assembly", sku: "TVS-OF-2201", barcode: "8901234500029", category: "TVS Genuine", rack: "A-02", stock: 5, minStock: 8, cost: 82, price: 125 },
      { id: "p3", name: "Brake Shoe Set", sku: "TVS-BS-1110", barcode: "8901234500036", category: "TVS Genuine", rack: "B-04", stock: 12, minStock: 6, cost: 190, price: 280 },
      { id: "p4", name: "Spark Plug - Standard", sku: "TVS-SP-0042", barcode: "8901234500043", category: "TVS Genuine", rack: "A-05", stock: 3, minStock: 10, cost: 68, price: 110 },
      { id: "p5", name: "Clutch Cable", sku: "AF-CC-5081", barcode: "8901234500050", category: "Aftermarket", rack: "C-02", stock: 24, minStock: 8, cost: 95, price: 160 },
      { id: "p6", name: "Air Filter Element", sku: "TVS-AF-3015", barcode: "8901234500067", category: "TVS Genuine", rack: "A-03", stock: 0, minStock: 5, cost: 115, price: 185 },
      { id: "p7", name: "Front Disc Pad Set", sku: "AF-DP-6402", barcode: "8901234500074", category: "Aftermarket", rack: "B-01", stock: 9, minStock: 5, cost: 240, price: 360 },
      { id: "p8", name: "Chain Sprocket Kit", sku: "TVS-CS-9008", barcode: "8901234500081", category: "TVS Genuine", rack: "B-06", stock: 7, minStock: 4, cost: 520, price: 740 }
    ],
    jobs: [
      { id: "J-1048", customer: "Arun Prakash", phone: "98765 43210", vehicle: "TVS Apache RTR 160", registration: "TN 09 CK 4821", concern: "Periodic service and brake check", mechanic: MECHANIC_NAMES[0], supervisor: DEFAULT_SUPERVISOR, status: "In Progress", estimate: 1450, createdAt: Date.now() - day, dueAt: Date.now() + day },
      { id: "J-1047", customer: "Meena S.", phone: "98400 11223", vehicle: "TVS Jupiter", registration: "TN 10 AX 7914", concern: "Engine noise inspection", mechanic: MECHANIC_NAMES[1], supervisor: DEFAULT_SUPERVISOR, status: "Pending", estimate: 850, createdAt: Date.now() - day * 2, dueAt: Date.now() },
      { id: "J-1046", customer: "Vikram Reddy", phone: "90031 88442", vehicle: "Honda Activa 6G", registration: "TN 07 BR 2308", concern: "Oil change and general check", mechanic: MECHANIC_NAMES[2], supervisor: DEFAULT_SUPERVISOR, status: "Completed", estimate: 720, createdAt: Date.now() - day * 2, dueAt: Date.now() - day },
      { id: "J-1045", customer: "Sanjay Kumar", phone: "97910 67431", vehicle: "TVS Ntorq 125", registration: "TN 11 BM 1490", concern: "Electrical issue - self start", mechanic: MECHANIC_NAMES[3], supervisor: DEFAULT_SUPERVISOR, status: "In Progress", estimate: 1100, createdAt: Date.now() - day * 3, dueAt: Date.now() + day }
    ],
    serviceItems: [],
    sales: [
      { id: "S-2291", customer: "Walk-in customer", total: 1450, method: "Bank transfer", date: Date.now() - 1700000, items: 2 },
      { id: "S-2290", customer: "Praveen Kumar", total: 680, method: "Cash", date: Date.now() - 3800000, items: 3 },
      { id: "S-2289", customer: "Walk-in customer", total: 2180, method: "Cash", date: Date.now() - 5900000, items: 2 },
      { id: "S-2288", customer: "Lakshmi N.", total: 920, method: "Bank transfer", date: Date.now() - 8000000, items: 1 },
      { id: "S-2287", customer: "Walk-in customer", total: 360, method: "Cash", date: Date.now() - 10000000, items: 1 }
    ],
    outbox: [],
    conflicts: []
  };
  const state = {
    data: loadData(),
    view: "dashboard",
    currentUser: null,
    taxSettings: { mode: "disabled", labourTaxPercent: 0 },
    users: [],
    purchasing: null,
    purchasingLoading: false,
    billing: null,
    billingLoading: false,
    billingSearch: "",
    service: null,
    serviceLoading: false,
    serviceSearch: "",
    reports: null,
    reportsLoading: false,
    backupRuns: null,
    backupLoading: false,
    backupRunning: false,
    auditLog: null,
    auditLogLoading: false,
    auditSearch: "",
    auditFrom: "",
    auditTo: "",
    reportTo: new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10),
    reportFrom: new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 7) + "-01",
    cart: [],
    inventorySearch: "",
    inventoryCategory: "All categories",
    inventoryNeedsSetupOnly: false,
    jobFilter: "All",
    posSearch: "",
    posCategory: "All categories",
    syncInProgress: false,
    syncError: "",
    barcodeScanStop: null,
    barcodeScannerReady: null,
    toastTimer: null
  };

  function loadData() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) return structuredCloneSafe(initialData);
      const parsed = JSON.parse(saved);
      if (!parsed || !Array.isArray(parsed.products) || !Array.isArray(parsed.jobs) || !Array.isArray(parsed.sales)) {
        throw new Error("Saved data has an invalid shape.");
      }
      if (!Array.isArray(parsed.outbox)) parsed.outbox = [];
      if (!Array.isArray(parsed.conflicts)) parsed.conflicts = [];
      if (!Array.isArray(parsed.serviceItems)) parsed.serviceItems = [];
      const importedProducts = new Map(initialData.products.map(function (product) { return [product.id, product]; }));
      parsed.products.forEach(function (product) {
        const imported = importedProducts.get(product.id);
        if (imported && product.price === 0 && product.cost > 0) product.price = product.cost;
      });
      return parsed;
    } catch (error) {
      console.error("Could not load saved TorqueDesk data.", error);
      return structuredCloneSafe(initialData);
    }
  }

  function resolveStockConflictModal(conflict) {
    const product = state.data.products.find(function (item) { return item.id === conflict.productId; });
    if (!product) {
      showToast("The conflicted part is not available in this device’s inventory.");
      return;
    }
    openModal("Reconcile offline sale", product.name + " · enter the physical count after checking the shelf.", [
      field("physicalCount", "Physical quantity on hand", { type: "number", min: 0, value: product.stock })
    ].join(""), "Save count", function (form) {
      const count = Number(form.get("physicalCount"));
      if (!Number.isSafeInteger(count) || count < 0) {
        showToast("Enter a non-negative whole-number stock count.");
        return false;
      }
      product.stock = count;
      state.data.conflicts = state.data.conflicts.filter(function (item) { return Number(item.id) !== Number(conflict.id); });
      state.data.outbox.push(createSyncEvent("stock.conflict.resolve", {
        conflictId: Number(conflict.id),
        physicalCount: count
      }));
      saveData();
      render();
      showToast("Physical count saved for reconciliation.");
      syncOutbox();
    });
  }

  function structuredCloneSafe(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function saveData() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.data));
      updateSyncStatus();
      return true;
    } catch (error) {
      console.error("Could not save TorqueDesk data.", error);
      showToast("Changes could not be saved in this browser.");
      return false;
    }
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
    });
  }

  function money(amount) {
    return currency.format(Number(amount) || 0);
  }

  function todayStart() {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  }

  function dateLabel(timestamp) {
    return new Date(timestamp).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  }

  function removeDemoRecords() {
    const sampleSales = new Set(initialData.sales.map(function (sale) { return sale.id; }));
    const sampleJobs = new Set(initialData.jobs.map(function (job) { return job.id; }));
    state.data.sales = state.data.sales.filter(function (sale) { return !sampleSales.has(sale.id); });
    state.data.jobs = state.data.jobs.filter(function (job) { return !sampleJobs.has(job.id); });
  }

  function mergeServerSnapshot(snapshot) {
    removeDemoRecords();
    const role = state.currentUser ? state.currentUser.role : "";
    if (snapshot.bankTransferDetails && ["owner", "cashier", "supervisor"].includes(role)) {
      bankTransferDetails = Object.assign({}, snapshot.bankTransferDetails);
    }
    if (snapshot.taxSettings) state.taxSettings = snapshot.taxSettings;
    if (Array.isArray(snapshot.serviceItems)) state.data.serviceItems = snapshot.serviceItems;
    if (["owner", "cashier", "storekeeper"].includes(role)) {
      const serverProducts = new Map(snapshot.products.map(function (product) { return [product.id, product]; }));
      const pendingProductIds = new Set(state.data.outbox.filter(function (event) {
        return event.type === "product.create";
      }).map(function (event) { return event.payload.id; }));
      state.data.products = state.data.products.filter(function (product) {
        return serverProducts.has(product.id) || pendingProductIds.has(product.id);
      });
      state.data.products.forEach(function (product) {
        const serverProduct = serverProducts.get(product.id);
        if (serverProduct) {
          Object.assign(product, serverProduct);
          serverProducts.delete(product.id);
        }
      });
      state.data.products = state.data.products.concat(Array.from(serverProducts.values()));
      if (role === "cashier") {
        state.data.products.forEach(function (product) {
          delete product.cost;
          delete product.minStock;
          delete product.rack;
        });
      }
    } else if (role === "supervisor") {
      state.data.products = (snapshot.products || []).map(function (product) {
        return {
          id: product.id, name: product.name, sku: product.sku,
          stock: product.stock, price: product.price
        };
      });
    } else {
      state.data.products = [];
    }
    if (["owner", "cashier"].includes(role)) {
      const pendingSaleIds = new Set(state.data.outbox.filter(function (event) { return event.type === "sale"; }).map(function (event) { return event.payload.id; }));
      const localPendingSales = state.data.sales.filter(function (sale) { return pendingSaleIds.has(sale.id); });
      const remoteSales = snapshot.sales || [];
      const remoteSaleIds = new Set(remoteSales.map(function (sale) { return sale.id; }));
      state.data.sales = remoteSales.concat(localPendingSales.filter(function (sale) { return !remoteSaleIds.has(sale.id); }));
    } else {
      state.data.sales = [];
    }
    const pendingJobEvents = state.data.outbox.filter(function (event) {
      return event.type === "job.create" || event.type === "job.status" || event.type === "job.mechanic";
    });
    if (["owner", "supervisor", "mechanic"].includes(role)) {
      const pendingJobIds = new Set(pendingJobEvents.filter(function (event) { return event.type === "job.create"; })
        .map(function (event) { return event.payload.id; }));
      const localPendingJobs = state.data.jobs.filter(function (job) { return pendingJobIds.has(job.id); });
      state.data.jobs = (snapshot.jobs || []).concat(localPendingJobs.filter(function (job) {
        return !(snapshot.jobs || []).some(function (remoteJob) { return remoteJob.id === job.id; });
      }));
      pendingJobEvents.filter(function (event) { return event.type === "job.status"; }).forEach(function (event) {
        const job = state.data.jobs.find(function (item) { return item.id === event.payload.id; });
        if (job && !job.invoice) job.status = event.payload.status;
      });
      pendingJobEvents.filter(function (event) { return event.type === "job.mechanic"; }).forEach(function (event) {
        const job = state.data.jobs.find(function (item) { return item.id === event.payload.id; });
        if (job && !job.invoice) job.mechanic = event.payload.mechanic;
      });
    } else {
      state.data.jobs = [];
    }
    state.data.conflicts = ["owner", "storekeeper"].includes(role) ? snapshot.conflicts || [] : [];
    state.data.outbox.filter(function (event) { return event.type === "product.price.update"; }).forEach(function (event) {
      const product = state.data.products.find(function (item) { return item.id === event.payload.id; });
      if (product) {
        product.price = event.payload.price;
        if (Number.isSafeInteger(event.payload.minStock)) product.minStock = event.payload.minStock;
      }
    });
    state.data.outbox.filter(function (event) { return event.type === "product.barcode.update"; }).forEach(function (event) {
      const product = state.data.products.find(function (item) { return item.id === event.payload.id; });
      if (product) product.barcode = event.payload.barcode;
    });
  }

  function createSyncEvent(type, payload) {
    return {
      eventId: typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2),
      type: type,
      payload: payload
    };
  }

  function timeLabel(timestamp) {
    return new Date(timestamp).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  }

  function getStockStatus(product) {
    if (product.stock <= 0) return { text: "Out of stock", className: "badge-out" };
    if (product.minStock <= 0) return { text: "Set minimum", className: "badge-low" };
    if (product.stock <= product.minStock) return { text: "Low stock", className: "badge-low" };
    return { text: "In stock", className: "badge-ok" };
  }

  function getJobBadge(status) {
    if (status === "Completed") return "badge-complete";
    if (status === "In Progress") return "badge-progress";
    return "badge-pending";
  }

  function getInitials(name) {
    return String(name).split(/\s+/).slice(0, 2).map(function (part) { return part.charAt(0); }).join("").toUpperCase();
  }

  function pageHeading(eyebrow, title, description, buttonText, buttonAction, icon) {
    return '<div class="page-heading"><div><div class="eyebrow">' + eyebrow + '</div><h1>' + title + '</h1><p>' + description + '</p></div>' +
      (buttonText ? '<button class="button button-primary" data-action="' + buttonAction + '"><span>' + (icon || "+") + '</span><span class="button-label">' + buttonText + '</span></button>' : "") + '</div>';
  }

  function dashboardView() {
    const todaySales = state.data.sales.filter(function (sale) { return sale.date >= todayStart(); });
    const revenue = todaySales.reduce(function (sum, sale) { return sum + sale.total; }, 0);
    const inProgress = state.data.jobs.filter(function (job) { return job.status === "In Progress"; }).length;
    const alerts = state.data.products.filter(function (product) {
      return product.stock <= Math.max(product.minStock, LOW_STOCK_REORDER_THRESHOLD);
    });
    const canQueueLowStock = location.protocol !== "file:" &&
      (!state.currentUser || ["owner", "storekeeper"].includes(state.currentUser.role));
    const configuredMinimums = state.data.products.filter(function (product) { return product.minStock > 0; }).length;
    const recent = state.data.sales.slice().sort(function (a, b) { return b.date - a.date; }).slice(0, 4);
    const hour = new Date().getHours();
    const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
    return pageHeading(new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" }).toUpperCase(), greeting + ", Ravi", "Here’s what’s happening at your dealership today.", "New sale", "open-pos", "＋") +
      '<section class="stats-grid">' +
      statCard("Today’s sales", money(revenue), "↗", "blue", '<span class="positive">' + todaySales.length + ' transactions</span> recorded today') +
      statCard("Active service jobs", String(inProgress), "⚙", "green", state.data.jobs.filter(function (job) { return job.status === "Pending"; }).length + " waiting for service") +
      statCard("Inventory items", String(state.data.products.length), "▦", "gold", state.data.products.reduce(function (sum, product) { return sum + product.stock; }, 0) + " total units in stock") +
      statCard("Stock alerts", String(alerts.length), "!", "", alerts.length ? "At or below minimum stock or the 5-unit threshold" : configuredMinimums === state.data.products.length ? "All parts are above minimum" : "Minimum levels missing for " + (state.data.products.length - configuredMinimums) + " parts") +
      '</section>' +
      '<div class="dashboard-grid"><section class="panel"><div class="panel-heading"><div><h2>Counter sales</h2><p>Sales revenue over the last 7 days</p></div><div class="chart-legend"><span><i class="legend-dot"></i>Sales</span></div></div>' + renderChart() + '</section>' +
      '<section class="panel"><div class="panel-heading"><div><h2>Stock alerts</h2><p>Parts to reorder soon</p></div><button class="text-link" data-view="inventory">View inventory</button></div><div class="alert-list">' + (alerts.length ? alerts.slice(0, 4).map(function (product) {
        return '<div class="alert-row"><span class="alert-symbol">!</span><div class="alert-copy"><strong>' + escapeHtml(product.name) + '</strong><small>' + escapeHtml(product.sku) + ' · Rack ' + escapeHtml(product.rack) + '</small></div><span class="alert-stock">' + product.stock + ' left</span>' + (canQueueLowStock && product.stock <= LOW_STOCK_REORDER_THRESHOLD ? '<button class="text-link" data-action="add-low-stock-to-purchasing" data-id="' + escapeHtml(product.id) + '">Order</button>' : "") + '</div>';
      }).join("") : '<div class="empty-state">' + (configuredMinimums === state.data.products.length ? "No stock alerts. You’re all set." : "Set minimum stock levels to enable alerts for every part.") + '</div>') +
      state.data.conflicts.map(function (conflict) {
        const product = state.data.products.find(function (item) { return item.id === conflict.productId; });
        const canResolve = !state.currentUser || ["owner", "storekeeper"].includes(state.currentUser.role);
        return '<div class="alert-row"><span class="alert-symbol">↻</span><div class="alert-copy"><strong>' + escapeHtml(product ? product.name : conflict.product || "Part") + ' · count needed</strong><small>Offline sale: ' + conflict.requested + ' sold; server had ' + conflict.available + '</small></div>' + (canResolve ? '<button class="text-link" data-action="resolve-stock-conflict" data-id="' + escapeHtml(conflict.id) + '">Resolve</button>' : '<span class="alert-stock">Needs count</span>') + '</div>';
      }).join("") + '</div></section></div>' +
      '<section class="panel activity-panel"><div class="panel-heading"><div><h2>Recent sales</h2><p>Latest counter transactions</p></div><button class="text-link" data-view="pos">Open point of sale</button></div><div class="activity-list">' + (recent.length ? recent.map(function (sale) {
        return '<div class="activity-row"><span class="activity-mark">▤</span><div class="activity-body"><strong>' + escapeHtml(sale.customer) + '</strong><small>' + escapeHtml(sale.id) + ' · ' + sale.items + (sale.items === 1 ? " item" : " items") + ' · ' + timeLabel(sale.date) + '</small></div><span class="activity-amount">' + money(sale.total) + '</span></div>';
      }).join("") : '<div class="empty-state">Sales will appear here after checkout.</div>') + '</div></section>';
  }

  function statCard(label, value, icon, tone, foot) {
    return '<article class="stat-card"><div class="stat-top"><span>' + label + '</span><span class="stat-icon ' + tone + '">' + icon + '</span></div><div class="stat-value">' + value + '</div><div class="stat-foot">' + foot + '</div></article>';
  }

  function renderChart() {
    const start = todayStart();
    const totals = Array.from({ length: 7 }, function (_, index) {
      const date = start - (6 - index) * day;
      return state.data.sales.filter(function (sale) {
        return sale.date >= date && sale.date < date + day;
      }).reduce(function (sum, sale) { return sum + sale.total; }, 0);
    });
    const maxTotal = Math.max.apply(null, totals);
    const scale = Math.max(1000, Math.ceil(maxTotal / 4 / 1000) * 1000);
    const points = totals.map(function (total, index) {
      return (index * 100 / 6) + "," + (95 - total / (scale * 4) * 85);
    }).join(" ");
    const ticks = Array.from({ length: 5 }, function (_, index) {
      return '<span>' + (index === 4 ? "LKR 0" : "LKR " + ((scale * (4 - index)) / 1000) + "k") + '</span>';
    }).join("");
    const labels = Array.from({ length: 7 }, function (_, index) { return dateLabel(start - (6 - index) * day); });
    return '<div class="chart-wrap"><div class="chart-labels-y">' + ticks + '</div><div class="chart-grid"></div><svg class="chart-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label="Counter sales revenue over the last seven days"><defs><linearGradient id="salesFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ee5b36" stop-opacity=".16"/><stop offset="1" stop-color="#ee5b36" stop-opacity="0"/></linearGradient></defs><polygon points="0,100 ' + points + ' 100,100" fill="url(#salesFill)"/><polyline points="' + points + '" fill="none" stroke="#ee5b36" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/></svg><div class="chart-labels-x">' + labels.map(function (label) { return "<span>" + label + "</span>"; }).join("") + '</div></div>';
  }

  function inventoryView() {
    const categories = ["All categories"].concat(Array.from(new Set(state.data.products.map(function (product) { return product.category; }))));
    const missingBarcodeCount = state.data.products.filter(function (product) { return !String(product.barcode || "").trim(); }).length;
    const savedBarcodeCount = state.data.products.length - missingBarcodeCount;
    const setupCount = state.data.products.filter(function (product) {
      return product.minStock <= 0 || product.price <= product.cost;
    }).length;
    const filtered = state.data.products.filter(function (product) {
      const search = state.inventorySearch.toLowerCase();
      const matchesSearch = !search || [product.name, product.sku, product.barcode, product.rack].some(function (value) { return String(value).toLowerCase().includes(search); });
      const needsSetup = product.minStock <= 0 || product.price <= product.cost;
      return matchesSearch && (state.inventoryCategory === "All categories" || product.category === state.inventoryCategory) &&
        (!state.inventoryNeedsSetupOnly || needsSetup);
    });
    const taxSettingsAction = state.currentUser && state.currentUser.role === "owner"
      ? '<button class="button button-secondary" data-action="tax-settings">Tax setup · ' + escapeHtml(state.taxSettings.mode) + '</button>'
      : "";
    const barcodeLabelsAction = (!state.currentUser || ["owner", "storekeeper"].includes(state.currentUser.role))
      ? '<button class="button button-secondary" data-action="barcode-labels" aria-label="Barcode labels: ' + missingBarcodeCount + ' parts missing codes, ' + savedBarcodeCount + ' labels saved">▤ <span class="button-label">Barcode labels · ' + missingBarcodeCount + ' missing</span></button>'
      : "";
    return pageHeading("PARTS & STOCK", "Inventory", state.data.products.length + " parts across your racks and bins. Tax is off until the owner confirms the dealership's tax rules.", "Add part", "add-product", "＋") +
      '<div class="table-panel"><div class="table-tools"><label class="search-field"><span>⌕</span><input id="inventory-search" type="search" placeholder="Search parts, SKU, barcode..." value="' + escapeHtml(state.inventorySearch) + '"></label><select class="tool-select" id="inventory-category">' + categories.map(function (category) { return '<option' + (category === state.inventoryCategory ? " selected" : "") + '>' + escapeHtml(category) + '</option>'; }).join("") + '</select><button class="button button-secondary" data-action="toggle-inventory-setup">' + (state.inventoryNeedsSetupOnly ? "Show all parts" : "Needs setup · " + setupCount) + '</button>' + taxSettingsAction + barcodeLabelsAction + '<button class="button button-secondary" data-action="export-inventory">↓ <span class="button-label">Export</span></button></div>' +
      '<div class="table-wrap"><table><thead><tr><th>Part</th><th>Category</th><th>Rack / bin</th><th>In stock</th><th>Unit price</th><th>Tax %</th><th>Status</th><th></th></tr></thead><tbody>' +
      (filtered.length ? filtered.map(function (product) {
        const status = getStockStatus(product);
        const priceLabel = Number(product.price) > 0
          ? money(product.price) + (product.price <= product.cost ? '<small class="purchase-subline">Review margin · cost ' + money(product.cost) + '</small>' : "")
          : "Not set";
        const taxPercent = Number(product.taxPercent) || 0;
        return '<tr><td><div class="part-cell"><span class="part-icon">▦</span><div><strong>' + escapeHtml(product.name) + '</strong><small>' + escapeHtml(product.sku) + ' · ' + escapeHtml(product.barcode) + '</small></div></div></td><td><span class="category-chip">' + escapeHtml(product.category) + '</span></td><td>' + escapeHtml(product.rack) + '</td><td><strong>' + product.stock + '</strong> <span style="color:#a0a4ad">/ min ' + product.minStock + '</span></td><td>' + priceLabel + '</td><td>' + taxPercent + '%' + (state.taxSettings.mode === "disabled" && taxPercent > 0 ? '<small class="purchase-subline">not applied</small>' : "") + '</td><td><span class="badge ' + status.className + '">' + status.text + '</span></td><td>' + (location.protocol !== "file:" && state.currentUser && ["owner", "storekeeper"].includes(state.currentUser.role) && product.stock <= LOW_STOCK_REORDER_THRESHOLD ? '<button class="row-action" data-action="add-low-stock-to-purchasing" data-id="' + escapeHtml(product.id) + '" title="Add to Purchasing order list">Order</button>' : "") + '<button class="row-action" data-action="edit-price" data-id="' + escapeHtml(product.id) + '" aria-label="Set selling price and minimum stock for ' + escapeHtml(product.name) + '" title="Set selling price and minimum stock">Setup</button>' + (state.currentUser && state.currentUser.role === "owner" ? '<button class="row-action" data-action="edit-product-tax" data-id="' + escapeHtml(product.id) + '" aria-label="Set tax rate for ' + escapeHtml(product.name) + '" title="Set tax rate">Tax</button>' : "") + '<button class="row-action" data-action="edit-barcode" data-id="' + escapeHtml(product.id) + '" aria-label="Set barcode for ' + escapeHtml(product.name) + '" title="Set barcode or QR value">Code</button><button class="row-action" data-action="adjust-stock" data-id="' + escapeHtml(product.id) + '" aria-label="Adjust stock for ' + escapeHtml(product.name) + '" title="Adjust stock">＋</button></td></tr>';
      }).join("") : '<tr><td colspan="8"><div class="empty-state">No parts found. Try a different search or category.</div></td></tr>') +
      '</tbody></table></div><div class="table-tools"><span style="color:#999da6;font-size:10px">Showing ' + filtered.length + ' of ' + state.data.products.length + ' parts. Setup filter includes missing minimum stock or a selling price at/below cost.</span></div></div>';
  }

  function posView() {
    const categories = ["All categories"].concat(Array.from(new Set(state.data.products.map(function (product) {
      return product.category || "Other";
    }))).sort(function (left, right) {
      return left.localeCompare(right, "en", { sensitivity: "base" });
    }));
    const products = state.data.products.slice().sort(function (left, right) {
      return left.name.localeCompare(right.name, "en", { sensitivity: "base" });
    }).filter(function (product) {
      const search = state.posSearch.toLowerCase();
      const matchesSearch = !search || [product.name, product.sku, product.barcode].some(function (value) { return String(value).toLowerCase().includes(search); });
      return matchesSearch && (state.posCategory === "All categories" || (product.category || "Other") === state.posCategory);
    });
    const taxSummary = cartTaxTotals();
    const taxMode = state.taxSettings.mode;
    const itemCount = cartQuantity();
    const itemCountLabel = itemCount + (itemCount === 1 ? " item" : " items");
    const mobileCheckout = state.cart.length
      ? '<div class="pos-mobile-summary"><div><span>Current bill · ' + itemCountLabel + '</span><strong>' + money(taxSummary.total) + '</strong></div><button class="button button-primary" data-action="checkout">Checkout</button></div>'
      : "";
    return pageHeading("COUNTER SALES", "Point of sale", "Scan a part or choose it below to add it to the bill.", "", "", "") +
      '<div class="pos-layout' + (state.cart.length ? " pos-has-cart" : "") + '"><section class="pos-panel"><div class="pos-controls"><label class="scan-wrap"><span>⌕</span><input id="pos-search" type="search" aria-label="Search or scan a part" placeholder="Scan barcode or search part..." value="' + escapeHtml(state.posSearch) + '"></label><button class="button button-secondary camera-scan-button" data-action="camera-scan" type="button">Camera scan</button></div><div class="pos-filter-row"><label>Category<select id="pos-category" aria-label="Filter parts by category">' + categories.map(function (category) {
        return '<option' + (category === state.posCategory ? " selected" : "") + '>' + escapeHtml(category) + '</option>';
      }).join("") + '</select></label><span class="pos-result-count">' + products.length + ' part' + (products.length === 1 ? "" : "s") + '</span></div><div class="product-grid">' +
      (products.length ? products.map(function (product) {
        const priceSet = Number(product.price) > 0;
        const lowStock = Number.isSafeInteger(product.minStock) && product.minStock > 0 && product.stock > 0 && product.stock <= product.minStock;
        const stockLabel = product.stock < 1 ? "Out of stock" : lowStock ? "Low stock · " + product.stock + " left" : product.stock + " in stock";
        const stockClass = product.stock < 1 ? "out" : lowStock ? "low" : "ok";
        return '<button class="product-tile" data-action="add-to-cart" data-id="' + escapeHtml(product.id) + '"' + (product.stock < 1 || !priceSet ? " disabled" : "") + '><span class="tile-icon">▦</span><span class="tile-stock tile-stock-' + stockClass + '">' + stockLabel + '</span><strong>' + escapeHtml(product.name) + '</strong><small>' + escapeHtml(product.sku) + '</small><span class="tile-price">' + (priceSet ? money(product.price) : "Price not set") + '</span></button>';
      }).join("") : '<div class="empty-state">No parts match your search.</div>') + '</div></section>' +
      '<aside class="pos-panel cart-panel"><div class="cart-title"><h2>Current bill</h2><span class="cart-count">' + itemCountLabel + '</span></div><div class="cart-items">' +
      (state.cart.length ? state.cart.map(function (line) {
        const index = state.cart.indexOf(line);
        return '<div class="cart-line"><div><div class="cart-line-name">' + escapeHtml(line.name) + '</div><div class="cart-line-sub">' + money(line.price) + ' each' +
          (taxMode === "inclusive" ? " · tax included" : taxMode === "exclusive" ? " · tax added at checkout" : "") +
          '</div><div class="qty-control"><button data-action="cart-qty" data-id="' + escapeHtml(line.id) + '" data-change="-1" aria-label="Decrease quantity">−</button><span>' + line.quantity + '</span><button data-action="cart-qty" data-id="' + escapeHtml(line.id) + '" data-change="1" aria-label="Increase quantity">+</button></div></div><div class="cart-line-total">' + money(taxSummary.items[index].total) + '</div></div>';
      }).join("") : '<div class="cart-empty">Your bill is empty.<br>Choose a part to get started.</div>') +
      '</div><div class="cart-totals"><div class="total-row"><span>Subtotal before tax</span><span>' + money(taxSummary.subtotal) + '</span></div><div class="total-row"><span>Tax' +
      (taxMode === "inclusive" ? " · included" : taxMode === "exclusive" ? " · added" : "") +
      '</span><span>' + money(taxSummary.taxTotal) + '</span></div><div class="total-row grand"><span>Total due</span><span>' + money(taxSummary.total) + '</span></div></div><div class="cart-payment"><select id="payment-method" aria-label="Payment method"><option>Cash</option><option>Bank transfer</option></select><button class="button button-secondary" data-action="customer-name">Add customer</button></div><label class="payment-amount-field">Paid now (LKR)<input id="payment-amount" type="number" min="0" max="' + taxSummary.total + '" step="1" value="' + taxSummary.total + '" aria-label="Amount paid now"></label><button class="button button-primary cart-checkout" data-action="checkout"' + (state.cart.length ? "" : " disabled") + '>Complete sale · ' + money(taxSummary.total) + '</button></aside></div>' + mobileCheckout;
  }

  function jobsView() {
    const columns = ["Pending", "In Progress", "Completed"];
    let jobs = state.data.jobs.slice().sort(function (a, b) { return b.createdAt - a.createdAt; });
    if (state.currentUser && state.currentUser.role === "mechanic") {
      jobs = jobs.filter(function (job) { return job.mechanic.toLowerCase() === state.currentUser.displayName.toLowerCase(); });
    }
    if (state.jobFilter !== "All") jobs = jobs.filter(function (job) { return job.status === state.jobFilter; });
    const canManageServiceItems = state.currentUser && ["owner", "supervisor"].includes(state.currentUser.role);
    return pageHeading("WORKSHOP", "Service jobs", "Manage check-ins, estimates and work in progress.", "New job card", "add-job", "＋") +
      '<div class="table-tools job-tools"><select class="tool-select" id="job-filter"><option' + (state.jobFilter === "All" ? " selected" : "") + ' value="All">All service jobs</option>' + columns.map(function (column) { return '<option' + (state.jobFilter === column ? " selected" : "") + '>' + column + '</option>'; }).join("") + '</select><span style="color:#999da6;font-size:10px">' + jobs.length + ' job cards</span>' +
      (canManageServiceItems ? '<button class="button button-secondary" data-action="manage-service-items">Service concerns &amp; prices</button>' : "") + '</div><div class="job-board">' +
      columns.map(function (column) {
        const columnJobs = jobs.filter(function (job) { return job.status === column; });
        return '<section class="job-column"><div class="column-heading"><span>' + column + '</span><span>' + columnJobs.length + '</span></div><div class="job-stack">' +
          (columnJobs.length ? columnJobs.map(function (job) {
            const nextStatus = job.status === "Pending" ? "In Progress" : "";
            const statusNote = job.status === "In Progress" ? "Awaiting final bill" : "Ready";
            return '<article class="job-card"><div class="job-card-top"><span class="job-number">' + escapeHtml(job.id) + '</span><span class="badge ' + getJobBadge(job.status) + '">' + escapeHtml(job.status) + '</span></div><h3>' + escapeHtml(job.customer) + '</h3><div class="job-vehicle">' + escapeHtml(job.vehicle) + '</div><span class="job-reg">' + escapeHtml(job.registration) + '</span><div class="job-meta"><span>Concern</span><strong>' + escapeHtml(job.concern) + '</strong></div><div class="job-meta"><span>Odometer</span><strong>' + Number(job.odometerKm || 0).toLocaleString("en-LK") + ' km</strong></div><div class="job-meta"><span>' + (job.invoice ? "Final bill" : "Est. amount") + '</span><strong>' + money(job.invoice ? job.invoice.total : job.estimate) + '</strong></div><div class="job-meta"><span>Due ' + dateLabel(job.dueAt) + '</span><strong>' + escapeHtml(job.phone) + '</strong></div><div class="job-card-footer"><span class="job-mechanic"><i class="mini-avatar">' + getInitials(job.mechanic) + '</i>' + escapeHtml(job.mechanic) + '</span>' + (nextStatus ? '<button class="job-next" data-action="advance-job" data-id="' + escapeHtml(job.id) + '">Mark ' + nextStatus.toLowerCase() + ' →</button>' : '<span class="badge ' + (job.invoice ? "badge-complete" : "badge-ok") + '">' + statusNote + '</span>') + '</div><button class="job-photo-button" data-action="print-service-job-card" data-id="' + escapeHtml(job.id) + '">Print customer job card</button><button class="job-photo-button" data-action="view-job-estimate" data-id="' + escapeHtml(job.id) + '">View estimated bill</button>' + (canManageServiceItems ? (job.invoice ? '<button class="job-photo-button" data-action="view-service-invoice" data-id="' + escapeHtml(job.id) + '">View final bill</button>' : '<button class="job-photo-button" data-action="service-job-billing" data-id="' + escapeHtml(job.id) + '">Parts &amp; final bill</button>') : "") + (canManageServiceItems && !job.invoice ? '<div class="job-admin-actions"><button class="job-photo-button" data-action="edit-job-card" data-id="' + escapeHtml(job.id) + '">Edit job card</button>' + (!(job.issuedParts || []).length ? '<button class="job-photo-button job-delete-action" data-action="delete-job-card" data-id="' + escapeHtml(job.id) + '">Delete job card</button>' : "") + '</div>' : "") + '<button class="job-photo-button" data-action="job-photos" data-id="' + escapeHtml(job.id) + '">Add / view vehicle photos</button></article>';
          }).join("") : '<div class="empty-state">No ' + column.toLowerCase() + ' jobs.</div>') + '</div></section>';
      }).join("") + '</div>';
  }

  function usersView() {
    return pageHeading("TEAM & PERMISSIONS", "Staff & access", "Create individual accounts with role-based access.", "Add staff member", "add-user", "＋") +
      '<div class="table-panel"><div class="table-tools"><button class="button button-secondary" data-action="change-own-password">Change my password</button></div><div class="table-wrap"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th></tr></thead><tbody>' +
      (state.users.length ? state.users.map(function (user) {
        return '<tr><td><strong>' + escapeHtml(user.displayName) + '</strong></td><td>' + escapeHtml(user.username) + '</td><td><span class="category-chip">' + escapeHtml(user.role) + '</span></td><td><span class="badge ' + (user.active ? "badge-ok" : "badge-out") + '">' + (user.active ? "Active" : "Disabled") + '</span></td></tr>';
      }).join("") : '<tr><td colspan="4"><div class="empty-state">No staff accounts loaded yet.</div></td></tr>') +
      '</tbody></table></div></div>';
  }

  function auditLogView() {
    const records = state.auditLog && state.auditLog.records || [];
    const rows = records.map(function (record) {
      return '<tr><td>' + escapeHtml(new Date(record.createdAt).toLocaleString("en-LK", { dateStyle: "medium", timeStyle: "short" })) +
        '</td><td><strong>' + escapeHtml(record.actorName) + '</strong><small class="audit-actor">' + escapeHtml(record.actorUsername) + ' · ' + escapeHtml(record.actorRole) + '</small></td>' +
        '<td><span class="category-chip">' + escapeHtml(record.action) + '</span></td><td>' + escapeHtml(record.entity) + ' · ' + escapeHtml(record.entityId) +
        '</td><td><details><summary>View details</summary><pre>' + escapeHtml(JSON.stringify(record.details, null, 2)) + '</pre></details></td></tr>';
    }).join("");
    return pageHeading("ADMINISTRATION", "Audit log", "Review business changes with the actor and local date/time.", "Refresh log", "refresh-audit-log", "↻") +
      '<form id="audit-log-filter" class="audit-log-filters"><label>Search actions, records or staff<input type="search" name="search" value="' + escapeHtml(state.auditSearch) + '" maxlength="100" placeholder="e.g. job.updated or cashier name"></label><label>From<input type="date" name="from" value="' + escapeHtml(state.auditFrom) + '"></label><label>To<input type="date" name="to" value="' + escapeHtml(state.auditTo) + '"></label><button class="button button-secondary" type="submit">Apply filters</button><button class="button button-secondary" type="button" data-action="clear-audit-filters">Clear</button></form>' +
      '<div class="table-panel"><div class="audit-log-caption">' + (state.auditLogLoading ? "Loading audit records…" : "Latest " + (state.auditLog ? state.auditLog.limit : 250) + " matching records") + '</div><div class="table-wrap"><table class="audit-log-table"><thead><tr><th>Date / time</th><th>Who</th><th>Action</th><th>Record</th><th>Details</th></tr></thead><tbody>' +
      (rows || '<tr><td colspan="5"><div class="empty-state">' + (state.auditLogLoading ? "Loading…" : "No audit records match these filters.") + '</div></td></tr>') +
      '</tbody></table></div></div>';
  }

  async function loadAuditLog() {
    if (!state.currentUser || state.currentUser.role !== "owner") return;
    state.auditLogLoading = true;
    if (state.view === "audit-log") render();
    try {
      const query = new URLSearchParams();
      if (state.auditSearch) query.set("search", state.auditSearch);
      if (state.auditFrom) query.set("from", state.auditFrom);
      if (state.auditTo) query.set("to", state.auditTo);
      const suffix = query.toString();
      state.auditLog = await serviceRequest("/api/audit-log" + (suffix ? "?" + suffix : ""));
    } catch (error) {
      console.error("Could not load audit records.", error);
      showToast("Could not load audit log: " + error.message);
    } finally {
      state.auditLogLoading = false;
      if (state.view === "audit-log") render();
    }
  }

  function purchasingView() {
    const data = state.purchasing;
    if (!data) {
      return pageHeading("STOCK & SUPPLIERS", "Purchasing", "Track suppliers, purchase orders, received stock and balances.", "Add supplier", "add-supplier", "＋") +
        '<div class="table-panel"><div class="empty-state">' + (state.purchasingLoading ? "Loading purchasing records…" : "Purchasing records have not loaded yet.") + '</div></div>';
    }
    const openOrders = data.orders.filter(function (order) { return !order.isDraft && (order.status === "Ordered" || order.status === "Partially Received"); }).length;
    const draftOrders = data.orders.filter(function (order) { return order.isDraft; }).length;
    const payable = data.suppliers.reduce(function (sum, supplier) { return sum + Math.max(0, supplier.balance); }, 0);
    const received = data.receipts.reduce(function (sum, receipt) { return sum + receipt.total; }, 0);
    const reorder = data.reorderSuggestions || { policy: { lookbackDays: 90, bufferDays: 14, defaultLeadTimeDays: 14 }, items: [] };
    const queueItems = data.grnQueue || [];
    const queuedIds = new Set(queueItems.map(function (item) { return item.productId; }));
    const lowStockItems = data.lowStockProducts || [];
    const lowStockPanel = '<section class="table-panel purchasing-panel"><div class="table-tools"><div><strong>Low-stock suggestions</strong><p class="purchase-subline">Parts with five or fewer units in stock. Add the parts you want included in the client order list.</p></div></div><div class="table-wrap"><table><thead><tr><th>Part</th><th>Part number</th><th>Stock</th><th>Part cost</th><th></th></tr></thead><tbody>' +
      (lowStockItems.length ? lowStockItems.map(function (item) {
        return '<tr><td><strong>' + escapeHtml(item.name) + '</strong></td><td>' + escapeHtml(item.sku) + '</td><td>' + item.stock + '</td><td>' + money(item.cost) + '</td><td><button class="row-action" data-action="add-low-stock-to-purchasing" data-id="' + escapeHtml(item.productId) + '"' + (queuedIds.has(item.productId) ? " disabled" : "") + '>' + (queuedIds.has(item.productId) ? "Added" : "Add to order list") + '</button></td></tr>';
      }).join("") : '<tr><td colspan="5"><div class="empty-state">No parts are at or below five units in stock.</div></td></tr>') +
      '</tbody></table></div></section>';
    const grnQueuePanel = '<section class="table-panel purchasing-panel"><div class="table-tools"><div><strong>Client order list</strong><p class="purchase-subline">Print or save a PDF with each part code, name and current stock. The client will decide order quantities.</p></div><button class="button button-primary" data-action="print-low-stock-order-list"' + (!queueItems.length ? " disabled" : "") + '>↓ Print / Save as PDF</button></div><div class="table-wrap"><table><thead><tr><th>Part code</th><th>Part name</th><th>Current stock</th><th></th></tr></thead><tbody>' +
      (queueItems.length ? queueItems.map(function (item) {
        return '<tr><td>' + escapeHtml(item.sku) + '</td><td>' + escapeHtml(item.name) + '</td><td>' + item.stock + '</td><td><button class="row-action" data-action="remove-grn-queue-item" data-id="' + escapeHtml(item.productId) + '">Remove</button></td></tr>';
      }).join("") : '<tr><td colspan="4"><div class="empty-state">Add low-stock parts here from Inventory or the dashboard.</div></td></tr>') +
      '</tbody></table></div></section>';
    return pageHeading("STOCK & SUPPLIERS", "Purchasing", "Receive goods into inventory, manage returns and track supplier balances.", "Add supplier", "add-supplier", "＋") +
      '<section class="stats-grid">' +
      statCard("Suppliers", String(data.suppliers.length), "♙", "blue", "Saved supplier accounts") +
      statCard("Open purchase orders", String(openOrders), "▤", "gold", "Ordered or partly received") +
      statCard("Draft orders", String(draftOrders), "✓", "gold", "Waiting for owner approval") +
      statCard("Supplier balances", money(payable), "LKR", "green", "Payable balance; supplier credits excluded") +
      statCard("Received purchases", money(received), "↓", "", "Latest 100 goods receipts") +
      '</section>' +
      lowStockPanel + grnQueuePanel +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><div><strong>Suggested reorders</strong><p class="purchase-subline">Based on the last ' + reorder.policy.lookbackDays + ' days of net sales, supplier lead time plus a ' + reorder.policy.bufferDays + '-day buffer, current stock, open orders and drafts.</p></div></div><div class="table-wrap"><table><thead><tr><th>Part</th><th>Stock</th><th>Sold · 90d</th><th>Supplier lead time</th><th>On order / draft</th><th>Suggested qty</th><th>Reason</th><th></th></tr></thead><tbody>' +
      (reorder.items.length ? reorder.items.map(function (item) {
        return '<tr><td><strong>' + escapeHtml(item.name) + '</strong><small class="purchase-subline">' + escapeHtml(item.sku) + ' · ' + money(item.cost) + ' unit cost</small></td><td>' + item.stock + ' / target ' + item.targetStock + '</td><td>' + item.soldLast90Days + '<small class="purchase-subline">' + item.averageDailyDemand + ' per day</small></td><td>' + escapeHtml(item.supplierName || "Choose supplier") + '<small class="purchase-subline">' + item.leadTimeDays + ' days · ' + escapeHtml(item.leadTimeSource) + '</small></td><td>' + item.onOrderQuantity + (item.draftQuantity ? '<small class="purchase-subline">' + item.draftQuantity + ' in draft</small>' : "") + '</td><td><strong>' + item.suggestedQuantity + '</strong></td><td>' + escapeHtml(item.reason) + (item.daysOfStock == null ? "" : '<small class="purchase-subline">About ' + item.daysOfStock + ' days of stock</small>') + '</td><td><button class="row-action" data-action="create-reorder-draft" data-id="' + escapeHtml(item.productId) + '">Create draft</button></td></tr>';
      }).join("") : '<tr><td colspan="8"><div class="empty-state">No parts currently need reordering based on saved minimum levels and recent sales.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Purchase orders</strong><button class="button button-primary" data-action="create-purchase-order">＋ New purchase order</button></div><div class="table-wrap"><table><thead><tr><th>Order</th><th>Supplier</th><th>Created</th><th>Items</th><th>Value</th><th>Status</th><th>Actions</th></tr></thead><tbody>' +
      (data.orders.length ? data.orders.map(function (order) {
        const canReceive = !order.isDraft && (order.status === "Ordered" || order.status === "Partially Received");
        const canReturn = order.items.some(function (item) { return item.returnableQuantity > 0; });
        const summary = order.items.map(function (item) { return escapeHtml(item.productName) + " × " + item.quantity; }).join(", ");
        const displayStatus = order.isDraft ? "Draft" : order.status;
        const badgeClass = order.isDraft ? "badge-pending" : order.status === "Received" ? "badge-ok" : order.status === "Partially Received" ? "badge-progress" : "badge-pending";
        const approveButton = order.isDraft && state.currentUser && state.currentUser.role === "owner"
          ? '<button class="row-action" data-action="approve-reorder-purchase-order" data-id="' + escapeHtml(order.id) + '">Review &amp; approve</button>'
          : "";
        const discardButton = order.isDraft && state.currentUser && state.currentUser.role === "owner"
          ? '<button class="row-action" data-action="discard-reorder-purchase-order" data-id="' + escapeHtml(order.id) + '">Discard draft</button>'
          : "";
        const printButton = order.isDraft || order.status === "Cancelled" ? "" : '<button class="row-action" data-action="print-purchase-order" data-id="' + escapeHtml(order.id) + '">Print / PDF</button>';
        return '<tr><td><strong>' + escapeHtml(order.id.slice(0, 8).toUpperCase()) + '</strong><small class="purchase-subline">' + escapeHtml(order.notes || "No notes") + '</small></td><td>' + escapeHtml(order.supplierName) + '</td><td>' + dateLabel(order.orderedAt) + '</td><td><span title="' + summary + '">' + order.items.length + ' part' + (order.items.length === 1 ? "" : "s") + '</span></td><td>' + money(order.orderedTotal) + '<small class="purchase-subline">Received ' + money(order.receivedTotal) + '</small></td><td><span class="badge ' + badgeClass + '">' + escapeHtml(displayStatus) + '</span></td><td>' + printButton + approveButton + discardButton + (canReceive ? '<button class="row-action" data-action="receive-purchase-order" data-id="' + escapeHtml(order.id) + '">Receive</button>' : "") + (canReturn ? '<button class="row-action" data-action="return-purchase-order" data-id="' + escapeHtml(order.id) + '">Return</button>' : "") + '</td></tr>';
      }).join("") : '<tr><td colspan="7"><div class="empty-state">No purchase orders yet. Create an order to begin receiving stock.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Suppliers</strong><span class="purchase-subline">Balances are opening balance + received goods − payments − returns.</span></div><div class="table-wrap"><table><thead><tr><th>Supplier</th><th>Contact</th><th>Phone</th><th>Lead time</th><th>Balance</th><th></th></tr></thead><tbody>' +
      (data.suppliers.length ? data.suppliers.map(function (supplier) {
        return '<tr><td><strong>' + escapeHtml(supplier.name) + '</strong><small class="purchase-subline">' + escapeHtml(supplier.email || supplier.address || "") + '</small></td><td>' + escapeHtml(supplier.contactName || "—") + '</td><td>' + escapeHtml(supplier.phone || "—") + '</td><td>' + supplier.leadTimeDays + ' days</td><td><strong>' + money(supplier.balance) + '</strong></td><td><button class="row-action" data-action="edit-supplier-lead-time" data-id="' + escapeHtml(supplier.id) + '">Set lead time</button><button class="row-action" data-action="pay-supplier" data-id="' + escapeHtml(supplier.id) + '">Record payment</button></td></tr>';
      }).join("") : '<tr><td colspan="6"><div class="empty-state">No suppliers saved yet.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Recent goods receipts</strong></div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Supplier</th><th>Order</th><th>Reference</th><th>Received value</th></tr></thead><tbody>' +
      (data.receipts.length ? data.receipts.slice(0, 20).map(function (receipt) {
        return '<tr><td>' + dateLabel(receipt.receivedAt) + '</td><td>' + escapeHtml(receipt.supplierName) + '</td><td>' + escapeHtml(receipt.purchaseOrderId.slice(0, 8).toUpperCase()) + '</td><td>' + escapeHtml(receipt.reference || "—") + '</td><td>' + money(receipt.total) + '</td></tr>';
      }).join("") : '<tr><td colspan="5"><div class="empty-state">Goods receipts will appear here after stock is received.</div></td></tr>') +
      '</tbody></table></div></section>';
  }

  function billingView() {
    const data = state.billing;
    if (!data) {
      return pageHeading("COUNTER & CASH", "Billing", "Payments, refunds, receipt printing and daily cash closing.", "", "", "") +
        '<div class="table-panel"><div class="empty-state">' + (state.billingLoading ? "Loading billing records…" : "Billing records have not loaded yet.") + '</div></div>';
    }
    const openBalances = data.sales.filter(function (sale) { return sale.balanceDue > 0; }).length;
    const closing = data.closing;
    return pageHeading("COUNTER & CASH", "Billing", "Record part-payments, customer returns, print 80mm receipts and close the cash drawer.", "", "", "") +
      '<section class="stats-grid">' +
      statCard("Open customer balances", String(openBalances), "LKR", "gold", "Sales with an amount still due") +
      statCard("Cash received today", money(data.cashSummary.sales), "↗", "green", data.businessDate) +
      statCard("Cash refunds today", money(data.cashSummary.refunds), "↻", "", "Customer cash refunds") +
      statCard("Cash supplier payments", money(data.cashSummary.purchases), "↓", "blue", "Cash out of the drawer") +
      '</section>' +
      '<section class="panel cash-closing-panel"><div class="panel-heading"><div><h2>Daily cash closing</h2><p>Expected cash = opening float + POS and service cash received − cash refunds − cash supplier payments.</p></div>' +
      (closing ? '<span class="badge ' + (closing.variance === 0 ? "badge-ok" : "badge-low") + '">Closed · variance ' + money(closing.variance) + '</span>' : '<button class="button button-primary" data-action="close-cash-day">Close today</button>') +
      '</div>' + (closing ? '<div class="cash-close-summary"><span>Expected ' + money(closing.expectedCash) + '</span><span>Counted ' + money(closing.countedCash) + '</span><span>Opening float ' + money(closing.openingFloat) + '</span></div>' : '<p class="cash-close-note">Today is not closed yet. The closing is one-time per business date.</p>') + '</section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools billing-history-tools"><strong>Sales history</strong><form id="billing-search-form" class="billing-search"><label class="search-field"><span>⌕</span><input id="billing-search" name="search" type="search" maxlength="100" placeholder="Receipt ID or customer" value="' + escapeHtml(state.billingSearch) + '"></label><button class="button button-secondary" type="submit">Search</button>' +
      (state.billingSearch ? '<button class="button button-quiet" type="button" data-action="clear-billing-search">Show latest</button>' : "") +
      '</form><span class="purchase-subline">' + (state.billingSearch ? "Up to 200 matching bills" : "Latest 200 bills; search to find older ones") + '</span></div><div class="table-wrap"><table><thead><tr><th>Receipt</th><th>Date</th><th>Customer</th><th>Total</th><th>Paid</th><th>Balance due</th><th>Actions</th></tr></thead><tbody>' +
      (data.sales.length ? data.sales.map(function (sale) {
        const returnable = sale.items.some(function (item) { return item.returnableQuantity > 0; });
        return '<tr><td><strong>' + escapeHtml(sale.id) + '</strong></td><td>' + dateLabel(sale.soldAt) + '</td><td>' + escapeHtml(sale.customer) + '</td><td>' + money(sale.total) + '</td><td>' + money(sale.netPaid) + '</td><td><strong>' + money(sale.balanceDue) + '</strong></td><td><button class="row-action" data-action="print-sale-receipt" data-id="' + escapeHtml(sale.id) + '">Print</button>' +
          (sale.balanceDue > 0 ? '<button class="row-action" data-action="collect-sale-payment" data-id="' + escapeHtml(sale.id) + '">Payment</button>' : "") +
          (returnable ? '<button class="row-action" data-action="return-sale" data-id="' + escapeHtml(sale.id) + '">Return</button>' : "") + '</td></tr>';
      }).join("") : '<tr><td colspan="7"><div class="empty-state">' + (state.billingSearch ? "No sales found for that receipt ID or customer." : "Sales synced from POS will appear here.") + '</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Service invoices</strong><span class="purchase-subline">Final service bills and outstanding customer balances</span></div><div class="table-wrap"><table><thead><tr><th>Invoice / job</th><th>Date</th><th>Customer / vehicle</th><th>Total</th><th>Paid</th><th>Balance due</th><th>Actions</th></tr></thead><tbody>' +
      (data.serviceInvoices && data.serviceInvoices.length ? data.serviceInvoices.map(function (invoice) {
        return '<tr><td><strong>' + escapeHtml(invoice.id) + '</strong><small class="purchase-subline">' + escapeHtml(invoice.jobId) + '</small></td><td>' + dateLabel(invoice.issuedAt) + '</td><td>' + escapeHtml(invoice.customer) + '<small class="purchase-subline">' + escapeHtml(invoice.registration) + '</small></td><td>' + money(invoice.total) + '</td><td>' + money(invoice.paidAmount) + '</td><td><strong>' + money(invoice.balanceDue) + '</strong></td><td><button class="row-action" data-action="print-service-invoice" data-id="' + escapeHtml(invoice.id) + '">Print</button>' +
          (invoice.balanceDue > 0 ? '<button class="row-action" data-action="collect-service-payment" data-id="' + escapeHtml(invoice.id) + '">Payment</button>' : "") + '</td></tr>';
      }).join("") : '<tr><td colspan="7"><div class="empty-state">Final service bills will appear here after a job is invoiced.</div></td></tr>') +
      '</tbody></table></div></section>';
  }

  function isIdempotentMutation(path, method) {
    const pathname = new URL(path, location.origin).pathname;
    if (method === "DELETE") return /^\/api\/purchasing\/reorder-queue\/[^/]+$/.test(pathname);
    if (method !== "POST") return false;
    return /^\/api\/(?:purchase-orders(?:\/[^/]+\/(?:approve|discard-draft|receive))?|purchasing\/reorder-queue|suppliers(?:\/[^/]+\/lead-time)?|supplier-payments|supplier-returns|sales\/[^/]+\/(?:payments|returns)|cash-closes|service\/jobs\/[^/]+\/(?:parts|invoice)|service\/invoices\/[^/]+\/payments)$/.test(pathname);
  }

  async function mutationFetch(path, options) {
    const method = String(options.method || "GET").toUpperCase();
    const headers = new Headers(options.headers || {});
    let storageKey = "";
    if (isIdempotentMutation(path, method)) {
      if (!globalThis.crypto || !crypto.subtle) {
        throw new Error("Secure browser cryptography is required for payment and purchasing requests.");
      }
      const body = options.body == null ? "" : String(options.body);
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path + "\n" + body));
      const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      storageKey = "torquedesk-idempotency-" + fingerprint;
      let key = sessionStorage.getItem(storageKey);
      if (!key) {
        key = Array.from(crypto.getRandomValues(new Uint8Array(16)),
          byte => byte.toString(16).padStart(2, "0")).join("");
        sessionStorage.setItem(storageKey, key);
      }
      headers.set("Idempotency-Key", key);
    }
    const response = await fetch(path, { ...options, headers });
    if (response.ok && storageKey) sessionStorage.removeItem(storageKey);
    return response;
  }

  async function billingRequest(path, body) {
    const token = localStorage.getItem("torquedesk-token");
    const response = await mutationFetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? { "Authorization": "Bearer " + token } : {
        "Authorization": "Bearer " + token, "Content-Type": "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Billing request failed.");
    return result;
  }

  async function loadBilling(search) {
    if (location.protocol === "file:" || !state.currentUser || !["owner", "cashier"].includes(state.currentUser.role)) return;
    if (search !== undefined) state.billingSearch = search.trim();
    state.billingLoading = true;
    try {
      const query = state.billingSearch ? "?search=" + encodeURIComponent(state.billingSearch) : "";
      state.billing = await billingRequest("/api/billing" + query);
    } catch (error) {
      console.error("Could not load billing records.", error);
      showToast("Could not load billing records: " + error.message);
    } finally {
      state.billingLoading = false;
      if (state.view === "billing") render();
    }
  }

  function collectPaymentModal(sale) {
    openModal("Record customer payment", sale.id + " · remaining balance " + money(sale.balanceDue), [
      field("amount", "Payment amount (LKR)", { type: "number", min: 1, max: sale.balanceDue, step: 1 }),
      field("method", "Payment method", { options: ["Cash", "Bank transfer", "Other"] }),
      field("note", "Note", { required: false, full: true })
    ].join(""), "Save payment", async function (form) {
      await billingRequest("/api/sales/" + encodeURIComponent(sale.id) + "/payments", {
        amount: Number(form.get("amount")), method: form.get("method"), note: form.get("note").trim()
      });
      await loadBilling();
      showToast("Customer payment recorded.");
    });
  }

  function collectServiceInvoicePaymentModal(invoice, draft) {
    draft = draft || {};
    openModal("Record service payment", invoice.id + " · remaining balance " + money(invoice.balanceDue), [
      field("amount", "Payment amount (LKR)", { type: "number", min: 1, max: invoice.balanceDue, step: 1, value: draft.amount || "" }),
      field("method", "Payment method", { options: ["Cash", "Bank transfer", "Other"], value: draft.method || "Cash" }),
      serviceCashConfirmationField(),
      field("note", "Note", { required: false, full: true, value: draft.note || "" })
    ].join(""), "Save payment", async function (form) {
      const amount = Number(form.get("amount"));
      const method = form.get("method");
      const note = String(form.get("note") || "").trim();
      if (method === "Cash" && form.get("cashReceived") !== "on") {
        showToast("Confirm that the cash was received before saving this payment.");
        return false;
      }
      const savePayment = async function () {
        await billingRequest("/api/service/invoices/" + encodeURIComponent(invoice.id) + "/payments", {
          amount, method, note
        });
        await loadBilling();
        showToast("Service payment recorded.");
      };
      const savedValues = { amount, method, note };
      if (method === "Bank transfer") {
        showServiceBankTransferDetails(amount, savePayment, function () {
          collectServiceInvoicePaymentModal(invoice, savedValues);
        });
        return false;
      }
      await savePayment();
    }, { closeOnBackdrop: false });
    const form = document.getElementById("modal-form");
    updateServiceCashConfirmation(form);
    form.addEventListener("input", function () { updateServiceCashConfirmation(form); });
    form.addEventListener("change", function () { updateServiceCashConfirmation(form); });
  }

  function returnSaleModal(sale) {
    const items = sale.items.filter(function (item) { return item.returnableQuantity > 0; });
    const lines = items.map(function (item) {
      return '<div class="purchase-line"><label class="purchase-item-label">' + escapeHtml(item.productName) + ' · sold ' + item.quantity + ', returnable ' + item.returnableQuantity + '</label>' +
        '<input type="hidden" name="productId" value="' + escapeHtml(item.productId) + '">' +
        '<input type="number" name="quantity" min="1" max="' + item.returnableQuantity + '" step="1" placeholder="Qty" aria-label="Return quantity for ' + escapeHtml(item.productName) + '"></div>';
    }).join("");
    openModal("Return sale items", sale.id + " · total " + money(sale.total) + ". If goods are not resellable, leave restock unchecked.", [
      field("reason", "Return reason", { full: true }),
      field("method", "Refund method", { options: ["Cash", "Bank transfer", "Other"] }),
      '<div class="form-field"><label class="checkbox-field"><input type="checkbox" name="restock" checked> Restock resellable goods</label></div>',
      '<div class="form-field full"><label>Returned quantities · leave blank for items not returned</label>' + lines + '</div>'
    ].join(""), "Save return", async function (form) {
      const productIds = form.getAll("productId");
      const quantities = form.getAll("quantity");
      const returnItems = productIds.map(function (productId, index) {
        return { productId: productId, quantity: Number(quantities[index]) };
      }).filter(function (item) { return Number.isInteger(item.quantity) && item.quantity > 0; });
      if (!returnItems.length) {
        showToast("Enter a quantity for at least one returned item.");
        return false;
      }
      const result = await billingRequest("/api/sales/" + encodeURIComponent(sale.id) + "/returns", {
        reason: form.get("reason").trim(), method: form.get("method"),
        restock: form.get("restock") === "on", items: returnItems
      });
      await loadBilling();
      showToast("Return saved. Refund: " + money(result.refundAmount) + ".");
    });
  }

  function closeCashModal() {
    const data = state.billing;
    openModal("Close cash drawer", "Business date " + data.businessDate + ". Expected balance is calculated on the server.", [
      field("openingFloat", "Opening float (LKR)", { type: "number", min: 0, step: 1, value: 0 }),
      field("countedCash", "Counted cash (LKR)", { type: "number", min: 0, step: 1, value: 0 }),
      field("note", "Closing note", { required: false, textarea: true, full: true })
    ].join(""), "Close day", async function (form) {
      const result = await billingRequest("/api/cash-closes", {
        businessDate: data.businessDate,
        openingFloat: Number(form.get("openingFloat")),
        countedCash: Number(form.get("countedCash")),
        note: form.get("note").trim()
      });
      await loadBilling();
      showToast("Cash closed. Variance: " + money(result.variance) + ".");
    });
  }

  function openPrintWindow(title, paper, features) {
    const nativeBridge = window.TorqueDeskAndroid;
    if (nativeBridge && typeof nativeBridge.printHtml === "function") {
      let documentHtml = "";
      return {
        opener: null,
        document: {
          write: function (html) { documentHtml = html; },
          close: function () {
            try {
              nativeBridge.printHtml(title, documentHtml, paper);
            } catch (error) {
              console.error("Android print dialog could not be opened.", error);
              showToast("Could not open the Android print dialog: " + error.message);
            }
          }
        },
        focus: function () {},
        print: function () {}
      };
    }
    return window.open("", "_blank", features);
  }

  function saveFileFromBlob(blob, filename) {
    const nativeBridge = window.TorqueDeskAndroid;
    if (nativeBridge && typeof nativeBridge.saveBase64File === "function") {
      const reader = new FileReader();
      reader.addEventListener("error", function () {
        showToast("Could not prepare the file for saving.");
      });
      reader.addEventListener("load", function () {
        const dataUrl = String(reader.result || "");
        const separator = dataUrl.indexOf(",");
        if (separator < 0) {
          showToast("Could not prepare the file for saving.");
          return;
        }
        try {
          nativeBridge.saveBase64File(filename, blob.type.split(";")[0] || "application/octet-stream", dataUrl.slice(separator + 1));
        } catch (error) {
          console.error("Android file save dialog could not be opened.", error);
          showToast("Could not open the Android save dialog: " + error.message);
        }
      });
      reader.readAsDataURL(blob);
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.click();
    setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
  }

  function printSaleReceipt(sale) {
    const receiptWindow = openPrintWindow(sale.id, "receipt", "width=420,height=700");
    if (!receiptWindow) {
      showToast("Allow pop-ups to print receipts.");
      return;
    }
    receiptWindow.opener = null;
    const rows = sale.items.map(function (item) {
      const lineTotal = Number.isSafeInteger(item.lineTotal) ? item.lineTotal : item.quantity * item.unitPrice;
      return '<tr><td>' + escapeHtml(item.productName) + '<br>' + item.quantity + ' × ' + money(item.unitPrice) +
        (item.taxPercent ? ' · ' + item.taxPercent + '% tax' : "") + '</td><td>' + money(lineTotal) + '</td></tr>';
    }).join("");
    const taxRows = sale.taxMode && sale.taxMode !== "disabled"
      ? '<tr><td>Subtotal before tax</td><td>' + money(sale.subtotal) + '</td></tr><tr><td>Tax</td><td>' + money(sale.taxTotal) + (sale.taxMode === "inclusive" ? " included" : "") + '</td></tr>'
      : "";
    receiptWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(sale.id) + '</title><style>@page{size:80mm auto;margin:3mm}body{width:74mm;margin:0 auto;color:#111;font:12px Arial,sans-serif}h1,p{text-align:center;margin:5px 0}h1{font-size:16px}hr{border:0;border-top:1px dashed #555;margin:8px 0}table{width:100%;border-collapse:collapse}td{padding:4px 0;vertical-align:top}td:last-child{text-align:right;white-space:nowrap}.total{font-weight:bold;font-size:14px}@media print{body{width:74mm}}</style></head><body><h1>Sales receipt</h1><p>TorqueDesk</p><hr><p>' + escapeHtml(sale.id) + '<br>' + escapeHtml(new Date(sale.soldAt).toLocaleString()) + '<br>' + escapeHtml(sale.customer) + '</p><hr><table>' + rows + '</table><hr><table>' + taxRows + '<tr class="total"><td>Total</td><td>' + money(sale.total) + '</td></tr><tr><td>Paid</td><td>' + money(sale.netPaid) + '</td></tr><tr class="total"><td>Balance due</td><td>' + money(sale.balanceDue) + '</td></tr></table><hr><p>Thank you</p></body></html>');
    receiptWindow.document.close();
    setTimeout(function () { receiptWindow.focus(); receiptWindow.print(); }, 250);
  }

  function printServiceInvoice(invoice) {
    const receiptWindow = openPrintWindow(invoice.id, "receipt", "width=420,height=700");
    if (!receiptWindow) {
      showToast("Allow pop-ups to print service receipts.");
      return;
    }
    receiptWindow.opener = null;
    const rows = invoice.items.map(function (item) {
      return '<tr><td>' + escapeHtml(item.description) + '<br>' + item.quantity + ' × ' + money(item.unitPrice) +
        (item.taxPercent ? ' · ' + item.taxPercent + '% tax' : "") +
        '</td><td>' + money(Number.isSafeInteger(item.lineTotal) ? item.lineTotal : item.quantity * item.unitPrice) + '</td></tr>';
    }).join("");
    const taxRows = invoice.taxMode && invoice.taxMode !== "disabled"
      ? '<tr><td>Subtotal before tax</td><td>' + money(invoice.subtotal) + '</td></tr><tr><td>Tax</td><td>' + money(invoice.taxTotal) + (invoice.taxMode === "inclusive" ? " included" : "") + '</td></tr>'
      : "";
    receiptWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(invoice.id) + '</title><style>@page{size:80mm auto;margin:3mm}body{width:74mm;margin:0 auto;color:#111;font:12px Arial,sans-serif}h1,p{text-align:center;margin:5px 0}h1{font-size:16px}hr{border:0;border-top:1px dashed #555;margin:8px 0}table{width:100%;border-collapse:collapse}td{padding:4px 0;vertical-align:top}td:last-child{text-align:right;white-space:nowrap}.total{font-weight:bold;font-size:14px}@media print{body{width:74mm}}</style></head><body><h1>Service receipt</h1><p>TorqueDesk</p><hr><p>' + escapeHtml(invoice.id) + '<br>Job ' + escapeHtml(invoice.jobId) + '<br>' + escapeHtml(new Date(invoice.issuedAt).toLocaleString()) + '<br>' + escapeHtml(invoice.customer) + '<br>' + escapeHtml(invoice.registration) + '</p><hr><table>' + rows + '</table><hr><table>' + taxRows + '<tr><td>Total</td><td>' + money(invoice.total) + '</td></tr><tr><td>Paid</td><td>' + money(invoice.paidAmount) + '</td></tr><tr class="total"><td>Balance due</td><td>' + money(invoice.balanceDue) + '</td></tr></table><hr><p>Thank you</p></body></html>');
    receiptWindow.document.close();
    setTimeout(function () { receiptWindow.focus(); receiptWindow.print(); }, 250);
  }

  function printServiceJobCard(job) {
    const printWindow = openPrintWindow("Job card " + job.id, "receipt", "width=420,height=700");
    if (!printWindow) {
      showToast("Allow pop-ups to print the customer job card.");
      return;
    }
    printWindow.opener = null;
    const estimateRows = (job.estimateItems || []).map(function (item) {
      return "<tr><td>" + escapeHtml(item.name) + " × " + Number(item.quantity) +
        "</td><td>" + money(Number(item.quantity) * Number(item.unitPrice)) + "</td></tr>";
    }).join("");
    const createdAt = new Date(job.createdAt);
    const dueAt = new Date(job.dueAt);
    const createdText = Number.isNaN(createdAt.getTime()) ? "Not recorded" : createdAt.toLocaleString("en-LK");
    const dueText = Number.isNaN(dueAt.getTime()) ? "To be confirmed" : dueAt.toLocaleDateString("en-LK");
    const estimateText = Number(job.estimate) > 0 ? money(job.estimate) : "To be confirmed";
    printWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Job card ' +
      escapeHtml(job.id) + '</title><style>@page{size:80mm auto;margin:3mm}*{box-sizing:border-box}body{width:74mm;margin:0 auto;color:#111;font:12px Arial,sans-serif}h1,p{text-align:center;margin:5px 0}h1{font-size:16px}.job-id{margin:10px 0;padding:9px 4px;border:1px solid #333;text-align:center}.job-id span{display:block;font-size:10px}.job-id strong{display:block;margin-top:3px;font-size:19px;overflow-wrap:anywhere}hr{border:0;border-top:1px dashed #555;margin:8px 0}.details{width:100%;border-collapse:collapse}.details td{padding:3px 0;vertical-align:top}.details td:first-child{width:34%;color:#555}.details td:last-child{font-weight:bold;overflow-wrap:anywhere}.items{width:100%;margin-top:7px;border-collapse:collapse}.items td{padding:4px 0;vertical-align:top}.items td:last-child{text-align:right;white-space:nowrap}.total{font-size:14px;font-weight:bold}.muted{font-size:10px;color:#555;line-height:1.4}footer{margin-top:8px;text-align:center;font-size:10px;line-height:1.4}@media print{body{width:74mm}}</style></head><body><h1>Customer job card</h1><p>Sachintha Motors</p><div class="job-id"><span>YOUR JOB NUMBER</span><strong>' +
      escapeHtml(job.id) + '</strong></div><p class="muted">Keep this number to check your service status.</p><hr><table class="details"><tr><td>Customer</td><td>' +
      escapeHtml(job.customer) + '</td></tr><tr><td>Phone</td><td>' + escapeHtml(job.phone) +
      '</td></tr><tr><td>Vehicle</td><td>' + escapeHtml(job.vehicle) + '</td></tr><tr><td>Registration</td><td>' +
      escapeHtml(job.registration) + '</td></tr><tr><td>Odometer</td><td>' +
      Number(job.odometerKm || 0).toLocaleString("en-LK") + ' km</td></tr><tr><td>Received</td><td>' +
      escapeHtml(createdText) + '</td></tr><tr><td>Expected date</td><td>' + escapeHtml(dueText) +
      '</td></tr><tr><td>Status</td><td>' + escapeHtml(job.status) + '</td></tr><tr><td>Estimate</td><td>' +
      escapeHtml(estimateText) + '</td></tr></table><hr><strong>Requested work</strong><p>' +
      escapeHtml(job.concern || "To be confirmed") + '</p>' +
      (estimateRows ? '<table class="items">' + estimateRows + '</table>' : "") +
      '<hr><footer>Thank you for choosing Sachintha Motors.<br>Keep this slip for your records.</footer></body></html>');
    printWindow.document.close();
    setTimeout(function () { printWindow.focus(); printWindow.print(); }, 250);
  }

  function printPurchaseOrder(order) {
    const supplier = state.purchasing && state.purchasing.suppliers.find(function (item) {
      return item.id === order.supplierId;
    });
    if (!supplier) {
      showToast("Supplier details for this purchase order could not be found.");
      return;
    }
    const printWindow = openPrintWindow("Purchase order " + order.id, "a4", "");
    if (!printWindow) {
      showToast("Allow pop-ups to print or save this purchase order as PDF.");
      return;
    }
    printWindow.opener = null;
    const rows = order.items.map(function (item, index) {
      return '<tr><td>' + (index + 1) + '</td><td>' + escapeHtml(item.sku) + '</td><td>' + escapeHtml(item.productName) +
        '</td><td class="number">' + item.quantity + '</td><td class="number">' + money(item.unitCost) +
        '</td><td class="number">' + money(item.quantity * item.unitCost) + '</td></tr>';
    }).join("");
    const expectedDate = order.expectedAt ? new Date(order.expectedAt).toLocaleDateString("en-LK") : "Not specified";
    const notes = order.notes ? '<div class="notes"><strong>Notes</strong><br>' + escapeHtml(order.notes) + '</div>' : "";
    printWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Purchase order ' +
      escapeHtml(order.id) + '</title><style>@page{size:A4;margin:16mm}*{box-sizing:border-box}body{margin:0;color:#242832;font:12px Arial,sans-serif}header{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #333;padding-bottom:14px}h1{margin:0;font-size:24px}h2{margin:0 0 7px;font-size:13px}.muted{color:#626875;font-size:10px;line-height:1.55}.order-id{text-align:right;font-size:11px;line-height:1.6}.details{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin:22px 0}.details p{margin:3px 0}.notes{margin:14px 0;padding:10px;border:1px solid #ddd;white-space:pre-wrap}.notes:empty{display:none}table{width:100%;border-collapse:collapse;font-size:10px}th,td{padding:9px 7px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}th{background:#f1f2f4;font-size:9px;text-transform:uppercase}.number{text-align:right;white-space:nowrap}.total{display:flex;justify-content:flex-end;gap:30px;margin:16px 7px;font-size:15px;font-weight:bold}.foot{margin-top:42px;padding-top:12px;border-top:1px solid #bbb;color:#626875;font-size:9px}.signatures{display:grid;grid-template-columns:1fr 1fr;gap:50px;margin-top:35px}.signatures span{padding-top:7px;border-top:1px solid #777}@media print{body{print-color-adjust:exact;-webkit-print-color-adjust:exact}}</style></head><body><header><div><h1>Purchase Order</h1><div class="muted">Prepared in TorqueDesk · Supplier copy</div></div><div class="order-id"><strong>PO ' +
      escapeHtml(order.id.slice(0, 8).toUpperCase()) + '</strong><br>Order date: ' + escapeHtml(new Date(order.orderedAt).toLocaleDateString("en-LK")) +
      '<br>Expected delivery: ' + escapeHtml(expectedDate) + '<br>Status: ' + escapeHtml(order.status) +
      '</div></header><section class="details"><div><h2>Supplier</h2><p><strong>' + escapeHtml(supplier.name) +
      '</strong></p><p class="muted">' + escapeHtml(supplier.contactName || "") + '</p><p class="muted">' +
      escapeHtml(supplier.phone || "") + '</p><p class="muted">' + escapeHtml(supplier.email || "") +
      '</p><p class="muted">' + escapeHtml(supplier.address || "") + '</p></div><div><h2>Order details</h2><p class="muted">Currency: LKR</p><p class="muted">Please supply the items and quantities listed below.</p></div></section><table><thead><tr><th>#</th><th>SKU</th><th>Part description</th><th class="number">Qty</th><th class="number">Unit cost</th><th class="number">Line total</th></tr></thead><tbody>' +
      rows + '</tbody></table><div class="total"><span>Order total</span><span>' + money(order.orderedTotal) +
      '</span></div>' + notes + '<div class="signatures"><span>Supplier confirmation / date</span><span>Received by / date</span></div><footer class="foot">This purchase order is a request to supply goods; it is not an invoice or proof of payment.</footer></body></html>');
    printWindow.document.close();
    setTimeout(function () { printWindow.focus(); printWindow.print(); }, 250);
  }

  function serviceView() {
    const data = state.service;
    const importTools = state.currentUser && state.currentUser.role === "owner"
      ? '<div class="table-tools"><button class="button button-secondary" data-action="download-customer-vehicle-template">Download CSV template</button><button class="button button-primary" data-action="choose-customer-vehicle-import">Import customers &amp; vehicles</button><input id="vehicle-import-file" type="file" accept=".csv,text/csv" hidden></div>'
      : "";
    const heading = pageHeading("WORKSHOP HISTORY", "Vehicles & claims", "Search vehicle history by registration, customer or phone; manage claims, reminders and job photos.", "", "", "") + importTools;
    if (!data) {
      return heading + '<div class="table-panel"><div class="empty-state">' + (state.serviceLoading ? "Loading service records…" : "Service records have not loaded yet.") + '</div></div>';
    }
    return heading +
      '<div class="table-tools service-search"><label class="search-field"><span>⌕</span><input id="service-search" type="search" placeholder="Registration, customer or phone" value="' + escapeHtml(state.serviceSearch) + '"></label><button class="button button-secondary" data-action="search-service">Search</button><button class="button button-quiet" data-action="clear-service-search">Show all</button></div>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Vehicle record</strong></div><div class="table-wrap"><table><thead><tr><th>Registration</th><th>Customer</th><th>Phone</th><th>Vehicle</th><th>Odometer</th></tr></thead><tbody>' +
      (data.vehicles.length ? data.vehicles.map(function (vehicle) {
        return '<tr><td><strong>' + escapeHtml(vehicle.registration) + '</strong></td><td>' + escapeHtml(vehicle.customer) + '</td><td>' + escapeHtml(vehicle.phone) + '</td><td>' + escapeHtml(vehicle.vehicle) + '</td><td>' + Number(vehicle.currentMileage).toLocaleString("en-LK") + ' km</td></tr>';
      }).join("") : '<tr><td colspan="5"><div class="empty-state">' + (state.serviceSearch ? "No vehicle found for that registration." : "Vehicle records are created from service job cards.") + '</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Service history</strong><span class="purchase-subline">' + data.jobs.length + ' matching job cards</span></div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Job</th><th>Vehicle / concern</th><th>Odometer</th><th>Mechanic</th><th>Supervisor</th><th>Estimate / final bill</th><th></th></tr></thead><tbody>' +
      (data.jobs.length ? data.jobs.map(function (job) {
        return '<tr><td>' + dateLabel(job.createdAt) + '</td><td>' + escapeHtml(job.id) + '</td><td><strong>' + escapeHtml(job.vehicle) + '</strong><small class="purchase-subline">' + escapeHtml(job.concern) + '</small></td><td>' + Number(job.odometerKm || 0).toLocaleString("en-LK") + ' km</td><td>' + escapeHtml(job.mechanic) + '</td><td>' + escapeHtml(job.supervisor || "—") + '</td><td>' + money(job.invoice ? job.invoice.total : job.estimate) + (job.invoice ? '<small class="purchase-subline">Final invoice</small>' : '<small class="purchase-subline">Estimate only</small>') + '</td><td><button class="row-action" data-action="create-service-claim" data-id="' + escapeHtml(job.id) + '">Claim</button><button class="row-action" data-action="create-service-reminder" data-id="' + escapeHtml(job.id) + '">Reminder</button><button class="row-action" data-action="job-photos" data-id="' + escapeHtml(job.id) + '">Photos (' + (job.photoCount || 0) + ')</button></td></tr>';
      }).join("") : '<tr><td colspan="8"><div class="empty-state">No service visits are recorded for this vehicle.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Warranty & free-service claims</strong></div><div class="table-wrap"><table><thead><tr><th>Created</th><th>Job</th><th>Registration</th><th>Type</th><th>Reference</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>' +
      (data.claims.length ? data.claims.map(function (claim) {
        return '<tr><td>' + dateLabel(claim.createdAt) + '</td><td>' + escapeHtml(claim.jobId) + '</td><td>' + escapeHtml(claim.registration) + '</td><td>' + escapeHtml(claim.claimType) + '</td><td>' + escapeHtml(claim.claimReference || "—") + '</td><td>' + money(claim.amount) + '</td><td><span class="badge ' + (claim.status === "Approved" || claim.status === "Paid" ? "badge-ok" : claim.status === "Rejected" ? "badge-out" : "badge-pending") + '">' + escapeHtml(claim.status) + '</span></td><td><button class="row-action" data-action="update-service-claim" data-id="' + escapeHtml(claim.id) + '">Update</button></td></tr>';
      }).join("") : '<tr><td colspan="8"><div class="empty-state">Claims will be listed here.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Service reminders</strong><span class="purchase-subline">WhatsApp reminders are sent 3 days before the due date at 09:00 when customer consent is recorded.</span></div><div class="table-wrap"><table><thead><tr><th>Due</th><th>Registration</th><th>Customer</th><th>Phone</th><th>Consent</th><th>Status</th><th>WhatsApp</th><th></th></tr></thead><tbody>' +
      (data.reminders.length ? data.reminders.map(function (reminder) {
        const due = reminder.dueAt ? dateLabel(reminder.dueAt) : "Mileage " + Number(reminder.dueMileage).toLocaleString("en-LK") + " km";
        const delivery = reminder.reminderSent ? "Sent" : reminder.whatsappLastError ? "Failed" : reminder.consent && reminder.dueAt ? "Not sent" : "Not scheduled";
        const deliveryTitle = reminder.whatsappLastError ? ' title="' + escapeHtml(reminder.whatsappLastError) + '"' : "";
        return '<tr><td>' + due + '</td><td>' + escapeHtml(reminder.registration) + '</td><td>' + escapeHtml(reminder.customer) + '</td><td>' + escapeHtml(reminder.phone) + '</td><td>' + (reminder.consent ? "Yes" : "No") + '</td><td>' + escapeHtml(reminder.status) + '</td><td' + deliveryTitle + '>' + delivery + '</td><td>' + (reminder.status === "Pending" ? '<button class="row-action" data-action="complete-service-reminder" data-id="' + escapeHtml(reminder.id) + '">Mark handled</button>' : "") + '</td></tr>';
      }).join("") : '<tr><td colspan="8"><div class="empty-state">No service reminders yet.</div></td></tr>') +
      '</tbody></table></div></section>';
  }

  function reportsView() {
    const report = state.reports;
    const controls = '<div class="table-tools report-filters"><label>From <input id="report-from" type="date" value="' + escapeHtml(state.reportFrom) + '"></label><label>To <input id="report-to" type="date" value="' + escapeHtml(state.reportTo) + '"></label><button class="button button-primary" data-action="run-report">Run report</button></div>';
    const backupPanel = backupRecoveryPanel();
    if (!report) {
      return pageHeading("BUSINESS PERFORMANCE", "Reports", "Revenue, gross profit, stock movement and technician performance.", "", "", "") +
        controls + backupPanel + '<div class="table-panel"><div class="empty-state">' + (state.reportsLoading ? "Building reports…" : "Choose a date range and run a report.") + '</div></div>';
    }
    const summary = report.summary;
    return pageHeading("BUSINESS PERFORMANCE", "Reports", "Date range " + report.from + " to " + report.to + ". Service margin subtracts issued part cost but not mechanic wages.", "", "", "") +
      controls + backupPanel +
      '<section class="stats-grid">' +
      statCard("Net POS revenue", money(summary.netRevenue), "↗", "green", money(summary.customerReturns) + " customer returns") +
      statCard("POS gross profit", money(summary.grossProfit), "LKR", "blue", "Estimated from captured part costs") +
      statCard("Payments collected", money(summary.paymentsCollected), "↓", "", summary.saleCount + " sales recorded") +
      statCard("Tax collected", money(summary.taxCollected), "%", "gold", "POS and service invoices, less POS return tax") +
      statCard("Service revenue", money(summary.serviceRevenue), "⚙", "green", summary.serviceInvoiceCount + " final invoices") +
      statCard("Service parts cost", money(summary.servicePartCost), "▦", "gold", "Cost of parts issued to billed jobs") +
      statCard("Service margin", money(summary.serviceGrossProfit), "LKR", "blue", "Before mechanic wages and overhead") +
      statCard("Service payments", money(summary.servicePaymentsCollected), "↓", "", "Collected in selected period") +
      '</section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Revenue and cost summary</strong></div><div class="table-wrap"><table><tbody>' +
      '<tr><td>Gross POS sales (including tax)</td><td>' + money(summary.grossSales) + '</td></tr><tr><td>Customer returns (including tax)</td><td>− ' + money(summary.customerReturns) + '</td></tr><tr><td>Tax collected, less POS return tax</td><td>' + money(summary.taxCollected) + '</td></tr><tr><td>Net POS revenue (excluding tax)</td><td>' + money(summary.netRevenue) + '</td></tr><tr><td>POS cost of goods sold (estimated)</td><td>− ' + money(summary.costOfGoodsSold) + '</td></tr><tr><td><strong>POS gross profit (estimated)</strong></td><td><strong>' + money(summary.grossProfit) + '</strong></td></tr><tr><td>Final service invoices (excluding tax)</td><td>' + money(summary.serviceRevenue) + '</td></tr><tr><td>Service parts cost</td><td>− ' + money(summary.servicePartCost) + '</td></tr><tr><td><strong>Service margin before mechanic wages</strong></td><td><strong>' + money(summary.serviceGrossProfit) + '</strong></td></tr><tr><td><strong>Combined gross profit before mechanic wages</strong></td><td><strong>' + money(summary.combinedGrossProfitBeforeLabourCost) + '</strong></td></tr></tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Technician performance</strong><span class="purchase-subline">Completed job cards and final invoices in selected range</span></div><div class="table-wrap"><table><thead><tr><th>Technician</th><th>Completed jobs</th><th>Job estimate total</th><th>Final service invoices</th></tr></thead><tbody>' +
      (report.technicians.length ? report.technicians.map(function (technician) {
        return '<tr><td>' + escapeHtml(technician.mechanic) + '</td><td>' + technician.completedJobs + '</td><td>' + money(technician.estimateTotal) + '</td><td>' + money(technician.invoicedTotal) + '</td></tr>';
      }).join("") : '<tr><td colspan="4"><div class="empty-state">No completed jobs in this date range.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Fast-moving parts</strong><span class="purchase-subline">Units sold during selected range</span></div><div class="table-wrap"><table><thead><tr><th>Part</th><th>SKU</th><th>Sold</th><th>Current stock</th></tr></thead><tbody>' +
      (report.fastMoving.length ? report.fastMoving.map(function (item) {
        return '<tr><td>' + escapeHtml(item.name) + '</td><td>' + escapeHtml(item.sku) + '</td><td>' + item.quantitySold + '</td><td>' + item.currentStock + '</td></tr>';
      }).join("") : '<tr><td colspan="4"><div class="empty-state">No POS sales in this date range.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Dead stock</strong><span class="purchase-subline">In-stock parts with no sale in the 90 days before report end date</span></div><div class="table-wrap"><table><thead><tr><th>Part</th><th>SKU</th><th>Stock</th><th>Rack</th></tr></thead><tbody>' +
      (report.deadStock.length ? report.deadStock.slice(0, 30).map(function (item) {
        return '<tr><td>' + escapeHtml(item.name) + '</td><td>' + escapeHtml(item.sku) + '</td><td>' + item.stock + '</td><td>' + escapeHtml(item.rack) + '</td></tr>';
      }).join("") : '<tr><td colspan="4"><div class="empty-state">No dead stock found.</div></td></tr>') +
      '</tbody></table></div></section>' +
      '<section class="table-panel purchasing-panel"><div class="table-tools"><strong>Stock movement</strong><span class="purchase-subline">Showing up to 200 transactions</span></div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Part</th><th>Movement</th><th>Quantity</th><th>Cost value</th><th>Reference</th></tr></thead><tbody>' +
      (report.stockMovements.length ? report.stockMovements.map(function (movement) {
        return '<tr><td>' + dateLabel(movement.createdAt) + '</td><td>' + escapeHtml(movement.productName) + '</td><td>' + escapeHtml(movement.movementType) + '</td><td>' + (movement.quantity > 0 ? "+" : "") + movement.quantity + '</td><td>' + money(movement.value) + '</td><td>' + escapeHtml(movement.referenceId) + '</td></tr>';
      }).join("") : '<tr><td colspan="6"><div class="empty-state">No stock movements in this date range.</div></td></tr>') +
      '</tbody></table></div></section>';
  }

  function backupRecoveryPanel() {
    if (!state.currentUser || state.currentUser.role !== "owner") return "";
    const latest = state.backupRuns && state.backupRuns[0];
    const status = state.backupLoading ? "Loading backup history…" : latest
      ? latest.status + " · " + dateLabel(latest.createdAt)
      : "No backup recovery test has completed yet.";
    const history = state.backupRuns && state.backupRuns.length
      ? '<div class="table-wrap"><table><thead><tr><th>Run</th><th>Result</th><th>Backup file</th><th>Restore check</th></tr></thead><tbody>' +
        state.backupRuns.map(function (run) {
          const rowCounts = run.rowCounts || {};
          const detail = run.status === "Verified"
            ? run.integrityResult + " · " + (rowCounts.products || 0) + " products, " + (rowCounts.sales || 0) + " sales"
            : run.error;
          return '<tr><td>' + dateLabel(run.createdAt) + '</td><td><span class="badge ' + (run.status === "Verified" ? "badge-ok" : "badge-out") + '">' + escapeHtml(run.status) + '</span></td><td>' + escapeHtml(run.fileName || "—") + (run.sizeBytes ? '<small class="purchase-subline">' + (run.sizeBytes / 1048576).toFixed(2) + ' MB</small>' : "") + '</td><td>' + escapeHtml(detail || "—") + '</td></tr>';
        }).join("") + '</tbody></table></div>'
      : '<div class="empty-state">' + (state.backupLoading ? "Loading saved results…" : "No backup results yet. The server runs a daily check automatically.") + '</div>';
    return '<section class="table-panel purchasing-panel"><div class="table-tools"><div><strong>Backup &amp; recovery checks</strong><p class="purchase-subline">A daily SQLite backup is copied to a temporary restore location and checked without replacing the live database. Fourteen recent backups are retained.</p></div><button class="button button-secondary" data-action="run-backup-recovery-test"' + (state.backupRunning ? " disabled" : "") + '>' + (state.backupRunning ? "Testing backup…" : "Run backup &amp; restore test") + '</button></div><p class="backup-status-line">Latest result: ' + escapeHtml(status) + '</p>' + history + '<p class="form-help">By default, backups are stored beside the database on the same disk or Railway Volume. This does not protect against loss of that volume; configure separate off-site storage for disaster recovery.</p></section>';
  }

  async function loadReports(from, to) {
    if (location.protocol === "file:" || !state.currentUser || state.currentUser.role !== "owner") return;
    if (from != null) state.reportFrom = from;
    if (to != null) state.reportTo = to;
    state.reportsLoading = true;
    try {
      const query = "?from=" + encodeURIComponent(state.reportFrom) + "&to=" + encodeURIComponent(state.reportTo);
      state.reports = await billingRequest("/api/reports" + query);
    } catch (error) {
      console.error("Could not load business reports.", error);
      showToast("Could not load reports: " + error.message);
    } finally {
      state.reportsLoading = false;
      if (state.view === "reports") render();
    }
  }

  async function backupRequest(body) {
    const token = localStorage.getItem("torquedesk-token");
    const options = {
      method: body === undefined ? "GET" : "POST",
      headers: { "Authorization": "Bearer " + token }
    };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await fetch("/api/admin/backup-check", options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Backup recovery request failed.");
    return result;
  }

  async function loadBackupRuns() {
    if (!state.currentUser || state.currentUser.role !== "owner" || location.protocol === "file:") return;
    state.backupLoading = true;
    try {
      const result = await backupRequest();
      state.backupRuns = result.runs;
    } catch (error) {
      console.error("Could not load backup recovery history.", error);
      showToast("Could not load backup history: " + error.message);
    } finally {
      state.backupLoading = false;
      if (state.view === "reports") render();
    }
  }

  async function runBackupRecoveryTest() {
    if (state.backupRunning) return;
    state.backupRunning = true;
    render();
    try {
      const result = await backupRequest({});
      state.backupRuns = [result].concat((state.backupRuns || []).filter(function (run) {
        return run.id !== result.id;
      })).slice(0, 10);
      showToast("Backup created and restore test passed (" + result.integrityResult + ").");
    } catch (error) {
      console.error("Backup recovery test failed.", error);
      showToast("Backup recovery test failed: " + error.message);
    } finally {
      state.backupRunning = false;
      if (state.view === "reports") render();
    }
  }

  async function serviceRequest(path, body, method) {
    const token = localStorage.getItem("torquedesk-token");
    const response = await mutationFetch(path, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: body === undefined ? { "Authorization": "Bearer " + token } : {
        "Authorization": "Bearer " + token, "Content-Type": "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error([result.error || "Service request failed."]
      .concat(Array.isArray(result.errors) ? result.errors : []).join(" "));
    return result;
  }

  async function loadService(registration) {
    if (location.protocol === "file:" || !state.currentUser || !["owner", "supervisor"].includes(state.currentUser.role)) return;
    state.serviceLoading = true;
    if (registration != null) state.serviceSearch = registration.trim().toUpperCase();
    try {
      const query = state.serviceSearch ? "?search=" + encodeURIComponent(state.serviceSearch) : "";
      state.service = await serviceRequest("/api/service" + query);
    } catch (error) {
      console.error("Could not load vehicle service history.", error);
      showToast("Could not load service records: " + error.message);
    } finally {
      state.serviceLoading = false;
      if (state.view === "service") render();
    }
  }

    function parseCsvRecords(text) {
      const source = String(text || "").replace(/^\uFEFF/, "");
      const rows = [];
      let row = [];
      let value = "";
      let quoted = false;
      for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (quoted) {
          if (character === '"' && source[index + 1] === '"') {
            value += '"';
            index += 1;
          } else if (character === '"') {
            quoted = false;
          } else {
            value += character;
          }
        } else if (character === '"' && value.length === 0) {
          quoted = true;
        } else if (character === ",") {
          row.push(value);
          value = "";
        } else if (character === "\r" || character === "\n") {
          if (character === "\r" && source[index + 1] === "\n") index += 1;
          row.push(value);
          if (row.some(function (cell) { return cell.trim() !== ""; })) rows.push(row);
          row = [];
          value = "";
        } else {
          value += character;
        }
      }
      if (quoted) throw new Error("CSV has an unclosed quoted field.");
      row.push(value);
      if (row.some(function (cell) { return cell.trim() !== ""; })) rows.push(row);
      return rows;
    }

    function downloadCustomerVehicleTemplate() {
      const csv = "registration,customer_name,phone,vehicle_make_model,current_mileage\r\n";
      saveFileFromBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), "torquedesk-customer-vehicle-template.csv");
    }

    async function importCustomerVehicleCsv(input) {
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      if (file.size > 1_000_000) {
        showToast("CSV must be 1 MB or smaller.");
        return;
      }
      try {
        const records = parseCsvRecords(await file.text());
        if (records.length < 2) throw new Error("CSV needs a header row and at least one vehicle record.");
        const headerAliases = {
          registration: ["registration", "registration_number", "vehicle_registration", "reg_no", "reg_number"],
          customer: ["customer_name", "customer", "name"],
          phone: ["phone", "phone_number", "mobile", "mobile_number"],
          vehicle: ["vehicle_make_model", "vehicle_model", "make_model", "vehicle", "model"],
          currentMileage: ["current_mileage", "mileage", "odometer", "odometer_km", "current_km"]
        };
        const headerKeys = records[0].map(function (header) {
          return header.trim().toLowerCase().replace(/[\s-]+/g, "_");
        });
        const columns = {};
        Object.keys(headerAliases).forEach(function (fieldName) {
          columns[fieldName] = headerKeys.findIndex(function (header) {
            return headerAliases[fieldName].includes(header);
          });
        });
        const missing = ["registration", "customer", "vehicle"].filter(function (fieldName) {
          return columns[fieldName] < 0;
        });
        if (missing.length) {
          throw new Error("Missing required CSV columns: " + missing.join(", ") + ". Download the template for the expected format.");
        }
        const rows = records.slice(1).map(function (record) {
          function cell(fieldName) {
            const column = columns[fieldName];
            return column < 0 ? "" : String(record[column] || "").trim();
          }
          return {
            registration: cell("registration"),
            customer: cell("customer"),
            phone: cell("phone"),
            vehicle: cell("vehicle"),
            currentMileage: cell("currentMileage")
          };
        });
        const preview = await serviceRequest("/api/vehicles/import/preview", { rows: rows });
        const firstRows = preview.rows.slice(0, 10).map(function (row) {
          return "<tr><td>" + escapeHtml(row.registration) + "</td><td>" + escapeHtml(row.customer) +
            "</td><td>" + escapeHtml(row.phone) + "</td><td>" + escapeHtml(row.vehicle) + "</td><td>" +
            (row.existing ? "Update" : "New") + (row.mileagePreserved ? " · keep " + Number(row.savedMileage).toLocaleString("en-LK") + " km" : "") +
            "</td></tr>";
        }).join("");
        const summary = '<div class="form-field full"><p><strong>' + preview.rowCount + '</strong> rows · <strong>' +
          preview.newCount + '</strong> new vehicles · <strong>' + preview.updateCount + '</strong> existing vehicles to update.</p>' +
          (preview.mileagePreservedCount ? '<p class="form-help">' + preview.mileagePreservedCount + ' existing vehicle(s) have a higher mileage than the CSV; their higher saved mileage will be kept.</p>' : "") +
          '<p class="form-help">Existing vehicle contact/model details will be updated. Service jobs, invoices, claims and reminders will not be changed.</p></div>' +
          '<div class="form-field full"><details><summary>Preview first ' + Math.min(preview.rows.length, 10) + ' rows</summary><div class="table-wrap"><table><thead><tr><th>Registration</th><th>Customer</th><th>Phone</th><th>Vehicle</th><th>Action</th></tr></thead><tbody>' +
          firstRows + '</tbody></table></div></details></div>';
        openModal("Preview customer & vehicle import", escapeHtml(file.name), [summary].join(""), "Import records", async function () {
          const result = await serviceRequest("/api/vehicles/import", { rows: rows });
          await loadService("");
          showToast("Import complete: " + result.inserted + " new, " + result.updated + " updated.");
        });
      } catch (error) {
        console.error("Customer and vehicle CSV import failed.", error);
        showToast("Could not preview CSV: " + error.message);
      }
  }

  function createServiceClaimModal(job) {
    openModal("Create service claim", job.id + " · " + job.registration, [
      field("claimType", "Claim type", { options: ["Warranty", "Free service"] }),
      field("claimReference", "Claim reference", { required: false }),
      field("amount", "Claim amount (LKR)", { type: "number", min: 0, step: 1, value: 0 }),
      field("notes", "Notes", { required: false, textarea: true, full: true })
    ].join(""), "Save claim", async function (form) {
      await serviceRequest("/api/service/claims", {
        jobId: job.id, claimType: form.get("claimType"), claimReference: form.get("claimReference").trim(),
        amount: Number(form.get("amount")), notes: form.get("notes").trim()
      });
      await loadService(state.serviceSearch);
      showToast("Service claim saved as Draft.");
    });
  }

  function updateServiceClaimModal(claim) {
    openModal("Update service claim", claim.jobId + " · " + claim.claimType, [
      field("status", "Claim status", { options: [claim.status, "Draft", "Submitted", "Approved", "Rejected", "Paid"].filter(function (value, index, list) { return list.indexOf(value) === index; }) }),
      field("notes", "Notes", { required: false, textarea: true, full: true, value: claim.notes || "" })
    ].join(""), "Save status", async function (form) {
      await serviceRequest("/api/service/claims/" + encodeURIComponent(claim.id) + "/status", {
        status: form.get("status"), notes: form.get("notes").trim()
      });
      await loadService(state.serviceSearch);
      showToast("Claim status updated.");
    });
  }

  function createServiceReminderModal(job) {
    openModal("Create service reminder", job.registration + " · " + job.customer, [
      field("customer", "Customer", { value: job.customer }),
      field("phone", "Phone number", { type: "tel", value: job.phone }),
      field("dueDate", "Next service date", { type: "date", required: false }),
      field("dueMileage", "Estimated mileage (km)", { type: "number", min: 0, step: 1, required: false }),
      '<div class="form-field full"><label class="checkbox-field"><input type="checkbox" name="consent"> Customer consented to service reminders</label></div>',
      field("notes", "Notes", { required: false, textarea: true, full: true })
    ].join(""), "Save reminder", async function (form) {
      const dueDate = form.get("dueDate");
      const dueAt = dueDate ? Date.parse(dueDate + "T12:00:00") : null;
      const mileageText = form.get("dueMileage");
      const dueMileage = mileageText ? Number(mileageText) : null;
      if (dueAt == null && dueMileage == null) {
        showToast("Add a date or estimated mileage for this reminder.");
        return false;
      }
      await serviceRequest("/api/service/reminders", {
        registration: job.registration, customer: form.get("customer").trim(),
        phone: form.get("phone").trim(), dueAt: dueAt, dueMileage: dueMileage,
        consent: form.get("consent") === "on", notes: form.get("notes").trim()
      });
      await loadService(state.serviceSearch);
      showToast("Reminder saved. Sending requires a configured messaging provider.");
    });
  }

  function photoFileToDataUrl(file) {
    return new Promise(function (resolve, reject) {
      const image = new Image();
      const reader = new FileReader();
      reader.onerror = function () { reject(new Error("Could not read the selected photo.")); };
      reader.onload = function () {
        image.onerror = function () { reject(new Error("Selected photo could not be decoded.")); };
        image.onload = function () {
          const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
          let quality = 0.82;
          function encode() {
            canvas.toBlob(function (blob) {
              if (!blob) { reject(new Error("Photo compression failed.")); return; }
              if (blob.size > 700000 && quality > 0.45) {
                quality -= 0.1;
                encode();
                return;
              }
              if (blob.size > 700000) { reject(new Error("Photo is too large to upload.")); return; }
              const output = new FileReader();
              output.onerror = function () { reject(new Error("Could not prepare the compressed photo.")); };
              output.onload = function () { resolve(output.result); };
              output.readAsDataURL(blob);
            }, "image/jpeg", quality);
          }
          encode();
        };
        image.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function jobPhotosModal(job) {
    try {
      const result = await serviceRequest("/api/service/jobs/" + encodeURIComponent(job.id) + "/photos");
      const content = result.photos.length
        ? result.photos.map(function (photo) {
          const safeName = String(photo.fileName || "vehicle-photo.jpg")
            .split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120);
          const downloadName = safeName && safeName !== "." && safeName !== ".." ? safeName : "vehicle-photo.jpg";
          return '<figure class="job-photo"><img src="' + escapeHtml(photo.dataUrl) + '" alt="' + escapeHtml(photo.caption || "Vehicle photo") + '"><figcaption>' + escapeHtml(photo.caption || photo.fileName) + '</figcaption><a class="job-photo-download" href="' + escapeHtml(photo.dataUrl) + '" download="' + escapeHtml(downloadName) + '" data-action="download-job-photo">Download photo</a></figure>';
        }).join("")
        : '<div class="empty-state">No photos are attached to this job card.</div>';
      openModal("Job photos", job.id + " · " + job.registration + " · compressed JPEG up to 700 KB.", [
        '<div class="job-photo-gallery full">' + content + '</div>',
        '<div class="form-field full"><label for="job-photo-file">Add vehicle photo</label><input id="job-photo-file" name="photo" type="file" accept="image/*" capture="environment" required></div>',
        field("caption", "Caption", { required: false, full: true })
      ].join(""), "Upload photo", async function (form) {
        const file = form.get("photo");
        if (!file || !file.size) {
          showToast("Choose a vehicle photo first.");
          return false;
        }
        const dataUrl = await photoFileToDataUrl(file);
        await serviceRequest("/api/service/jobs/" + encodeURIComponent(job.id) + "/photos", {
          fileName: file.name.replace(/\.[^.]+$/, ".jpg"), dataUrl: dataUrl, caption: form.get("caption").trim()
        });
        if (state.view === "service") await loadService(state.serviceSearch);
        showToast("Vehicle photo uploaded.");
      });
    } catch (error) {
      console.error("Could not load job photos.", error);
      showToast("Could not load job photos: " + error.message);
    }
  }

  async function purchasingRequest(path, body, method) {
    const token = localStorage.getItem("torquedesk-token");
    const options = { method: method || (body === undefined ? "GET" : "POST"), headers: { "Authorization": "Bearer " + token } };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    const response = await mutationFetch(path, options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Purchasing request failed.");
    return result;
  }

  async function loadPurchasing() {
    if (location.protocol === "file:" || !state.currentUser || !["owner", "storekeeper"].includes(state.currentUser.role)) return;
    state.purchasingLoading = true;
    try {
      state.purchasing = await purchasingRequest("/api/purchasing");
    } catch (error) {
      console.error("Could not load purchasing records.", error);
      showToast("Could not load purchasing records: " + error.message);
    } finally {
      state.purchasingLoading = false;
      if (state.view === "purchasing") render();
    }
  }

  async function addLowStockToPurchasing(productId) {
    try {
      const result = await purchasingRequest("/api/purchasing/reorder-queue", { productId });
      state.view = "purchasing";
      render();
      showToast(result.added ? "Part added to the client order list." : "Part is already in the client order list.");
      await loadPurchasing();
    } catch (error) {
      console.error("Could not add low-stock part to Purchasing.", error);
      showToast("Could not add part to Purchasing: " + error.message);
    }
  }

  async function printLowStockOrderList() {
    if (!(state.purchasing && state.purchasing.grnQueue.length)) {
      showToast("Add at least one low-stock part to the client order list first.");
      return;
    }
    const printWindow = openPrintWindow("Client stock order list", "a4", "");
    if (!printWindow) {
      showToast("Allow pop-ups to print or save the client order list as a PDF.");
      return;
    }
    printWindow.opener = null;
    try {
      const data = await purchasingRequest("/api/purchasing");
      state.purchasing = data;
      const items = data.grnQueue || [];
      if (!items.length) {
        if (typeof printWindow.close === "function") printWindow.close();
        showToast("The client order list is empty. Add low-stock parts first.");
        return;
      }
      const rows = items.map(function (item) {
        return "<tr><td>" + escapeHtml(item.sku) + "</td><td>" + escapeHtml(item.name) +
          '</td><td class="number">' + Number(item.stock).toLocaleString("en-LK") + "</td></tr>";
      }).join("");
      const date = new Date().toLocaleDateString("en-LK");
      printWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Client stock order list - ' +
        escapeHtml(date) + '</title><style>@page{size:A4;margin:16mm}*{box-sizing:border-box}body{margin:0;color:#242832;font:12px Arial,sans-serif}header{border-bottom:2px solid #333;padding-bottom:14px}h1{margin:0 0 6px;font-size:24px}.muted{color:#626875;font-size:10px;line-height:1.55}.order-id{text-align:right;margin-top:8px;font-size:11px}table{width:100%;margin-top:24px;border-collapse:collapse;font-size:11px}th,td{padding:10px 8px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}th{background:#f1f2f4;font-size:9px;text-transform:uppercase}.number{text-align:right}.foot{margin-top:28px;padding-top:12px;border-top:1px solid #bbb;color:#626875;font-size:10px}@media print{body{print-color-adjust:exact;-webkit-print-color-adjust:exact}}</style></head><body><header><h1>Client stock order list</h1><div class="muted">TorqueDesk · Prepared ' +
        escapeHtml(date) + '</div><div class="order-id">Please review current stock and advise the quantities to order.</div></header><table><thead><tr><th>Part code</th><th>Part name</th><th class="number">Current stock</th></tr></thead><tbody>' +
        rows + '</tbody></table><footer class="foot">Order quantities are to be confirmed by the client.</footer></body></html>');
      printWindow.document.close();
      setTimeout(function () { printWindow.focus(); printWindow.print(); }, 250);
    } catch (error) {
      if (typeof printWindow.close === "function") printWindow.close();
      console.error("Could not prepare the client stock order list.", error);
      showToast("Could not prepare the client order list: " + error.message);
    }
  }

  function supplierSelect(name, label, selectedId) {
    const suppliers = state.purchasing ? state.purchasing.suppliers : [];
    return '<div class="form-field"><label for="field-' + name + '">' + label + '</label><select id="field-' + name + '" name="' + name + '" required><option value="">Choose supplier</option>' +
      suppliers.map(function (supplier) { return '<option value="' + escapeHtml(supplier.id) + '"' + (supplier.id === selectedId ? " selected" : "") + '>' + escapeHtml(supplier.name) + '</option>'; }).join("") +
      '</select></div>';
  }

  function purchaseOrderLineHtml() {
    const firstProduct = state.data.products[0];
    const defaultCost = firstProduct ? Number(firstProduct.cost) || Number(firstProduct.price) || 0 : 0;
    return '<div class="purchase-line"><select name="productId" required aria-label="Part">' +
      state.data.products.map(function (product) { return '<option value="' + escapeHtml(product.id) + '">' + escapeHtml(product.name + " · " + product.sku) + '</option>'; }).join("") +
      '</select><input name="quantity" type="number" min="1" step="1" value="1" required aria-label="Quantity">' +
      '<input name="unitCost" type="number" min="0" step="1" value="' + defaultCost + '" required aria-label="Unit cost in LKR">' +
      '<button class="row-action" type="button" data-action="remove-purchase-order-line" aria-label="Remove part">×</button></div>';
  }

  function receivedLineHtml(item, fieldName, maxQuantity) {
    return '<div class="purchase-line"><label class="purchase-item-label">' + escapeHtml(item.productName) + ' · ' + item.returnableQuantity + ' returnable / ' + Math.max(0, item.quantity - item.receivedQuantity) + ' outstanding</label>' +
      '<input name="' + fieldName + '" type="hidden" value="' + escapeHtml(item.id) + '">' +
      '<input name="quantity" type="number" min="1" max="' + maxQuantity + '" step="1" placeholder="Qty" aria-label="Quantity">' +
      '</div>';
  }

  function addSupplierModal() {
    openModal("Add supplier", "Save supplier details and any existing opening balance in LKR.", [
      field("name", "Supplier name", { full: true }),
      field("contactName", "Contact name", { required: false }),
      field("phone", "Phone", { required: false, type: "tel" }),
      field("email", "Email", { required: false, type: "email" }),
      field("leadTimeDays", "Typical delivery time (days)", { type: "number", min: 1, max: 365, step: 1, value: DEFAULT_SUPPLIER_LEAD_TIME_DAYS }),
      field("openingBalance", "Opening balance payable (LKR)", { type: "number", min: 0, step: 1, value: 0 }),
      field("address", "Address", { required: false, textarea: true, full: true })
    ].join(""), "Save supplier", async function (form) {
      await purchasingRequest("/api/suppliers", {
        name: form.get("name").trim(), contactName: form.get("contactName").trim(),
        phone: form.get("phone").trim(), email: form.get("email").trim(),
        address: form.get("address").trim(), leadTimeDays: Number(form.get("leadTimeDays")),
        openingBalance: Number(form.get("openingBalance"))
      });
      await loadPurchasing();
      showToast("Supplier saved.");
    });
  }

  function editSupplierLeadTimeModal(supplier) {
    openModal("Supplier lead time", "Reorder suggestions cover this many supplier-delivery days plus a 14-day safety buffer.", [
      field("leadTimeDays", "Typical delivery time (days)", {
        type: "number", min: 1, max: 365, step: 1, value: supplier.leadTimeDays
      })
    ].join(""), "Save lead time", async function (form) {
      await purchasingRequest("/api/suppliers/" + encodeURIComponent(supplier.id) + "/lead-time", {
        leadTimeDays: Number(form.get("leadTimeDays"))
      });
      await loadPurchasing();
      showToast("Supplier lead time updated.");
    });
  }

  function createReorderDraftModal(productId) {
    const suggestion = state.purchasing && state.purchasing.reorderSuggestions.items.find(function (item) {
      return item.productId === productId;
    });
    const product = state.data.products.find(function (item) { return item.id === productId; });
    if (!suggestion || !product) {
      showToast("This reorder suggestion is no longer available. Refresh purchasing and try again.");
      return;
    }
    if (!state.purchasing.suppliers.length) {
      showToast("Add a supplier before creating a reorder draft.");
      return;
    }
    let suggestedExpectedDate = new Date(Date.now() + suggestion.leadTimeDays * 86400000 -
      new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    openModal("Create reorder draft", suggestion.name + " · sold " + suggestion.soldLast90Days +
      " in " + state.purchasing.reorderSuggestions.policy.lookbackDays + " days · " +
      suggestion.stock + " in stock · " + suggestion.onOrderQuantity + " on order · " +
      suggestion.draftQuantity + " in other drafts.", [
      supplierSelect("supplierId", "Supplier", suggestion.supplierId),
      field("quantity", "Suggested order quantity", {
        type: "number", min: 1, max: 100000, step: 1, value: suggestion.suggestedQuantity
      }),
      field("unitCost", "Unit cost (LKR)", {
        type: "number", min: 0, max: 100000000, step: 1, value: product.cost
      }),
      field("expectedAt", "Expected delivery", { type: "date", required: false, value: suggestedExpectedDate })
    ].join(""), "Save draft · owner approval required", async function (form) {
      const quantity = Number(form.get("quantity"));
      const unitCost = Number(form.get("unitCost"));
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100000 ||
          !Number.isSafeInteger(unitCost) || unitCost < 0 || unitCost > 100000000) {
        showToast("Enter a valid whole-number quantity and unit cost.");
        return false;
      }
      const supplier = state.purchasing.suppliers.find(function (item) {
        return item.id === form.get("supplierId");
      });
      if (!supplier) {
        showToast("Choose an existing supplier for this reorder draft.");
        return false;
      }
      const date = form.get("expectedAt");
      await purchasingRequest("/api/purchase-orders", {
        draft: true,
        supplierId: form.get("supplierId"),
        expectedAt: date ? Date.parse(date + "T12:00:00") : null,
        notes: "Suggested from 90-day net sales; lead time " + supplier.leadTimeDays +
          " days plus " + state.purchasing.reorderSuggestions.policy.bufferDays + "-day buffer.",
        items: [{ productId: productId, quantity: quantity, unitCost: unitCost }]
      });
      await loadPurchasing();
      showToast("Reorder draft saved. An owner must approve it before it is ordered.");
    });
    const form = document.getElementById("modal-form");
    form.elements.supplierId.addEventListener("change", function () {
      const supplier = state.purchasing.suppliers.find(function (item) {
        return item.id === form.elements.supplierId.value;
      });
      if (!supplier) return;
      const targetStock = Math.max(suggestion.minStock, Math.ceil(
        suggestion.soldLast90Days / state.purchasing.reorderSuggestions.policy.lookbackDays *
        (supplier.leadTimeDays + state.purchasing.reorderSuggestions.policy.bufferDays)
      ));
      form.elements.quantity.value = String(Math.max(
        1, targetStock - suggestion.stock - suggestion.onOrderQuantity - (suggestion.draftQuantity || 0)
      ));
      const revisedExpectedDate = new Date(Date.now() + supplier.leadTimeDays * 86400000 -
        new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      if (form.elements.expectedAt.value === suggestedExpectedDate) {
        form.elements.expectedAt.value = revisedExpectedDate;
      }
      suggestedExpectedDate = revisedExpectedDate;
    });
  }

  function approveReorderPurchaseOrderModal(order) {
    const lines = order.items.map(function (item) {
      return '<div class="job-estimate-line"><span>' + escapeHtml(item.productName) + ' × ' +
        item.quantity + ' · ' + money(item.unitCost) + ' each</span><strong>' +
        money(item.quantity * item.unitCost) + '</strong></div>';
    }).join("");
    openModal("Approve reorder draft", order.supplierName + " · " + money(order.orderedTotal) +
      ". This records approval only; TorqueDesk does not send the order to the supplier.", [
      '<div class="job-estimate-lines full">' + lines + '</div>'
    ].join(""), "Approve & mark ordered", async function () {
      await purchasingRequest("/api/purchase-orders/" + encodeURIComponent(order.id) + "/approve", {});
      await loadPurchasing();
      showToast("Purchase order approved. Send it to the supplier using your normal process.");
    });
  }

  function discardReorderPurchaseOrderModal(order) {
    openModal("Discard reorder draft", order.supplierName + " · " + money(order.orderedTotal) +
      ". This removes the pending draft; no order was sent to the supplier.", "", "Discard draft", async function () {
      await purchasingRequest("/api/purchase-orders/" + encodeURIComponent(order.id) + "/discard-draft", {});
      await loadPurchasing();
      showToast("Reorder draft discarded.");
    });
  }

  function createPurchaseOrderModal() {
    if (!state.purchasing || !state.purchasing.suppliers.length || !state.data.products.length) {
      showToast("Add a supplier and inventory parts before creating a purchase order.");
      return;
    }
    openModal("New purchase order", "Add the parts and supplier costs. Receiving updates stock and sets cost and selling price to the entered unit cost.", [
      supplierSelect("supplierId", "Supplier"),
      field("expectedAt", "Expected delivery", { type: "date", required: false }),
      field("notes", "Notes", { textarea: true, required: false, full: true }),
      '<div class="form-field full"><label>Order lines · part, quantity, unit cost (LKR)</label><div id="purchase-order-lines">' + purchaseOrderLineHtml() + '</div><button class="text-link" type="button" data-action="add-purchase-order-line">＋ Add another part</button></div>'
    ].join(""), "Create order", async function (form) {
      const productIds = form.getAll("productId");
      const quantities = form.getAll("quantity");
      const unitCosts = form.getAll("unitCost");
      const items = productIds.map(function (productId, index) {
        return { productId: productId, quantity: Number(quantities[index]), unitCost: Number(unitCosts[index]) };
      });
      const expectedDate = form.get("expectedAt");
      const expectedAt = expectedDate ? Date.parse(expectedDate + "T12:00:00") : null;
      await purchasingRequest("/api/purchase-orders", {
        supplierId: form.get("supplierId"), expectedAt: expectedAt,
        notes: form.get("notes").trim(), items: items
      });
      await loadPurchasing();
      showToast("Purchase order created.");
    });
  }

  function receivePurchaseOrderModal(order) {
    const openItems = order.items.filter(function (item) { return item.quantity > item.receivedQuantity; });
    if (!openItems.length) return;
    openModal("Receive goods", "Enter quantities actually received. Stock and selling price will update after saving.", [
      field("reference", "Supplier delivery / invoice reference", { required: false, full: true }),
      field("note", "Note", { required: false, textarea: true, full: true }),
      '<div class="form-field full"><label>Received items · leave quantity blank for items not delivered</label><div id="receipt-lines">' +
        openItems.map(function (item) { return receivedLineHtml(item, "purchaseItemId", item.quantity - item.receivedQuantity); }).join("") + '</div></div>'
    ].join(""), "Receive stock", async function (form) {
      const itemIds = form.getAll("purchaseItemId");
      const quantities = form.getAll("quantity");
      const items = itemIds.map(function (purchaseItemId, index) {
        return { purchaseItemId: purchaseItemId, quantity: Number(quantities[index]) };
      }).filter(function (item) { return Number.isInteger(item.quantity) && item.quantity > 0; });
      if (!items.length) {
        showToast("Enter a quantity for at least one delivered part.");
        return false;
      }
      await purchasingRequest("/api/purchase-orders/" + encodeURIComponent(order.id) + "/receive", {
        reference: form.get("reference").trim(), note: form.get("note").trim(), items: items
      });
      await loadPurchasing();
      showToast("Goods received and stock updated.");
    });
  }

  function paySupplierModal(supplier) {
    const orders = (state.purchasing ? state.purchasing.orders : []).filter(function (order) { return order.supplierId === supplier.id; });
    const orderOptions = orders.map(function (order) {
      return '<option value="' + escapeHtml(order.id) + '">' + escapeHtml(order.id.slice(0, 8).toUpperCase() + " · " + money(order.receivedTotal)) + '</option>';
    }).join("");
    openModal("Record supplier payment", supplier.name + " · current balance " + money(supplier.balance), [
      field("amount", "Payment amount (LKR)", { type: "number", min: 1, step: 1 }),
      field("method", "Payment method", { options: ["Cash", "Bank transfer", "Cheque", "Other"] }),
      '<div class="form-field"><label>Apply to purchase order (optional)</label><select name="purchaseOrderId"><option value="">Supplier account / advance</option>' + orderOptions + '</select></div>',
      field("reference", "Reference", { required: false }),
      field("note", "Note", { required: false, textarea: true, full: true })
    ].join(""), "Save payment", async function (form) {
      await purchasingRequest("/api/supplier-payments", {
        supplierId: supplier.id, amount: Number(form.get("amount")), method: form.get("method"),
        purchaseOrderId: form.get("purchaseOrderId") || null,
        reference: form.get("reference").trim(), note: form.get("note").trim()
      });
      await loadPurchasing();
      showToast("Supplier payment recorded.");
    });
  }

  function returnPurchaseOrderModal(order) {
    const returnableItems = order.items.filter(function (item) { return item.returnableQuantity > 0; });
    if (!returnableItems.length) return;
    openModal("Return goods to supplier", "Only quantities received and still in stock can be returned. The value becomes a supplier credit.", [
      field("reason", "Return reason", { full: true }),
      field("reference", "Supplier return reference", { required: false, full: true }),
      '<div class="form-field full"><label>Return quantities · leave blank for items not returned</label><div id="return-lines">' +
        returnableItems.map(function (item) { return receivedLineHtml(item, "purchaseItemId", item.returnableQuantity); }).join("") + '</div></div>'
    ].join(""), "Record return", async function (form) {
      const itemIds = form.getAll("purchaseItemId");
      const quantities = form.getAll("quantity");
      const items = itemIds.map(function (purchaseItemId, index) {
        return { purchaseItemId: purchaseItemId, quantity: Number(quantities[index]) };
      }).filter(function (item) { return Number.isInteger(item.quantity) && item.quantity > 0; });
      if (!items.length) {
        showToast("Enter a quantity for at least one returned part.");
        return false;
      }
      await purchasingRequest("/api/supplier-returns", {
        purchaseOrderId: order.id, reason: form.get("reason").trim(),
        reference: form.get("reference").trim(), items: items
      });
      await loadPurchasing();
      showToast("Supplier return recorded and stock reduced.");
    });
  }

  async function loadUsers() {
    if (location.protocol === "file:") {
      showToast("Staff management is available when connected to the server.");
      return;
    }
    try {
      const response = await fetch("/api/users", {
        headers: { "Authorization": "Bearer " + localStorage.getItem("torquedesk-token") }
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not load staff accounts.");
      state.users = result.users;
      render();
    } catch (error) {
      console.error("Could not load staff accounts.", error);
      showToast(error.message);
    }
  }

  function addUserModal() {
    openModal("Add staff account", "Give each staff member their own sign-in and role.", [
      field("displayName", "Staff member name"),
      field("username", "Username"),
      field("role", "Role", { options: ["cashier", "storekeeper", "supervisor", "mechanic"] }),
      field("password", "Temporary password", { type: "password", minLength: 12, help: "At least 12 characters. Share it securely." })
    ].join(""), "Create account", async function (form) {
      const token = localStorage.getItem("torquedesk-token");
      try {
        const response = await fetch("/api/users", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
          body: JSON.stringify(Object.fromEntries(form.entries()))
        });
        const result = await response.json();
        if (!response.ok) {
          showToast(result.error || "Could not create staff account.");
          return false;
        }
        state.users.unshift({ ...result, active: 1 });
        render();
        showToast("Staff account created.");
      } catch (error) {
        console.error("Could not create staff account.", error);
        showToast("Could not reach the server. " + error.message);
        return false;
      }
    });
  }

  function changeOwnPasswordModal() {
    openModal("Change my password", "Use a new password of at least 12 characters. Other sessions for your account will be signed out.", [
      field("currentPassword", "Current password", { type: "password" }),
      field("newPassword", "New password", { type: "password", minLength: 12 }),
      field("confirmPassword", "Confirm new password", { type: "password", minLength: 12 })
    ].join(""), "Change password", async function (form) {
      const newPassword = form.get("newPassword");
      if (newPassword !== form.get("confirmPassword")) {
        showToast("The new password entries do not match.");
        return false;
      }
      const token = localStorage.getItem("torquedesk-token");
      const response = await fetch("/api/session/password", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
        body: JSON.stringify({ currentPassword: form.get("currentPassword"), newPassword })
      });
      const result = await response.json();
      if (!response.ok) {
        showToast(result.error || "Could not change password.");
        return false;
      }
      showToast("Password changed. Other sessions were signed out.");
    });
  }

  function cartTaxTotals() {
    const lines = state.cart.map(function (line) {
      const product = state.data.products.find(function (item) { return item.id === line.id; });
      return {
        amount: line.price * line.quantity,
        taxPercent: Number(product && product.taxPercent) || 0
      };
    });
    return calculateTaxLines(lines, state.taxSettings.mode);
  }

  function serviceTaxTotals(job, labourTotal) {
    const lines = (job.issuedParts || []).map(function (item) {
      return {
        amount: item.quantity * item.unitPrice,
        taxPercent: Number(item.taxPercent) || 0
      };
    });
    if (labourTotal > 0) {
      lines.push({ amount: labourTotal, taxPercent: Number(state.taxSettings.labourTaxPercent) || 0 });
    }
    return calculateTaxLines(lines, state.taxSettings.mode);
  }

  function cartQuantity() {
    return state.cart.reduce(function (sum, line) { return sum + line.quantity; }, 0);
  }

  function focusPosSearch() {
    const input = document.getElementById("pos-search");
    if (input && !window.matchMedia("(pointer: coarse)").matches) input.focus();
  }

  function render() {
    const root = document.getElementById("view-root");
    const views = { dashboard: dashboardView, inventory: inventoryView, pos: posView, billing: billingView, jobs: jobsView, service: serviceView, purchasing: purchasingView, reports: reportsView, users: usersView, "audit-log": auditLogView };
    const roleViews = {
      owner: ["dashboard", "inventory", "pos", "billing", "jobs", "service", "purchasing", "reports", "users", "audit-log"],
      cashier: ["dashboard", "pos", "billing"],
      storekeeper: ["dashboard", "inventory", "purchasing"],
      supervisor: ["dashboard", "jobs", "service"],
      mechanic: ["dashboard", "jobs"]
    };
    const localDemo = location.protocol === "file:";
    const allowedViews = localDemo ? roleViews.owner : state.currentUser ? roleViews[state.currentUser.role] || ["dashboard"] : ["dashboard"];
    if (allowedViews.indexOf(state.view) < 0) state.view = allowedViews[0];
    root.innerHTML = views[state.view]();
    document.getElementById("breadcrumb-current").textContent = { dashboard: "Overview", inventory: "Inventory", pos: "Point of sale", billing: "Billing & cash", jobs: "Service jobs", service: "Vehicles & claims", purchasing: "Purchasing", reports: "Reports", users: "Staff & access", "audit-log": "Audit log" }[state.view];
    document.querySelectorAll(".nav-item").forEach(function (item) {
      item.classList.toggle("active", item.dataset.view === state.view);
      item.classList.toggle("is-hidden", allowedViews.indexOf(item.dataset.view) < 0);
    });
    document.getElementById("nav-stock-count").textContent = state.data.products.length;
    document.getElementById("nav-job-count").textContent = state.data.jobs.filter(function (job) { return job.status !== "Completed"; }).length;
    document.getElementById("today-label").textContent = new Date().toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    updateSyncStatus();
    const userLabel = document.getElementById("signed-in-user");
    if (userLabel && state.currentUser) {
      userLabel.textContent = state.currentUser.displayName;
      document.getElementById("signed-in-role").textContent = state.currentUser.role;
    }
    document.getElementById("sign-out").classList.toggle("is-hidden", !state.currentUser);
  }

  function updateSyncStatus(error) {
    const button = document.getElementById("sync-control");
    if (!button) return;
    if (error) state.syncError = error;
    button.classList.remove("sync-good", "sync-waiting", "sync-error");
    const pendingCount = state.data.outbox.length;
    const hasSession = Boolean(localStorage.getItem("torquedesk-token"));
    button.disabled = state.syncInProgress;
    button.setAttribute("aria-busy", String(state.syncInProgress));
    if (location.protocol === "file:") {
      button.textContent = "Device only";
      button.classList.add("sync-waiting");
      button.title = "Local demo mode; no server is connected.";
    } else if (!navigator.onLine) {
      button.textContent = pendingCount ? "Offline · " + pendingCount + " saved" : "Offline";
      button.classList.add("sync-waiting");
      button.title = pendingCount
        ? "These changes are saved on this device and will sync when the connection returns."
        : "The app is offline. Changes will stay on this device until it reconnects.";
    } else if (state.syncInProgress) {
      button.textContent = "Syncing · " + pendingCount + " pending";
      button.classList.add("sync-waiting");
      button.title = "Sending saved changes to the dealership server.";
    } else if (!hasSession) {
      button.textContent = pendingCount ? pendingCount + " saved · Sign in to sync" : "Sign in to sync";
      button.classList.add("sync-waiting");
      button.title = state.syncError || "Sign in to synchronize saved changes with the dealership server.";
    } else if (pendingCount) {
      button.textContent = (state.syncError ? "Retry sync · " : "Sync now · ") + pendingCount + " pending";
      button.classList.add(state.syncError ? "sync-error" : "sync-waiting");
      button.title = state.syncError || "Tap to sync changes saved on this device.";
    } else {
      button.textContent = "All synced";
      button.classList.add("sync-good");
      button.title = "No changes are waiting to sync.";
    }
  }

  async function syncOutbox() {
    if (state.syncInProgress) return;
    if (!navigator.onLine || !state.data.outbox.length) {
      updateSyncStatus();
      return;
    }
    const token = localStorage.getItem("torquedesk-token");
    if (!token || location.protocol === "file:") {
      updateSyncStatus();
      return;
    }
    state.syncInProgress = true;
    updateSyncStatus();
    try {
      const batch = state.data.outbox.slice(0, 100);
      const response = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
        body: JSON.stringify({ events: batch })
      });
      const result = await response.json();
      if (response.status === 401) {
        localStorage.removeItem("torquedesk-token");
        state.currentUser = null;
        bankTransferDetails = Object.assign({}, defaultBankTransferDetails);
        updateSyncStatus("Session expired. Sign in again to sync.");
        return;
      }
      if (!response.ok) throw new Error(result.error || "Server rejected the sync request.");
      const synced = new Set(result.synced || []);
      const acceptedEvents = state.data.outbox.filter(function (event) { return synced.has(event.eventId); });
      state.data.outbox = state.data.outbox.filter(function (event) { return !synced.has(event.eventId); });
      if (synced.size && result.rejected && result.rejected.length) {
        const rejectedIds = new Set(result.rejected.map(function (item) { return item.eventId; }));
        const deferred = state.data.outbox.filter(function (event) { return rejectedIds.has(event.eventId); });
        state.data.outbox = state.data.outbox.filter(function (event) { return !rejectedIds.has(event.eventId); }).concat(deferred);
      }
      const resolvedConflictIds = new Set(acceptedEvents.filter(function (event) {
        return event.type === "stock.conflict.resolve";
      }).map(function (event) { return Number(event.payload.conflictId); }));
      state.data.conflicts = state.data.conflicts.filter(function (conflict) {
        return !resolvedConflictIds.has(Number(conflict.id));
      });
      if (state.data.outbox.length === 0 && result.stocks) {
        state.data.products.forEach(function (product) {
          if (Object.prototype.hasOwnProperty.call(result.stocks, product.id)) product.stock = result.stocks[product.id];
        });
      }
      if (Array.isArray(result.conflicts)) state.data.conflicts = (state.data.conflicts || []).concat(result.conflicts);
      saveData();
      render();
      if (result.rejected && result.rejected.length) {
        const first = result.rejected[0];
        updateSyncStatus(first.error);
        showToast("A saved change needs attention: " + first.error);
      } else if (synced.size) {
        state.syncError = "";
        showToast(synced.size + " change" + (synced.size === 1 ? "" : "s") + " synced.");
      }
      if (synced.size && state.data.outbox.length) {
        state.syncInProgress = false;
        await syncOutbox();
      }
    } catch (error) {
      console.error("Could not sync queued sales.", error);
      updateSyncStatus(error.message);
      showToast("Sync failed. Your changes remain saved; retry when online.");
    } finally {
      state.syncInProgress = false;
      updateSyncStatus();
    }
  }

  async function signIn(form) {
    try {
      const response = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: form.get("username"), password: form.get("password") })
      });
      const result = await response.json();
      if (!response.ok) {
        showToast(result.error || "Sign in failed.");
        return false;
      }
      localStorage.setItem("torquedesk-token", result.token);
      localStorage.setItem("torquedesk-user", JSON.stringify(result.user));
      localStorage.setItem("torquedesk-expiry", String(result.expiresAt));
      state.currentUser = result.user;
      document.getElementById("modal-root").innerHTML = "";
      document.querySelector(".demo-label").classList.add("is-hidden");
      try {
        const bootstrapResponse = await fetch("/api/bootstrap", {
          headers: { "Authorization": "Bearer " + result.token }
        });
        const bootstrap = await bootstrapResponse.json();
        if (!bootstrapResponse.ok) throw new Error(bootstrap.error || "Could not load server inventory.");
        mergeServerSnapshot(bootstrap);
      } catch (error) {
        console.error("Could not load server inventory.", error);
        showToast("Signed in, but server inventory could not load: " + error.message);
      }
      saveData();
      render();
      await syncOutbox();
      showToast("Signed in as " + result.user.displayName + ".");
      return false;
    } catch (error) {
      console.error("Sign-in request failed.", error);
      showToast("Could not reach the server. Your queued sales remain on this device.");
      return false;
    }
  }

  function showSignIn() {
    if (location.protocol === "file:" || localStorage.getItem("torquedesk-token")) return;
    openModal("Sign in", "Use your dealership account to sync sales across devices.", [
      field("username", "Username", { value: "owner" }),
      field("password", "Password", { type: "password" })
    ].join(""), "Sign in", signIn);
  }

  async function signOut() {
    stopBarcodeScanner();
    const token = localStorage.getItem("torquedesk-token");
    if (token && navigator.onLine) {
      try {
        await fetch("/api/session", { method: "DELETE", headers: { "Authorization": "Bearer " + token } });
      } catch (error) {
        console.error("Could not revoke server session.", error);
      }
    }
    localStorage.removeItem("torquedesk-token");
    localStorage.removeItem("torquedesk-user");
    localStorage.removeItem("torquedesk-expiry");
    state.currentUser = null;
    bankTransferDetails = Object.assign({}, defaultBankTransferDetails);
    state.users = [];
    state.purchasing = null;
    state.billing = null;
    state.service = null;
    state.reports = null;
    state.cart = [];
    delete state.pendingCustomer;
    state.data.products = structuredCloneSafe(initialData.products);
    state.data.sales = structuredCloneSafe(initialData.sales);
    state.data.jobs = structuredCloneSafe(initialData.jobs);
    state.data.conflicts = [];
    state.view = "dashboard";
    saveData();
    document.querySelector(".demo-label").classList.remove("is-hidden");
    showSignIn();
    render();
    updateSyncStatus();
  }

  async function restoreSession() {
    if (location.protocol === "file:") {
      updateSyncStatus();
      return;
    }
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/service-worker.js").catch(function (error) {
        console.error("Offline app cache could not be registered.", error);
      });
    }
    const token = localStorage.getItem("torquedesk-token");
    if (!token) {
      showSignIn();
      updateSyncStatus();
      return;
    }
    try {
      state.currentUser = JSON.parse(localStorage.getItem("torquedesk-user") || "null");
    } catch (error) {
      console.error("Could not read the cached user profile.", error);
    }
    if (state.currentUser) render();
    document.querySelector(".demo-label").classList.add("is-hidden");
    try {
      const response = await fetch("/api/bootstrap", { headers: { "Authorization": "Bearer " + token } });
      const result = await response.json();
      if (response.status === 401) {
        localStorage.removeItem("torquedesk-token");
        localStorage.removeItem("torquedesk-user");
        localStorage.removeItem("torquedesk-expiry");
        state.currentUser = null;
        bankTransferDetails = Object.assign({}, defaultBankTransferDetails);
        showSignIn();
        render();
        return;
      }
      if (!response.ok) throw new Error(result.error || "Server could not restore this session.");
      state.currentUser = result.user;
      localStorage.setItem("torquedesk-user", JSON.stringify(result.user));
      mergeServerSnapshot(result);
      saveData();
      render();
      await syncOutbox();
    } catch (error) {
      console.error("Could not restore the signed-in session.", error);
      updateSyncStatus(navigator.onLine ? error.message : "");
    }
  }

  function showToast(message) {
    const toast = document.getElementById("toast");
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { toast.classList.remove("show"); }, 2600);
  }

  function openModal(title, description, fields, submitLabel, onSubmit, options) {
    stopBarcodeScanner();
    const root = document.getElementById("modal-root");
    const backdropAction = options && options.closeOnBackdrop === false ? "" : ' data-action="close-modal"';
    root.innerHTML = '<div class="modal-backdrop"' + backdropAction + '><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-heading"><div><h2 id="modal-title">' + title + '</h2><p>' + description + '</p></div><button class="close-modal" data-action="close-modal" aria-label="Close dialog">×</button></div><form id="modal-form"><div class="form-grid">' + fields + '</div><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">' + submitLabel + '</button></div></form></section></div>';
    const modal = root.querySelector(".modal");
    const modalForm = root.querySelector("#modal-form");
    const submitButton = modalForm.querySelector('button[type="submit"]');
    let submissionInProgress = false;
    modal.addEventListener("click", function (event) {
      const actionTarget = event.target.closest("[data-action]");
      if (actionTarget && modal.contains(actionTarget)) {
        handleAction(actionTarget.dataset.action, actionTarget);
      }
      event.stopPropagation();
    });
    modalForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (submissionInProgress) return;
      submissionInProgress = true;
      submitButton.disabled = true;
      const formData = new FormData(event.currentTarget);
      try {
        if (await onSubmit(formData) !== false && root.contains(modal)) root.innerHTML = "";
      } catch (error) {
        console.error("Form submission failed.", error);
        showToast("Could not save this form. " + error.message);
      } finally {
        if (root.contains(modal)) {
          submissionInProgress = false;
          submitButton.disabled = false;
        }
      }
    });
    const firstInput = root.querySelector("input, select, textarea");
    if (firstInput) firstInput.focus();
  }

  function field(name, label, options) {
    options = options || {};
    const required = options.required === false ? "" : " required";
    const full = options.full ? " full" : "";
    const value = options.value == null ? "" : ' value="' + escapeHtml(options.value) + '"';
    const readOnly = options.readOnly ? " readonly" : "";
    const placeholder = options.placeholder ? ' placeholder="' + escapeHtml(options.placeholder) + '"' : "";
    const maxLength = options.maxLength ? ' maxlength="' + options.maxLength + '"' : "";
    let control = '<input name="' + name + '" id="field-' + name + '"' + value + placeholder + required + readOnly + (options.min != null ? ' min="' + options.min + '"' : "") + (options.max != null ? ' max="' + options.max + '"' : "") + (options.minLength ? ' minlength="' + options.minLength + '"' : "") + maxLength + (options.step ? ' step="' + options.step + '"' : "") + ' type="' + (options.type || "text") + '">';
    if (options.options) {
      control = '<select name="' + name + '" id="field-' + name + '"' + required + '>' + options.options.map(function (option) {
        return '<option' + (option === options.value ? " selected" : "") + '>' + escapeHtml(option) + '</option>';
      }).join("") + '</select>';
    }
    if (options.textarea) control = '<textarea name="' + name + '" id="field-' + name + '"' + placeholder + required + maxLength + '>' + escapeHtml(options.value || "") + '</textarea>';
    return '<div class="form-field' + full + '"><label for="field-' + name + '">' + label + '</label>' + control + (options.help ? '<small class="form-help">' + options.help + '</small>' : "") + '</div>';
  }

  function addProductModal(initialValues) {
    const values = initialValues || {};
    openModal("Add a part", "Add a product to your parts inventory.", [
      field("name", "Part name", { value: values.name || "", placeholder: "e.g. Front brake pad set" }),
      field("sku", "SKU / part number", { required: false, value: values.sku || "", help: "Leave blank to use the barcode as the SKU." }),
      field("barcode", "Barcode or QR value", { required: false, max: 256, value: values.barcode || "", placeholder: "Optional" }),
      '<div class="form-field full"><button class="button button-secondary" type="button" data-action="scan-barcode-for-new-product">Scan barcode with camera</button><small class="form-help">Scanning fills the barcode and uses it as the SKU if you have not entered one.</small></div>',
      field("category", "Category", { options: ["TVS Genuine", "Aftermarket", "Consumables", "Other"], value: values.category || "TVS Genuine" }),
      field("rack", "Rack / bin", { value: values.rack || "", placeholder: "e.g. A-01" }),
      field("stock", "Opening stock", { type: "number", min: 0, value: values.stock == null ? 0 : values.stock }),
      field("minStock", "Low-stock threshold", { type: "number", min: 0, max: 2000000, value: values.minStock == null ? 5 : values.minStock }),
      field("cost", "Purchase cost (LKR)", { type: "number", min: 0, value: values.cost == null ? 0 : values.cost }),
      field("price", "Selling price (LKR)", { type: "number", min: 0, max: 100000000, step: 1, value: values.price == null ? 0 : values.price })
    ].join(""), "Save part", function (form) {
      const values = Object.fromEntries(form.entries());
      const barcode = values.barcode.trim();
      const sku = values.sku.trim() || barcode;
      if (!sku) {
        showToast("Enter a SKU or barcode.");
        return false;
      }
      if (state.data.products.some(function (product) { return product.sku.toLowerCase() === sku.toLowerCase(); })) {
        showToast("A part with this SKU already exists.");
        return false;
      }
      if (barcode && state.data.products.some(function (product) {
        return String(product.barcode || "").trim().toLowerCase() === barcode.toLowerCase();
      })) {
        showToast("A part with this barcode already exists.");
        return false;
      }
      state.data.products.unshift({
        id: "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: values.name.trim(),
        sku: sku,
        barcode: barcode,
        category: values.category,
        rack: values.rack.trim(),
        stock: Number(values.stock),
        minStock: Number(values.minStock),
        cost: Number(values.cost),
        price: Number(values.price),
        taxCode: "",
        taxPercent: 0
      });
      state.data.outbox.push(createSyncEvent("product.create", state.data.products[0]));
      saveData();
      render();
      showToast("Part added to inventory.");
      syncOutbox();
    });
  }

  function editPriceModal(product) {
    openModal("Set price & stock alert", product.name + " · purchase cost " + money(product.cost || 0), [
      field("price", "Selling price (LKR)", { type: "number", min: 0, max: 100000000, step: 1, value: product.price || 0, help: "Use the dealership's approved retail price. Enter 0 to disable POS sales." }),
      field("minStock", "Low-stock threshold", { type: "number", min: 0, max: 2000000, step: 1, value: product.minStock || 0, help: "Alert when stock reaches this quantity. Choose 1 or more to enable the alert." })
    ].join(""), "Save settings", function (form) {
      const price = Number(form.get("price"));
      const minStock = Number(form.get("minStock"));
      if (!Number.isSafeInteger(price) || price < 0 ||
          !Number.isSafeInteger(minStock) || minStock < 0 || minStock > 2000000) {
        showToast("Enter a valid whole-number selling price and minimum stock.");
        return false;
      }
      product.price = price;
      product.minStock = minStock;
      state.data.outbox.push(createSyncEvent("product.price.update", { id: product.id, price: price, minStock: minStock }));
      saveData();
      render();
      showToast("Price and stock alert settings saved.");
      syncOutbox();
    });
  }

  function taxSettingsModal() {
    if (state.data.outbox.length) {
      showToast("Sync pending offline changes before changing tax settings.");
      return;
    }
    const settings = state.taxSettings;
    openModal("Tax setup", "Imported rates are reference values only. Confirm the rules and rates with the dealership's tax adviser first. Before enabling or changing tax, sync every device and clear all offline sales.", [
      '<div class="form-field full"><label for="field-tax-mode">Tax calculation</label><select name="mode" id="field-tax-mode"><option value="disabled"' + (settings.mode === "disabled" ? " selected" : "") + '>Disabled · no tax added</option><option value="inclusive"' + (settings.mode === "inclusive" ? " selected" : "") + '>Inclusive · item prices already include tax</option><option value="exclusive"' + (settings.mode === "exclusive" ? " selected" : "") + '>Exclusive · add tax to item prices</option></select><small class="form-help">Changing this affects new POS and service invoices only. Previously issued bills keep their saved tax totals.</small></div>',
      field("labourTaxPercent", "Service labour tax rate (%)", { type: "number", min: 0, max: 100, step: 1, value: settings.labourTaxPercent, help: "Leave at 0 until the applicable labour rate is confirmed." })
    ].join(""), "Save tax setup", async function (form) {
      const labourTaxPercent = Number(form.get("labourTaxPercent"));
      if (!Number.isSafeInteger(labourTaxPercent) || labourTaxPercent < 0 || labourTaxPercent > 100) {
        showToast("Enter a whole-number labour tax rate from 0 to 100.");
        return false;
      }
      await billingRequest("/api/tax-settings", {
        mode: form.get("mode"),
        labourTaxPercent
      });
      await refreshServerSnapshot();
      render();
      showToast("Tax setup saved. Check the rates and mode before processing taxable bills.");
    });
  }

  function editProductTaxModal(product) {
    if (state.data.outbox.length) {
      showToast("Sync pending offline changes before changing a part's tax rate.");
      return;
    }
    openModal("Set part tax rate", product.name + " · imported rates must be verified before use.", [
      field("taxCode", "Tax code (optional)", { value: product.taxCode || "", required: false, max: 30 }),
      field("taxPercent", "Tax rate (%)", { type: "number", min: 0, max: 100, step: 1, value: product.taxPercent || 0, help: "Set to 0 if this part is not taxable under the confirmed rules." })
    ].join(""), "Save tax rate", async function (form) {
      const taxPercent = Number(form.get("taxPercent"));
      if (!Number.isSafeInteger(taxPercent) || taxPercent < 0 || taxPercent > 100) {
        showToast("Enter a whole-number tax rate from 0 to 100.");
        return false;
      }
      await billingRequest("/api/products/" + encodeURIComponent(product.id) + "/tax", {
        taxCode: form.get("taxCode").trim(),
        taxPercent
      });
      await refreshServerSnapshot();
      render();
      showToast("Part tax rate saved.");
    });
  }

  function findProductByCode(code) {
    const value = String(code || "").trim().toLowerCase();
    if (!value) return null;
    return state.data.products.find(function (product) {
      return String(product.barcode || "").trim().toLowerCase() === value;
    }) || state.data.products.find(function (product) {
      return String(product.sku || "").trim().toLowerCase() === value;
    }) || null;
  }

  function editBarcodeModal(product, scannedValue) {
    const barcode = scannedValue == null ? product.barcode : scannedValue;
    openModal("Set barcode or QR value", product.name + " · scanned codes must match this part’s barcode or SKU.", [
      field("barcode", "Barcode or QR value", { value: barcode || "", required: false, max: 256, help: "Scan now or enter the exact value printed or encoded on the part." }),
      '<div class="form-field full"><button class="button button-secondary" type="button" data-action="scan-barcode-for-product" data-id="' + escapeHtml(product.id) + '">Scan with camera</button></div>'
    ].join(""), "Save code", function (form) {
      const barcodeValue = String(form.get("barcode") || "").trim();
      if (barcodeValue.length > 256) {
        showToast("Barcode or QR value must be 256 characters or fewer.");
        return false;
      }
      const duplicate = barcodeValue && state.data.products.find(function (item) {
        return item.id !== product.id && String(item.barcode || "").trim().toLowerCase() === barcodeValue.toLowerCase();
      });
      if (duplicate) {
        showToast("That barcode or QR value is already assigned to another part.");
        return false;
      }
      product.barcode = barcodeValue;
      state.data.outbox.push(createSyncEvent("product.barcode.update", { id: product.id, barcode: barcodeValue }));
      saveData();
      render();
      showToast(barcodeValue ? "Barcode or QR value saved." : "Barcode cleared.");
      syncOutbox();
    });
  }

  function ean13CheckDigit(firstTwelveDigits) {
    let sum = 0;
    for (let index = 0; index < 12; index += 1) {
      sum += Number(firstTwelveDigits[index]) * (index % 2 === 0 ? 1 : 3);
    }
    return String((10 - (sum % 10)) % 10);
  }

  function createInternalEan13(usedCodes) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let randomDigits = "";
      for (let index = 0; index < 10; index += 1) {
        randomDigits += String(Math.floor(Math.random() * 10));
      }
      const firstTwelveDigits = "20" + randomDigits;
      const barcode = firstTwelveDigits + ean13CheckDigit(firstTwelveDigits);
      if (!usedCodes.has(barcode)) {
        usedCodes.add(barcode);
        return barcode;
      }
    }
    throw new Error("Could not generate a unique barcode. Try again.");
  }

  function ean13Svg(barcode) {
    const leftPatterns = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
    const oddPatterns = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
    const rightPatterns = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
    const firstDigitPatterns = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
    if (!/^\d{13}$/.test(barcode) || ean13CheckDigit(barcode.slice(0, 12)) !== barcode[12]) {
      throw new Error("The generated barcode is invalid.");
    }
    const parity = firstDigitPatterns[Number(barcode[0])];
    let modules = "101";
    for (let index = 1; index <= 6; index += 1) {
      const digit = Number(barcode[index]);
      modules += parity[index - 1] === "L" ? leftPatterns[digit] : oddPatterns[digit];
    }
    modules += "01010";
    for (let index = 7; index <= 12; index += 1) {
      modules += rightPatterns[Number(barcode[index])];
    }
    modules += "101";
    const bars = modules.split("").map(function (module, index) {
      if (module !== "1") return "";
      const isGuard = index < 3 || (index >= 45 && index < 50) || index >= 92;
      return '<rect x="' + index + '" y="0" width="1" height="' + (isGuard ? 56 : 49) + '"/>';
    }).join("");
    return '<svg class="inventory-ean" viewBox="0 0 95 64" role="img" aria-label="EAN-13 barcode ' + barcode + '"><g fill="#111">' + bars + '</g><text x="47.5" y="63" text-anchor="middle">' + barcode + '</text></svg>';
  }

  function printBarcodeLabels(products) {
    const printWindow = openPrintWindow("TorqueDesk barcode labels", "a4", "width=900,height=700");
    if (!printWindow) return false;
    printWindow.opener = null;
    const pages = [];
    for (let start = 0; start < products.length; start += 21) {
      const labels = products.slice(start, start + 21).map(function (product) {
        return '<div class="inventory-label"><strong>' + escapeHtml(product.name) + '</strong><span>' +
          escapeHtml(product.sku) + '</span>' + ean13Svg(String(product.barcode)) + '</div>';
      }).join("");
      pages.push('<section class="inventory-label-page">' + labels + '</section>');
    }
    printWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><title>TorqueDesk barcode labels</title><style>@page{size:A4;margin:15.15mm 9.75mm}*{box-sizing:border-box}html,body{margin:0;padding:0;color:#111;font-family:Arial,sans-serif}.inventory-label-page{display:grid;width:190.5mm;height:266.7mm;grid-template-columns:repeat(3,63.5mm);grid-template-rows:repeat(7,38.1mm);break-after:page;page-break-after:always}.inventory-label-page:last-child{break-after:auto;page-break-after:auto}.inventory-label{display:flex;overflow:hidden;flex-direction:column;align-items:center;justify-content:center;width:63.5mm;height:38.1mm;padding:2mm;text-align:center}.inventory-label strong{display:-webkit-box;max-width:100%;max-height:8mm;overflow:hidden;color:#111;font-size:8pt;line-height:1.15;-webkit-box-orient:vertical;-webkit-line-clamp:2}.inventory-label span{max-width:100%;margin-top:1mm;overflow:hidden;font-size:7pt;text-overflow:ellipsis;white-space:nowrap}.inventory-ean{display:block;width:94%;height:19mm;margin-top:1mm}.inventory-ean text{font-family:Arial,sans-serif;font-size:8px}@media screen{body{background:#eee}.inventory-label-page{margin:15.15mm auto;background:#fff;box-shadow:0 1px 5px #0002}.inventory-label{outline:1px dashed #ddd}}</style></head><body>' + pages.join("") + '</body></html>');
    printWindow.document.close();
    setTimeout(function () {
      printWindow.focus();
      printWindow.print();
    }, 250);
    return true;
  }

  function barcodeLabelsModal() {
    const missing = state.data.products.filter(function (product) { return !String(product.barcode || "").trim(); });
    const savedCount = state.data.products.length - missing.length;
    if (!state.data.products.length) {
      showToast("Add inventory parts before generating barcode labels.");
      return;
    }
    const preview = missing.slice(0, 5).map(function (product) {
      return '<li>' + escapeHtml(product.name) + ' · ' + escapeHtml(product.sku) + '</li>';
    }).join("");
    const remaining = missing.length > 5 ? '<p class="purchase-subline">and ' + (missing.length - 5) + ' more parts</p>' : "";
    const options = (missing.length
      ? '<option value="generate">Generate and save codes for all ' + missing.length + ' parts without a barcode</option>'
      : '<option value="generate" disabled>No parts are missing a barcode</option>') +
      (savedCount ? '<option value="print"' + (missing.length ? "" : " selected") + '>Print labels for all ' + savedCount + ' parts with saved barcodes</option>' : '<option value="print" disabled>No saved barcode labels to print</option>');
    openModal("Bulk barcode labels", "Generate internal EAN-13 labels for unbarcoded parts, save each code to Inventory, or reprint labels already assigned. These are TorqueDesk codes, not manufacturer barcodes.", [
      '<div class="form-field full"><label for="barcode-label-mode">Choose an action</label><select id="barcode-label-mode" name="mode">' + options + '</select></div>',
      missing.length ? '<div class="form-field full"><label>Parts without a barcode · ' + missing.length + '</label><ul class="barcode-bulk-preview">' + preview + '</ul>' + remaining + '</div>' : ""
    ].join(""), "Continue", function (form) {
      if (form.get("mode") === "print") {
        const saved = state.data.products.filter(function (product) { return String(product.barcode || "").trim(); });
        if (!printBarcodeLabels(saved)) {
          showToast("Allow pop-ups to print the saved barcode labels, then try again.");
          return false;
        }
        return true;
      }
      const products = state.data.products.filter(function (product) { return !String(product.barcode || "").trim(); });
      if (!products.length) {
        showToast("All inventory parts already have barcodes.");
        return false;
      }
      const previousData = structuredCloneSafe(state.data);
      const usedCodes = new Set(state.data.products.map(function (product) {
        return String(product.barcode || "").trim().toLowerCase();
      }).filter(Boolean));
      try {
        products.forEach(function (product) {
          const barcode = createInternalEan13(usedCodes);
          product.barcode = barcode;
          state.data.outbox.push(createSyncEvent("product.barcode.update", { id: product.id, barcode: barcode }));
        });
      } catch (error) {
        state.data = previousData;
        showToast(error.message);
        return false;
      }
      if (!saveData()) {
        state.data = previousData;
        return false;
      }
      const labelsOpened = printBarcodeLabels(products);
      render();
      if (labelsOpened) {
        showToast(products.length + " barcodes saved to Inventory. Labels are ready to print.");
      } else {
        showToast(products.length + " barcodes saved to Inventory. Allow pop-ups, then choose Barcode labels to print them.");
      }
      syncOutbox();
    });
  }

  function stopBarcodeScanner() {
    if (state.barcodeScanStop) state.barcodeScanStop();
  }

  function prepareBarcodeScanner(scannerApi) {
    if (!state.barcodeScannerReady) {
      state.barcodeScannerReady = scannerApi.prepareZXingModule({
        overrides: {
          locateFile: function (path, prefix) {
            return path.endsWith(".wasm")
              ? new URL("/zxing_reader.wasm", document.baseURI).href
              : prefix + path;
          }
        },
        fireImmediately: true
      }).catch(function (error) {
        state.barcodeScannerReady = null;
        throw error;
      });
    }
    return state.barcodeScannerReady;
  }

  async function startBarcodeScanner(onDetected, onCancel) {
    const scannerApi = window.BarcodeDetectionAPI;
    if (!scannerApi || typeof scannerApi.BarcodeDetector !== "function" ||
        typeof scannerApi.prepareZXingModule !== "function") {
      showToast("The barcode scanner could not load. Refresh the page and try again.");
      return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      showToast("Camera access requires HTTPS or localhost and browser camera permission.");
      return;
    }

    stopBarcodeScanner();
    const root = document.getElementById("modal-root");
    root.innerHTML = '<div class="modal-backdrop" data-action="close-scanner"><section class="modal camera-modal" role="dialog" aria-modal="true" aria-labelledby="camera-scan-title"><div class="modal-heading"><div><h2 id="camera-scan-title">Scan barcode or QR code</h2><p>Use the rear camera and hold the code steady.</p></div><button class="close-modal" data-action="close-scanner" aria-label="Close scanner">×</button></div><div class="barcode-camera-frame"><video id="barcode-camera" autoplay muted playsinline></video><canvas id="barcode-overlay" aria-hidden="true"></canvas></div><div id="scanner-camera-controls" class="scanner-camera-controls"></div><p class="scanner-help" id="barcode-scan-status">Preparing barcode decoder…</p><p class="scanner-help">The decoded value must exactly match a part SKU or saved barcode.</p><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-scanner">Cancel</button></div></section></div>';
    const modal = root.querySelector(".camera-modal");
    modal.addEventListener("click", function (event) {
      const closeButton = event.target.closest('[data-action="close-scanner"]');
      if (closeButton && modal.contains(closeButton)) close();
      event.stopPropagation();
    });
    const video = root.querySelector("#barcode-camera");
    const canvas = root.querySelector("#barcode-overlay");
    const context = canvas.getContext("2d");
    const frame = video.parentElement;
    const status = root.querySelector("#barcode-scan-status");
    const cameraControls = root.querySelector("#scanner-camera-controls");
    let detector;
    let stream;
    let scanTimer = 0;
    let focusTimer = 0;
    let cameraFocusHint = "If the barcode looks blurry up close, move the phone back 10–20 cm and tap Refocus. Use zoom if available.";
    let stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(scanTimer);
      clearTimeout(focusTimer);
      if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
      video.srcObject = null;
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (state.barcodeScanStop === stop) state.barcodeScanStop = null;
    }
    function close(restoreForm) {
      stop();
      if (modal.isConnected) root.innerHTML = "";
      if (restoreForm !== false && onCancel) onCancel();
    }
    state.barcodeScanStop = stop;

    async function configureCamera(track) {
      const capabilities = typeof track.getCapabilities === "function" ? track.getCapabilities() : {};
      const focusModes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
      const supportsContinuousFocus = focusModes.includes("continuous");
      const supportsSingleShotFocus = focusModes.includes("single-shot");
      const canApplyConstraints = typeof track.applyConstraints === "function";
      const focusMode = supportsContinuousFocus ? "continuous" :
        supportsSingleShotFocus ? "single-shot" : "continuous";
      if (canApplyConstraints) {
        try {
          await track.applyConstraints({ advanced: [{ focusMode: focusMode }] });
          cameraFocusHint = "Tap the preview or Refocus. If it stays blurry up close, move back 10–20 cm and zoom in.";
        } catch (error) {
          console.warn("Could not set camera autofocus mode.", error);
        }
      }

      if (canApplyConstraints) {
        const focusButton = document.createElement("button");
        focusButton.type = "button";
        focusButton.className = "button button-secondary";
        focusButton.textContent = "Refocus";
        async function requestFocus() {
          const mode = supportsSingleShotFocus && !supportsContinuousFocus ? "single-shot" : "continuous";
          try {
            await track.applyConstraints({ advanced: [{ focusMode: mode }] });
            status.textContent = "Refocus requested. If it stays blurry up close, move back 10–20 cm and zoom in if available.";
            if (mode === "single-shot" && supportsContinuousFocus) {
              clearTimeout(focusTimer);
              focusTimer = setTimeout(function () {
                if (!stopped) {
                  track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(function (error) {
                    console.warn("Could not restore continuous camera focus.", error);
                  });
                }
              }, 700);
            }
          } catch (error) {
            console.error("Could not refocus the camera.", error);
            showToast("Could not refocus the camera: " + error.message);
          }
        }
        focusButton.addEventListener("click", requestFocus);
        frame.addEventListener("click", requestFocus);
        cameraControls.appendChild(focusButton);
      }

      const zoom = capabilities.zoom;
      if (zoom && Number.isFinite(zoom.min) && Number.isFinite(zoom.max) &&
          zoom.max > zoom.min && canApplyConstraints) {
        const zoomControl = document.createElement("label");
        zoomControl.className = "scanner-zoom";
        zoomControl.textContent = "Zoom";
        const zoomInput = document.createElement("input");
        zoomInput.type = "range";
        zoomInput.min = String(zoom.min);
        zoomInput.max = String(zoom.max);
        zoomInput.step = String(zoom.step || 0.1);
        const settings = typeof track.getSettings === "function" ? track.getSettings() : {};
        zoomInput.value = String(Number.isFinite(settings.zoom) ? settings.zoom : zoom.min);
        zoomInput.setAttribute("aria-label", "Camera zoom");
        zoomInput.addEventListener("change", async function () {
          try {
            await track.applyConstraints({ advanced: [{ zoom: Number(zoomInput.value) }] });
          } catch (error) {
            console.error("Could not adjust camera zoom.", error);
            showToast("Could not adjust camera zoom: " + error.message);
          }
        });
        zoomControl.appendChild(zoomInput);
        cameraControls.appendChild(zoomControl);
      }
    }

    function drawDetections(detections) {
      const bounds = frame.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const width = bounds.width;
      const height = bounds.height;
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      if (!video.videoWidth || !video.videoHeight) return;
      const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
      const offsetX = (width - video.videoWidth * scale) / 2;
      const offsetY = (height - video.videoHeight * scale) / 2;
      context.strokeStyle = "#40d9a1";
      context.lineWidth = 3;
      detections.forEach(function (detection) {
        const points = detection.cornerPoints && detection.cornerPoints.length
          ? detection.cornerPoints
          : detection.boundingBox
            ? [
              { x: detection.boundingBox.x, y: detection.boundingBox.y },
              { x: detection.boundingBox.x + detection.boundingBox.width, y: detection.boundingBox.y },
              { x: detection.boundingBox.x + detection.boundingBox.width, y: detection.boundingBox.y + detection.boundingBox.height },
              { x: detection.boundingBox.x, y: detection.boundingBox.y + detection.boundingBox.height }
            ]
            : [];
        if (!points.length) return;
        context.beginPath();
        points.forEach(function (point, index) {
          const x = point.x * scale + offsetX;
          const y = point.y * scale + offsetY;
          if (index === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        });
        context.closePath();
        context.stroke();
      });
    }

    async function scanFrame() {
      if (stopped) return;
      try {
        const detections = video.readyState >= 2 && video.videoWidth
          ? await detector.detect(video)
          : [];
        if (stopped) return;
        drawDetections(detections);
        const result = detections.find(function (item) {
          return typeof item.rawValue === "string" && item.rawValue.trim();
        });
        if (result) {
          const value = result.rawValue.trim();
          const format = String(result.format || "barcode").replace(/_/g, " ").toUpperCase();
          status.textContent = "Detected " + format + ".";
          scanTimer = setTimeout(function () {
            if (stopped) return;
            close(false);
            onDetected(value, result.format);
          }, 180);
          return;
        }
      } catch (error) {
        if (stopped) return;
        close();
        console.error("Could not decode a barcode or QR code.", error);
        showToast("Could not read the code: " + error.message);
        return;
      }
      scanTimer = setTimeout(scanFrame, 120);
    }

    try {
      await prepareBarcodeScanner(scannerApi);
      if (stopped) return;
      detector = new scannerApi.BarcodeDetector({
        formats: ["qr_code", "ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "code_93", "itf", "codabar"]
      });
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: 30 }
        }
      });
      if (stopped) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error("The selected camera did not provide a video track.");
      await configureCamera(track);
      if (stopped) return;
      video.srcObject = stream;
      await video.play();
      if (stopped) return;
      status.textContent = "Center the code in the camera frame. " + cameraFocusHint;
      scanFrame();
    } catch (error) {
      if (stopped) return;
      close();
      console.error("Could not start the barcode scanner.", error);
      showToast("Could not start the scanner: " + error.message);
    }
  }

  function addScannedPart(code) {
    const product = findProductByCode(code);
    if (!product) {
      state.posSearch = code;
      render();
      showToast("No part matches that code. Assign it to a part from Inventory.");
      return;
    }
    state.posSearch = "";
    addToCart(product);
  }

  function adjustStockModal(product) {
    openModal("Adjust stock", product.name + " · current quantity: " + product.stock, [
      field("change", "Quantity change", { type: "number", step: 1, placeholder: "Use a minus sign to remove stock" }),
      field("reason", "Reason", { options: ["Stock count correction", "Damaged / expired", "Supplier delivery", "Other"] }),
      field("note", "Note", { required: false, full: true, placeholder: "Optional details" })
    ].join(""), "Save adjustment", function (form) {
      const amount = Number(form.get("change"));
      if (!Number.isInteger(amount) || product.stock + amount < 0) {
        showToast("Enter a whole quantity that does not reduce stock below zero.");
        return false;
      }
      product.stock += amount;
      state.data.outbox.push(createSyncEvent("stock.adjust", {
        productId: product.id,
        change: amount,
        reason: form.get("reason"),
        note: form.get("note")
      }));
      saveData();
      render();
      showToast("Stock adjusted. Reason: " + form.get("reason") + ".");
      syncOutbox();
    });
  }

  function jobConcernDraft(job) {
    const savedItems = Array.isArray(job && job.estimateItems) ? job.estimateItems : [];
    const savedNames = new Set(savedItems.map(function (item) { return item.name; }));
    const knownNames = new Set((state.data.serviceItems || []).map(function (item) { return item.name; }));
    savedNames.forEach(function (name) { knownNames.add(name); });
    const parts = String(job && job.concern || "").split(" — ");
    const nameText = parts.shift() || "";
    const tokens = nameText.split(", ").map(function (name) { return name.trim(); }).filter(Boolean);
    const selectedNames = tokens.filter(function (name) { return knownNames.has(name); });
    const otherNotes = tokens.filter(function (name) { return !knownNames.has(name); });
    const notes = [otherNotes.join(", "), parts.join(" — ")].filter(Boolean).join(" — ");
    return { selectedNames: new Set(selectedNames), notes };
  }

  function serviceMenuFields(existingJob) {
    const items = state.data.serviceItems || [];
    const savedItems = new Map((existingJob && existingJob.estimateItems || []).map(function (item) {
      return [item.serviceItemId, item];
    }));
    const selectedNames = jobConcernDraft(existingJob).selectedNames;
    const rows = items.map(function (item) {
      const savedItem = savedItems.get(item.id);
      const price = savedItem ? savedItem.unitPrice : item.unitPrice;
      const priceIsSet = price != null;
      const selected = Boolean(savedItem || selectedNames.has(item.name));
      const itemId = escapeHtml(item.id);
      const checkboxId = "service-item-" + itemId;
      return '<div class="service-menu-row"><label class="service-menu-select" for="' + checkboxId + '"><input id="' + checkboxId + '" type="checkbox" name="serviceItem" value="' + itemId + '" data-service-item-id="' + itemId + '" data-price-set="' + priceIsSet + '"' + (savedItem ? ' data-price-override="' + savedItem.unitPrice + '"' : "") + (selected ? " checked" : "") + '><span><strong>' + escapeHtml(item.name) + '</strong><small>' + (priceIsSet ? money(price) + " each" : "No price set · concern only") + '</small></span></label><div class="service-menu-controls"><input type="number" name="quantity-' + itemId + '" data-quantity-for="' + itemId + '" min="1" max="10000" step="1" value="' + (savedItem ? savedItem.quantity : 1) + '" aria-label="Quantity for ' + escapeHtml(item.name) + '"' + (!selected || !priceIsSet ? " disabled" : "") + '></div></div>';
    }).join("");
    return '<div class="form-field full"><span class="form-label">Common concerns / estimate items</span><div class="service-menu-list">' +
      (rows || '<div class="empty-state">No service items are available. Add them from Service concerns &amp; prices.</div>') +
      '</div><small class="form-help">Unpriced concerns can still be added to the job, but are not included in the estimate. Set a price in Service concerns &amp; prices to include them.</small></div>' +
      '<div class="form-field full job-estimate-preview"><div class="job-estimate-heading"><strong>Estimated bill</strong><strong id="job-estimate-total">' + money(0) + '</strong></div><div id="job-estimate-lines" class="job-estimate-lines">Select work items to build the estimate.</div></div>';
  }

  function updateJobEstimatePreview(form) {
    const lines = [];
    let total = 0;
    form.querySelectorAll('input[name="serviceItem"]:checked').forEach(function (checkbox) {
      const item = (state.data.serviceItems || []).find(function (entry) { return entry.id === checkbox.value; });
      if (!item) return;
      const unitPrice = checkbox.dataset.priceOverride == null
        ? item.unitPrice
        : Number(checkbox.dataset.priceOverride);
      if (unitPrice == null) {
        lines.push('<div class="job-estimate-line"><span>' + escapeHtml(item.name) + '</span><strong>Price not set</strong></div>');
        return;
      }
      const quantityInput = Array.from(form.querySelectorAll("[data-quantity-for]")).find(function (input) {
        return input.dataset.quantityFor === item.id;
      });
      const quantity = quantityInput ? Number(quantityInput.value) : 1;
      if (!Number.isSafeInteger(quantity) || quantity < 1) return;
      const lineTotal = unitPrice * quantity;
      total += lineTotal;
      lines.push('<div class="job-estimate-line"><span>' + escapeHtml(item.name) + ' × ' + quantity + '</span><strong>' + money(lineTotal) + '</strong></div>');
    });
    const totalElement = form.querySelector("#job-estimate-total");
    const linesElement = form.querySelector("#job-estimate-lines");
    if (totalElement) totalElement.textContent = money(total);
    if (linesElement) linesElement.innerHTML = lines.length ? lines.join("") : "Select work items to build the estimate.";
  }

  function updateJobReview(form) {
    const review = form.querySelector("#job-wizard-review");
    if (!review) return;
    const fields = [
      ["Customer", form.elements.customer.value.trim()],
      ["Phone", form.elements.phone.value.trim()],
      ["Vehicle", form.elements.vehicle.value.trim()],
      ["Registration", form.elements.registration.value.trim().toUpperCase()],
      ["Odometer", Number(form.elements.odometerKm.value || 0).toLocaleString("en-LK") + " km"],
      ["Due date", form.elements.dueDate.value],
      ["Mechanic", form.elements.mechanic.value],
      ["Supervisor", form.elements.supervisor.value]
    ];
    const services = Array.from(form.querySelectorAll('input[name="serviceItem"]:checked')).map(function (checkbox) {
      const item = (state.data.serviceItems || []).find(function (entry) { return entry.id === checkbox.value; });
      if (!item) return "";
      const unitPrice = checkbox.dataset.priceOverride == null
        ? item.unitPrice
        : Number(checkbox.dataset.priceOverride);
      if (unitPrice == null) return item.name + " · Price not set; excluded from estimate";
      const quantityInput = Array.from(form.querySelectorAll("[data-quantity-for]")).find(function (input) {
        return input.dataset.quantityFor === item.id;
      });
      const quantity = quantityInput ? Number(quantityInput.value) : 1;
      return item.name + " × " + quantity + " · " + money(unitPrice * quantity);
    }).filter(Boolean);
    const notes = form.elements.concern.value.trim();
    const work = services.concat(notes ? [notes] : []);
    const estimate = form.querySelector("#job-estimate-total");
    review.innerHTML = '<dl class="job-review-details">' + fields.map(function (entry) {
      return '<div><dt>' + escapeHtml(entry[0]) + '</dt><dd>' + escapeHtml(entry[1]) + '</dd></div>';
    }).join("") + '</dl><div class="job-review-work"><strong>Work requested</strong><ul>' +
      work.map(function (item) { return '<li>' + escapeHtml(item) + '</li>'; }).join("") +
      '</ul></div><div class="job-review-total"><span>Estimated bill</span><strong>' +
      escapeHtml(estimate ? estimate.textContent : money(0)) + '</strong></div>';
  }

  function openServiceItemsModal() {
    const items = state.data.serviceItems || [];
    const itemFields = items.map(function (item) {
      const price = item.unitPrice == null ? "" : String(item.unitPrice);
      return '<div class="service-price-row"><label class="form-field"><span>Concern / service item</span><input name="name-' + escapeHtml(item.id) + '" value="' + escapeHtml(item.name) + '" maxlength="120" required></label><label class="form-field"><span>Price (LKR)</span><input name="price-' + escapeHtml(item.id) + '" type="number" min="0" max="100000000" step="1" value="' + price + '" placeholder="Not set"></label></div>';
    }).join("");
    openModal("Service concerns & prices", "Set the LKR price for each common item before using it in a job estimate. Blank prices cannot be selected.", [
      '<div class="form-field full"><div class="service-price-list">' + (itemFields || '<div class="empty-state">No common service items yet.</div>') + '</div></div>',
      '<div class="service-price-row full"><label class="form-field"><span>Add a concern / service item</span><input name="newName" maxlength="120" placeholder="e.g. Front brake pad replacement"></label><label class="form-field"><span>Price (LKR)</span><input name="newPrice" type="number" min="0" max="100000000" step="1" placeholder="Required for new items"></label></div>'
    ].join(""), "Save service menu", async function (form) {
      const updates = items.map(function (item) {
        const priceValue = form.get("price-" + item.id);
        return {
          id: item.id,
          name: String(form.get("name-" + item.id) || "").trim(),
          unitPrice: priceValue === "" ? null : Number(priceValue)
        };
      });
      const names = new Set();
      for (const item of updates) {
        const normalizedName = item.name.toLocaleLowerCase();
        if (!item.name || item.name.length > 120 || names.has(normalizedName) ||
            (item.unitPrice !== null && (!Number.isSafeInteger(item.unitPrice) || item.unitPrice < 0 || item.unitPrice > 100_000_000))) {
          showToast("Enter unique service names and whole-number LKR prices.");
          return false;
        }
        names.add(normalizedName);
      }
      const newName = String(form.get("newName") || "").trim();
      const newPrice = form.get("newPrice");
      if (newName && (!Number.isSafeInteger(Number(newPrice)) || newPrice === "" ||
          Number(newPrice) < 0 || Number(newPrice) > 100_000_000 || names.has(newName.toLocaleLowerCase()))) {
        showToast("A new service item needs a unique name and a whole-number LKR price.");
        return false;
      }
      if (!newName && newPrice !== "") {
        showToast("Enter a name for the new service item or clear its price.");
        return false;
      }
      const body = { items: updates };
      if (newName) body.newItem = { name: newName, unitPrice: Number(newPrice) };
      const result = await serviceRequest("/api/service-items", body);
      state.data.serviceItems = result.items;
      saveData();
      showToast("Service concerns and prices saved.");
      openServiceItemsModal();
      return false;
    });
  }

  async function manageServiceItems() {
    try {
      const result = await serviceRequest("/api/service-items");
      state.data.serviceItems = result.items;
      saveData();
      openServiceItemsModal();
    } catch (error) {
      console.error("Could not load service concerns and prices.", error);
      showToast("Could not load service concerns and prices: " + error.message);
    }
  }

  function viewJobEstimateModal(job) {
    const items = Array.isArray(job.estimateItems) ? job.estimateItems : [];
    const lines = items.length
      ? items.map(function (item) {
        return '<div class="job-estimate-line"><span>' + escapeHtml(item.name) + ' × ' + item.quantity + '</span><strong>' + money(item.quantity * item.unitPrice) + '</strong></div>';
      }).join("")
      : '<div class="empty-state">This job card has no saved item breakdown.</div>';
    openModal("Estimated bill", job.id + " · " + job.customer + " · " + job.registration, [
      '<div class="job-estimate-lines full">' + lines + '</div>',
      '<div class="job-estimate-heading full"><strong>Estimated total</strong><strong>' + money(job.estimate) + '</strong></div>',
      '<div class="form-field full"><span class="form-label">Customer concern / notes</span><p class="estimate-notes">' + escapeHtml(job.concern) + '</p></div>'
    ].join(""), "Done", function () {});
  }

  function servicePartIssueRowHtml(draft, jobId) {
    draft = draft || {};
    const options = state.data.products.filter(function (product) { return product.stock > 0; }).map(function (product) {
      const priceText = Number(product.price) > 0 ? money(product.price) : "selling price not set";
      return '<option value="' + escapeHtml(product.id) + '"' + (draft.productId === product.id ? " selected" : "") + (Number(product.price) <= 0 ? " disabled" : "") + '>' +
        escapeHtml(product.name) + ' · ' + escapeHtml(product.sku) + ' · ' + product.stock + ' in stock · ' + priceText + '</option>';
    }).join("");
    const quantity = draft.quantity == null ? 1 : draft.quantity;
    return '<div class="service-part-line"><div class="service-part-code"><input type="text" name="partCode" value="' + escapeHtml(draft.code || "") + '" placeholder="Enter barcode or SKU" aria-label="Part barcode or SKU" autocomplete="off"><button type="button" class="button button-secondary" data-action="scan-service-part-code" data-id="' + escapeHtml(jobId) + '">Scan barcode</button></div>' +
      '<div class="purchase-line service-part-selection"><select name="productId" aria-label="Part to issue" required><option value="">Choose part</option>' + options + '</select>' +
      '<input type="number" name="quantity" min="1" max="10000" step="1" value="' + escapeHtml(quantity) + '" aria-label="Part quantity" required>' +
      '<button type="button" class="row-action" data-action="remove-service-part-line" aria-label="Remove part">×</button></div></div>';
  }

  function collectServicePartDrafts(form) {
    return Array.from(form.querySelectorAll(".service-part-line")).map(function (line) {
      return {
        code: line.querySelector('input[name="partCode"]').value.trim(),
        productId: line.querySelector('select[name="productId"]').value,
        quantity: line.querySelector('input[name="quantity"]').value
      };
    });
  }

  function findServicePartByCode(code) {
    const product = findProductByCode(code);
    if (!product) {
      showToast("No part matches that barcode or SKU.");
      return null;
    }
    if (product.stock <= 0) {
      showToast(product.name + " is out of stock.");
      return null;
    }
    if (Number(product.price) <= 0) {
      showToast(product.name + " has no selling price set.");
      return null;
    }
    return product;
  }

  function selectServicePartByCode(input, notify) {
    const code = String(input.value || "").trim();
    if (!code) return false;
    const line = input.closest(".service-part-line");
    const select = line && line.querySelector('select[name="productId"]');
    if (!select) return false;
    select.value = "";
    const product = findServicePartByCode(code);
    if (!product) return false;
    if (!Array.from(select.options).some(function (option) {
      return option.value === product.id && !option.disabled;
    })) {
      showToast("This part is not available to issue.");
      return false;
    }
    select.value = product.id;
    if (notify) showToast("Selected " + product.name + ".");
    return true;
  }

  function refreshServerSnapshot() {
    const token = localStorage.getItem("torquedesk-token");
    return fetch("/api/bootstrap", { headers: { "Authorization": "Bearer " + token } })
      .then(async function (response) {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Could not reload service data.");
        mergeServerSnapshot(result);
        saveData();
        return result;
      });
  }

  function serviceJobBillingModal(job, partDrafts) {
    if (job.status === "Pending") {
      showToast("Move the job to In Progress before issuing parts or creating its final bill.");
      return;
    }
    const issuedParts = Array.isArray(job.issuedParts) ? job.issuedParts : [];
    const issuedSummary = calculateTaxLines(issuedParts.map(function (item) {
      return { amount: item.quantity * item.unitPrice, taxPercent: Number(item.taxPercent) || 0 };
    }), state.taxSettings.mode);
    const issuedTotal = issuedSummary.total;
    const issuedRows = issuedParts.length ? issuedParts.map(function (item, index) {
      return '<div class="job-estimate-line"><span>' + escapeHtml(item.productName) + ' × ' + item.quantity +
        ' · ' + money(item.unitPrice) + ' each' + (item.taxPercent ? ' · ' + item.taxPercent + '% tax' : "") +
        '</span><strong>' + money(issuedSummary.items[index].total) + '</strong></div>';
    }).join("") : '<div class="empty-state">No parts issued to this job yet.</div>';
    const availableMechanics = ["Unassigned"].concat(MECHANIC_NAMES);
    if (job.mechanic && !availableMechanics.includes(job.mechanic)) availableMechanics.push(job.mechanic);
    const mechanicOptions = availableMechanics.map(function (mechanic) {
      return '<option' + (mechanic === job.mechanic ? " selected" : "") + '>' + escapeHtml(mechanic) + '</option>';
    }).join("");
    const lines = Array.isArray(partDrafts) && partDrafts.length ? partDrafts : [{}];
    const fields = (!job.invoice ? '<div class="form-field full"><button type="button" class="button button-secondary" data-action="edit-job-card" data-id="' + escapeHtml(job.id) + '">Edit job card / go back to details</button></div>' : "") +
      (!job.invoice && job.status !== "Completed" ? '<div class="form-field full service-mechanic-assignment"><label for="service-job-mechanic">Assigned mechanic</label><div><select id="service-job-mechanic" name="mechanic">' + mechanicOptions + '</select><button type="button" class="button button-secondary" data-action="save-service-job-mechanic" data-id="' + escapeHtml(job.id) + '">Save mechanic</button></div><small class="form-help">Change the assigned mechanic while this job is in progress.</small></div>' : "") +
      '<div class="form-field full"><span class="form-label">Issued parts · ' + money(issuedTotal) + '</span><div class="job-estimate-lines">' + issuedRows + '</div></div>' +
      '<div class="form-field full"><span class="form-label">Issue inventory parts</span><div id="service-part-lines">' + lines.map(function (line) { return servicePartIssueRowHtml(line, job.id); }).join("") + '</div><button type="button" class="button button-secondary" data-action="add-service-part-line" data-id="' + escapeHtml(job.id) + '">Add another part</button><small class="form-help">Select by part name, or enter a barcode/SKU and press Enter. Stock is deducted when parts are issued.</small></div>' +
      (job.status !== "Pending" ? '<div class="form-field full service-billing-actions"><div><span class="form-label">Finish this job</span><small class="form-help">Create the final bill after issuing any required parts.</small></div><button type="button" class="button button-primary" data-action="create-service-invoice" data-id="' + escapeHtml(job.id) + '">Create final bill &amp; complete job</button></div>' : "");
    openModal("Parts & final bill", job.id + " · " + job.customer + " · " + job.registration, [
      '<div class="form-field full"><div class="job-estimate-heading"><span>Estimate</span><strong>' + money(job.estimate) + '</strong></div><small class="form-help">The final bill will include issued parts and the labour/service amount you enter.</small></div>',
      fields
    ].join(""), "Issue selected parts", async function (form) {
      const partRows = Array.from(document.querySelectorAll("#modal-form .service-part-line"));
      for (const line of partRows) {
        const codeInput = line.querySelector('input[name="partCode"]');
        const select = line.querySelector('select[name="productId"]');
        if (!select.value && codeInput.value.trim() && !selectServicePartByCode(codeInput, false)) return false;
      }
      const productIds = form.getAll("productId");
      const quantities = form.getAll("quantity");
      const items = [];
      for (let index = 0; index < productIds.length; index += 1) {
        if (!productIds[index] && !quantities[index]) continue;
        const quantity = Number(quantities[index]);
        if (!productIds[index] || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
          showToast("Choose a part and enter a positive whole-number quantity.");
          return false;
        }
        if (items.some(function (item) { return item.productId === productIds[index]; })) {
          showToast("Each part can appear only once in an issue batch.");
          return false;
        }
        items.push({ productId: productIds[index], quantity: quantity });
      }
      if (!items.length) {
        showToast("Add at least one part, or create the final bill without parts.");
        return false;
      }
      const batchId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : Date.now().toString(36) + Math.random().toString(36).slice(2);
      await serviceRequest("/api/service/jobs/" + encodeURIComponent(job.id) + "/parts", { batchId, items });
      await refreshServerSnapshot();
      const updatedJob = state.data.jobs.find(function (item) { return item.id === job.id; });
      showToast("Parts issued and inventory updated.");
      if (updatedJob) serviceJobBillingModal(updatedJob);
    }, { closeOnBackdrop: false });
    const form = document.getElementById("modal-form");
    form.addEventListener("change", function (event) {
      if (event.target.matches('input[name="partCode"]')) selectServicePartByCode(event.target, true);
    });
    form.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && event.target.matches('input[name="partCode"]')) {
        event.preventDefault();
        selectServicePartByCode(event.target, true);
      }
    });
  }

  function serviceCashConfirmationField() {
    return '<div class="form-field full service-cash-confirmation is-hidden" id="service-cash-confirmation"><label class="checkbox-field"><input type="checkbox" name="cashReceived"><span>I confirm the cash was received from the customer.</span></label></div>';
  }

  function updateServiceCashConfirmation(form) {
    if (!form || !form.elements.method) return;
    const amountInput = form.elements.paymentAmount || form.elements.amount;
    if (!amountInput) return;
    const confirmation = form.querySelector("#service-cash-confirmation");
    if (!confirmation) return;
    const required = form.elements.method.value === "Cash" && Number(amountInput.value) > 0;
    confirmation.classList.toggle("is-hidden", !required);
    if (!required) confirmation.querySelector('input[name="cashReceived"]').checked = false;
  }

  function showServiceBankTransferDetails(amount, onConfirm, onCancel) {
    pendingServiceBankTransfer = { onConfirm, onCancel };
    showBankTransferDetails({ mode: "service", amount });
  }

  function finalizeServiceInvoiceModal(job, draft) {
    draft = draft || {};
    const partsTotal = serviceTaxTotals(job, 0).total;
    const initialSummary = serviceTaxTotals(job, Number(job.estimate || 0));
    const initialTotal = initialSummary.total;
    openModal("Create final service bill", job.id + " · parts " + money(partsTotal) + " · job will be marked completed", [
      field("labourTotal", "Final labour / service charge (LKR)", { type: "number", min: 0, max: 100000000, step: 1, value: draft.labourTotal == null ? job.estimate || 0 : draft.labourTotal }),
      '<div class="form-field full" id="service-tax-preview"><span class="form-label">Subtotal before tax · ' + money(initialSummary.subtotal) + '</span><br><span class="form-help">Tax · ' + money(initialSummary.taxTotal) + ' · Total · ' + money(initialSummary.total) + '</span></div>',
      field("paymentAmount", "Paid now (LKR)", { type: "number", min: 0, max: 100000000, step: 1, value: draft.paymentAmount == null ? initialTotal : draft.paymentAmount, help: "Enter 0 for credit or a partial amount for part payment." }),
      field("method", "Payment method", { options: ["Cash", "Bank transfer", "Other"], value: draft.method || "Cash" }),
      serviceCashConfirmationField(),
      field("note", "Payment note", { required: false, full: true, value: draft.note || "" })
    ].join(""), "Create bill", async function (form) {
      const labourTotal = Number(form.get("labourTotal"));
      const paymentAmount = Number(form.get("paymentAmount"));
      const method = form.get("method");
      const note = String(form.get("note") || "").trim();
      const total = serviceTaxTotals(job, labourTotal).total;
      if (!Number.isSafeInteger(labourTotal) || labourTotal < 0 ||
          !Number.isSafeInteger(paymentAmount) || paymentAmount < 0 || paymentAmount > total) {
        showToast("Enter a valid service charge and a payment no greater than the final total.");
        return false;
      }
      if (paymentAmount > 0 && method === "Cash" && form.get("cashReceived") !== "on") {
        showToast("Confirm that the cash was received before creating this bill.");
        return false;
      }
      const savedValues = { labourTotal, paymentAmount, method, note };
      const saveInvoice = async function () {
        const invoice = await serviceRequest("/api/service/jobs/" + encodeURIComponent(job.id) + "/invoice", {
          labourTotal, paymentAmount, method, note
        });
        await refreshServerSnapshot();
        const updatedJob = state.data.jobs.find(function (item) { return item.id === job.id; });
        showToast("Final service bill " + invoice.id + " created.");
        if (updatedJob && updatedJob.invoice) viewServiceInvoiceModal(updatedJob.invoice, updatedJob);
      };
      if (paymentAmount > 0 && method === "Bank transfer") {
        showServiceBankTransferDetails(paymentAmount, saveInvoice, function () {
          finalizeServiceInvoiceModal(job, savedValues);
        });
        return false;
      }
      await saveInvoice();
    }, { closeOnBackdrop: false });
    const form = document.getElementById("modal-form");
    function updateInvoicePreview() {
      updateServiceCashConfirmation(form);
      const paymentInput = form.elements.paymentAmount;
      const previousTotal = Number(paymentInput.max);
      const oldValue = Number(paymentInput.value);
      const labourTotal = Number(form.elements.labourTotal.value);
      if (!Number.isSafeInteger(labourTotal) || labourTotal < 0) return;
      const summary = serviceTaxTotals(job, labourTotal);
      paymentInput.max = String(summary.total);
      if (oldValue === previousTotal) paymentInput.value = String(summary.total);
      else if (oldValue > summary.total) paymentInput.value = String(summary.total);
      document.getElementById("service-tax-preview").innerHTML =
        '<span class="form-label">Subtotal before tax · ' + money(summary.subtotal) + '</span><br><span class="form-help">Tax · ' +
        money(summary.taxTotal) + ' · Total · ' + money(summary.total) + '</span>';
      updateServiceCashConfirmation(form);
    }
    form.addEventListener("input", updateInvoicePreview);
    form.addEventListener("change", updateInvoicePreview);
    updateInvoicePreview();
  }

  function viewServiceInvoiceModal(invoice, job) {
    const lines = invoice.items.map(function (item) {
      return '<div class="job-estimate-line"><span>' + escapeHtml(item.description) + ' × ' + item.quantity +
        ' · ' + money(item.unitPrice) + (item.taxPercent ? ' · ' + item.taxPercent + '% tax' : "") +
        '</span><strong>' + money(Number.isSafeInteger(item.lineTotal) ? item.lineTotal : item.quantity * item.unitPrice) + '</strong></div>';
    }).join("");
    openModal("Final service bill", invoice.id + " · " + (job ? job.customer + " · " + job.registration : invoice.registration), [
      '<div class="job-estimate-lines full">' + (lines || '<div class="empty-state">No bill items.</div>') + '</div>',
      (invoice.taxMode && invoice.taxMode !== "disabled" ? '<div class="job-estimate-heading full"><span>Subtotal before tax</span><strong>' + money(invoice.subtotal) + '</strong></div><div class="job-estimate-heading full"><span>Tax</span><strong>' + money(invoice.taxTotal) + (invoice.taxMode === "inclusive" ? " included" : "") + '</strong></div>' : ""),
      '<div class="job-estimate-heading full"><span>Total</span><strong>' + money(invoice.total) + '</strong></div>',
      '<div class="job-estimate-heading full"><span>Paid</span><strong>' + money(invoice.paidAmount) + '</strong></div>',
      '<div class="job-estimate-heading full"><span>Balance due</span><strong>' + money(invoice.balanceDue) + '</strong></div>',
      '<div class="form-field full"><button type="button" class="button button-secondary" data-action="print-service-invoice" data-id="' + escapeHtml(invoice.id) + '">Print 80mm receipt</button></div>'
    ].join(""), "Done", function () {});
  }

  function addJobModal(existingJob) {
    const editing = Boolean(existingJob);
    const mechanics = ["Unassigned"].concat(MECHANIC_NAMES);
    if (existingJob && existingJob.mechanic && !mechanics.includes(existingJob.mechanic)) mechanics.push(existingJob.mechanic);
    const dueDate = new Date(existingJob ? existingJob.dueAt : Date.now() + day);
    const dueDateValue = dueDate.getFullYear() + "-" + String(dueDate.getMonth() + 1).padStart(2, "0") +
      "-" + String(dueDate.getDate()).padStart(2, "0");
    const concernDraft = jobConcernDraft(existingJob);
    const jobFields = [
      '<fieldset class="job-wizard-step" data-job-step="1" aria-label="Step 1: Customer and vehicle" tabindex="-1"><div class="job-wizard-progress"><span>STEP 1 OF 3</span><strong>Customer &amp; vehicle</strong></div>',
      field("customer", "Customer name", { value: existingJob && existingJob.customer }),
      field("phone", "Phone number", { type: "tel", value: existingJob && existingJob.phone }),
      field("vehicle", "Vehicle make & model", { value: existingJob && existingJob.vehicle }),
      field("registration", "Registration number", { value: existingJob && existingJob.registration }),
      field("odometerKm", "Current odometer (km)", { type: "number", min: 0, max: 2000000, step: 1, value: existingJob ? existingJob.odometerKm : 0 }),
      field("dueDate", "Expected delivery date", { type: "date", value: dueDateValue }),
      '<div class="job-wizard-actions"><span id="job-customer-validation" role="status" aria-live="polite">Enter the customer and vehicle details to continue.</span><button type="button" class="button button-primary" data-job-wizard-action="next">Continue</button></div></fieldset>',
      '<fieldset class="job-wizard-step" data-job-step="2" aria-label="Step 2: Work details" tabindex="-1" hidden disabled><div class="job-wizard-progress"><span>STEP 2 OF 3</span><strong>Mechanic &amp; work</strong></div>',
      field("mechanic", "Assign mechanic", { options: mechanics, value: existingJob && existingJob.mechanic }),
      field("supervisor", "Supervisor", { value: existingJob && existingJob.supervisor || DEFAULT_SUPERVISOR, maxLength: 500 }),
      serviceMenuFields(existingJob),
      field("concern", "Additional customer concern / notes", { textarea: true, full: true, required: false, maxLength: 1000, value: concernDraft.notes, placeholder: "Add details that are not in the service menu." }),
      '<div class="job-wizard-actions"><button type="button" class="button button-secondary" data-job-wizard-action="back">Back</button><span>Select a concern or describe the customer’s concern.</span><button type="button" class="button button-primary" data-job-wizard-action="next">Review job card</button></div></fieldset>',
      '<fieldset class="job-wizard-step" data-job-step="3" aria-label="Step 3: Review job card" tabindex="-1" hidden disabled><div class="job-wizard-progress"><span>STEP 3 OF 3</span><strong>Review &amp; create</strong></div><p class="job-wizard-help">Check the details and estimate. Use Back if anything needs changing.</p><div id="job-wizard-review" class="job-wizard-review"></div><div class="job-wizard-actions"><button type="button" class="button button-secondary" data-job-wizard-action="back">Back to work details</button></div></fieldset>'
    ].join("");
    openModal(editing ? "Edit job card" : "Create job card",
      editing ? "Update the check-in, mechanic, work estimate or delivery date." : "Follow three short steps to check in the vehicle and prepare its estimate.",
      jobFields, editing ? "Save job card" : "Create job card", async function (form) {
      const values = Object.fromEntries(form.entries());
      const selectedItems = [];
      const selectedNames = [];
      const savedItems = new Map((existingJob && existingJob.estimateItems || []).map(function (item) {
        return [item.serviceItemId, item];
      }));
      let estimate = 0;
      for (const checkbox of document.querySelectorAll('#modal-form input[name="serviceItem"]:checked')) {
        const serviceItemId = checkbox.value;
        const item = (state.data.serviceItems || []).find(function (entry) { return entry.id === serviceItemId; });
        if (!item) {
          showToast("A selected service concern is no longer available.");
          return false;
        }
        const savedItem = savedItems.get(serviceItemId);
        const unitPrice = checkbox.dataset.priceOverride == null
          ? item.unitPrice
          : Number(checkbox.dataset.priceOverride);
        selectedNames.push(savedItem ? savedItem.name : item.name);
        if (unitPrice == null) continue;
        const quantity = Number(form.get("quantity-" + serviceItemId));
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
          showToast("Choose valid whole-number quantities for priced service items.");
          return false;
        }
        estimate += unitPrice * quantity;
        if (!Number.isSafeInteger(estimate) || estimate > 100_000_000) {
          showToast("The estimated bill exceeds the allowed amount.");
          return false;
        }
        selectedItems.push({
          serviceItemId: item.id,
          name: savedItem ? savedItem.name : item.name,
          quantity: quantity,
          unitPrice: unitPrice
        });
      }
      if (selectedItems.length > 20) {
        showToast("Choose no more than 20 priced estimate items.");
        return false;
      }
      const customerNotes = String(values.concern || "").trim();
      if (!selectedNames.length && !customerNotes) {
        showToast("Select a concern or enter the customer’s concern.");
        return false;
      }
      const selectedNamesText = selectedNames.join(", ");
      const concern = selectedNames.length && customerNotes
        ? selectedNamesText + " — " + customerNotes
        : selectedNamesText || customerNotes;
      const dueAt = new Date(values.dueDate + "T23:59:59").getTime();
      if (!Number.isSafeInteger(dueAt)) {
        showToast("Choose a valid expected delivery date.");
        return false;
      }
      const jobFields = {
        customer: values.customer.trim(),
        phone: values.phone.trim(),
        vehicle: values.vehicle.trim(),
        registration: values.registration.trim().toUpperCase(),
        odometerKm: Number(values.odometerKm),
        concern: concern,
        mechanic: values.mechanic,
        supervisor: values.supervisor.trim(),
        estimate: estimate,
        estimateItems: selectedItems,
        dueAt: dueAt
      };
      if (editing) {
        if (!window.confirm("Save these job card changes? Select Cancel to continue editing.")) return false;
        try {
          await serviceRequest("/api/service/jobs/" + encodeURIComponent(existingJob.id) + "/edit", jobFields);
        } catch (error) {
          console.error("Could not update service job.", error);
          showToast("Could not update job card: " + error.message);
          return false;
        }
        Object.assign(existingJob, jobFields);
        saveData();
        render();
        showToast("Job card updated.");
        return;
      }
      if (!window.confirm("Create this job card now? Select Cancel to review the details before saving.")) return false;
      const job = Object.assign({
        id: "J-" + Date.now().toString(36).toUpperCase() + "-" + Math.random().toString(36).slice(2, 6).toUpperCase(),
        status: "Pending",
        createdAt: Date.now()
      }, jobFields);
      state.data.jobs.unshift(job);
      state.data.outbox.push(createSyncEvent("job.create", job));
      saveData();
      render();
      showToast("Job card created with an estimated bill of " + money(estimate) + ".");
      syncOutbox();
    }, { closeOnBackdrop: false });
    const form = document.getElementById("modal-form");
    if (form) {
      const steps = Array.from(form.querySelectorAll("[data-job-step]"));
      const submitButton = form.querySelector('button[type="submit"]');
      let currentStep = 1;
      if (submitButton) submitButton.classList.add("is-hidden");
      function validateCustomerVehicleStep() {
        const errors = [];
        const fields = [
          ["customer", "Enter the customer name."],
          ["vehicle", "Enter the vehicle make and model."],
          ["registration", "Enter the vehicle registration number."]
        ];
        fields.forEach(function (entry) {
          const input = form.elements[entry[0]];
          const message = String(input.value || "").trim() ? "" : entry[1];
          input.setCustomValidity(message);
          if (message) errors.push(message);
        });
        const phoneInput = form.elements.phone;
        const normalizedPhone = String(phoneInput.value || "").trim().replace(/[\s().-]/g, "");
        const phoneMessage = /^\+?\d{7,15}$/.test(normalizedPhone)
          ? ""
          : "Enter a valid phone number with 7 to 15 digits.";
        phoneInput.setCustomValidity(phoneMessage);
        if (phoneMessage) errors.push(phoneMessage);

        const odometerInput = form.elements.odometerKm;
        const odometerText = String(odometerInput.value || "").trim();
        const odometer = Number(odometerText);
        const odometerMessage = odometerText && Number.isSafeInteger(odometer) &&
          odometer >= 0 && odometer <= 2000000
          ? ""
          : "Enter an odometer reading from 0 to 2,000,000 km.";
        odometerInput.setCustomValidity(odometerMessage);
        if (odometerMessage) errors.push(odometerMessage);

        const message = form.querySelector("#job-customer-validation");
        if (message) {
          message.textContent = errors[0] || "Details look good. Continue to assign work.";
          message.classList.toggle("job-wizard-error", errors.length > 0);
        }
        return errors.length === 0;
      }
      function setJobStep(stepNumber) {
        currentStep = stepNumber;
        steps.forEach(function (step, index) {
          const active = index === stepNumber - 1;
          step.hidden = !active;
          step.disabled = !active;
        });
        if (submitButton) submitButton.classList.toggle("is-hidden", stepNumber !== 3);
        if (stepNumber === 3) updateJobReview(form);
        const activeStep = steps[stepNumber - 1];
        const firstControl = activeStep.querySelector('input:not(:disabled),select:not(:disabled),textarea:not(:disabled),button[data-job-wizard-action]');
        (firstControl || activeStep).focus();
      }
      function advanceJobStep() {
        if (currentStep === 1 && !validateCustomerVehicleStep()) {
          form.reportValidity();
          return;
        }
        if (!form.reportValidity()) return;
        if (currentStep === 2 &&
            !form.querySelector('input[name="serviceItem"]:checked') &&
            !String(form.elements.concern.value || "").trim()) {
          showToast("Choose a concern or describe the customer’s concern.");
          return;
        }
        setJobStep(Math.min(3, currentStep + 1));
      }
      form.addEventListener("click", function (event) {
        const button = event.target.closest("[data-job-wizard-action]");
        if (!button) return;
        event.preventDefault();
        if (button.dataset.jobWizardAction === "next") advanceJobStep();
        else setJobStep(Math.max(1, currentStep - 1));
      });
      form.addEventListener("submit", function (event) {
        if (currentStep < 3) {
          event.preventDefault();
          event.stopImmediatePropagation();
          advanceJobStep();
          return;
        }
        if (!validateCustomerVehicleStep()) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setJobStep(1);
          form.reportValidity();
          return;
        }
        steps.forEach(function (step) { step.disabled = false; });
      }, true);
      form.addEventListener("change", function (event) {
        const checkbox = event.target.closest('input[name="serviceItem"]');
        if (checkbox) {
          const quantityInput = Array.from(form.querySelectorAll("[data-quantity-for]")).find(function (input) {
            return input.dataset.quantityFor === checkbox.value;
          });
          if (quantityInput) quantityInput.disabled = !checkbox.checked || checkbox.dataset.priceSet !== "true";
        }
        updateJobEstimatePreview(form);
      });
      form.addEventListener("input", function (event) {
        if (currentStep === 1 && event.target.closest('[data-job-step="1"]')) {
          event.target.setCustomValidity("");
          const message = form.querySelector("#job-customer-validation");
          if (message && message.classList.contains("job-wizard-error")) {
            message.textContent = "Enter the customer and vehicle details to continue.";
            message.classList.remove("job-wizard-error");
          }
        }
        updateJobEstimatePreview(form);
      });
    }
  }

  function deleteJobCardModal(job) {
    openModal("Delete job card?", job.id + " · " + job.customer + " · " + job.registration, [
      '<p class="audit-delete-warning">This job will be hidden from active screens, but its record and audit history will be retained. Jobs with issued parts or a final bill cannot be deleted.</p>'
    ].join(""), "Delete job card", async function () {
      try {
        await serviceRequest("/api/service/jobs/" + encodeURIComponent(job.id), undefined, "DELETE");
      } catch (error) {
        console.error("Could not delete service job.", error);
        showToast("Could not delete job card: " + error.message);
        return false;
      }
      state.data.jobs = state.data.jobs.filter(function (item) { return item.id !== job.id; });
      saveData();
      render();
      showToast("Job card deleted. The action is recorded in the audit log.");
    }, { closeOnBackdrop: false });
  }

  function addToCart(product) {
    if (product.stock < 1) {
      showToast("This part is out of stock.");
      return;
    }
    if (Number(product.price) <= 0) {
      showToast("Set a selling price before selling this item.");
      return;
    }
    const existing = state.cart.find(function (line) { return line.id === product.id; });
    if (existing) {
      if (existing.quantity >= product.stock) {
        showToast("Only " + product.stock + " available in stock.");
        return;
      }
      existing.quantity++;
    } else {
      state.cart.push({ id: product.id, name: product.name, price: Number(product.price), quantity: 1 });
    }
    render();
  }

  function updateCart(productId, delta) {
    const line = state.cart.find(function (item) { return item.id === productId; });
    const product = state.data.products.find(function (item) { return item.id === productId; });
    if (!line || !product) return;
    if (delta > 0 && line.quantity >= product.stock) {
      showToast("Only " + product.stock + " available in stock.");
      return;
    }
    line.quantity += delta;
    if (line.quantity <= 0) state.cart = state.cart.filter(function (item) { return item.id !== productId; });
    render();
  }

  function formatBankAccountNumber(accountNumber) {
    const digits = String(accountNumber || "").replace(/\D/g, "");
    const groups = digits.match(/.{1,3}/g);
    return groups ? groups.join(" ") : "";
  }

  async function copyBankAccountNumber() {
    if (!bankTransferDetails.configured || !navigator.clipboard || !navigator.clipboard.writeText) {
      showToast("Account number copy is unavailable. Select the number to copy it.");
      return;
    }
    try {
      await navigator.clipboard.writeText(bankTransferDetails.accountNumber);
      showToast("Bank account number copied.");
    } catch (error) {
      console.error("Could not copy the bank account number.", error);
      showToast("Could not copy the account number. Select the number to copy it.");
    }
  }

  function showBankTransferDetails(options) {
    options = options || {};
    const servicePayment = options.mode === "service";
    const root = document.getElementById("modal-root");
    const amount = servicePayment ? Number(options.amount) : Number(document.getElementById("payment-amount").value);
    const configurationMessage = bankTransferDetails.configured
      ? '<div class="bank-transfer-warning bank-transfer-ready"><strong>Transfer to this account</strong><span>' + (servicePayment ? "Save the service payment only after checking that the transfer was received." : "Confirm the sale only after checking that the transfer was received.") + '</span></div>'
      : '<div class="bank-transfer-warning"><strong>Bank details are not configured</strong><span>Ask the owner to add the bank account details in Railway Variables before accepting a transfer.</span></div>';
    const accountNumber = bankTransferDetails.configured
      ? formatBankAccountNumber(bankTransferDetails.accountNumber)
      : "Not configured";
    const confirmDisabled = bankTransferDetails.configured ? "" : " disabled aria-disabled=\"true\"";
    const closeAction = servicePayment ? "service-bank-transfer-back" : "bank-transfer-request-close";
    const title = servicePayment ? "Bank transfer for service bill" : "Bank transfer details";
    const description = servicePayment ? "Verify the transfer, then confirm to save this service payment." : "Review the account details before completing this sale.";
    const accountAmount = servicePayment
      ? '<div class="bank-transfer-amount"><span>Payment to verify</span><strong>' + money(amount) + '</strong></div>'
      : "";
    const serviceBack = servicePayment ? "Back to service bill" : "Close";
    const confirmLabel = servicePayment ? "Confirm transfer &amp; save payment" : "Confirm sale";
    const confirmAction = servicePayment ? "service-bank-transfer-confirm" : "bank-transfer-confirm-sale";
    root.innerHTML = '<div class="modal-backdrop bank-transfer-backdrop"><section class="modal bank-transfer-modal" role="dialog" aria-modal="true" aria-labelledby="bank-transfer-title" tabindex="-1"><div class="modal-heading"><div><h2 id="bank-transfer-title">' + title + '</h2><p>' + description + '</p></div><button class="close-modal" type="button" data-action="' + closeAction + '" aria-label="' + serviceBack + '">×</button></div>' +
      accountAmount +
      configurationMessage + '<dl class="bank-transfer-details"><div><dt>Bank</dt><dd>' + escapeHtml(bankTransferDetails.bankName || "Not configured") + '</dd></div><div><dt>Account name</dt><dd>' + escapeHtml(bankTransferDetails.accountName || "Not configured") + '</dd></div><div><dt>Branch</dt><dd>' + escapeHtml(bankTransferDetails.branch || "Not configured") + '</dd></div></dl>' +
      '<div class="bank-account-highlight"><div><span>ACCOUNT NUMBER</span><strong>' + escapeHtml(accountNumber) + '</strong></div><button class="button button-secondary" type="button" data-action="copy-bank-account-number"' + (bankTransferDetails.configured ? "" : " disabled") + '>Copy number</button></div>' +
      '<p class="bank-transfer-note">This app does not verify bank payments automatically. Check the bank account before recording money as received.</p>' +
      (amount > 0 ? '<label class="bank-transfer-confirm"><input id="bank-transfer-received" type="checkbox"><span>I have verified that the transfer was received.</span></label>' : "") +
      (servicePayment ? "" : '<div class="bank-transfer-close-confirm is-hidden" id="bank-transfer-close-confirm"><strong>Close without completing this sale?</strong><span>Your current bill will stay open.</span><div><button class="button button-secondary" type="button" data-action="bank-transfer-keep-open">Keep details open</button><button class="button button-secondary" type="button" data-action="bank-transfer-close">Close details</button></div></div>') +
      '<div class="modal-actions"><button class="button button-secondary" type="button" data-action="' + closeAction + '">' + serviceBack + '</button><button class="button button-primary" type="button" data-action="' + confirmAction + '"' + confirmDisabled + '>' + confirmLabel + '</button></div></section></div>';
    root.querySelector(".bank-transfer-modal").focus();
  }

  function checkout(bankTransferConfirmed) {
    if (!state.cart.length) return;
    const taxSummary = cartTaxTotals();
    const paymentAmount = Number(document.getElementById("payment-amount").value);
    if (!Number.isSafeInteger(paymentAmount) || paymentAmount < 0 || paymentAmount > taxSummary.total) {
      showToast("Enter a whole-number payment from zero to the sale total.");
      return;
    }
    for (const line of state.cart) {
      const product = state.data.products.find(function (item) { return item.id === line.id; });
      if (!product || product.stock < line.quantity) {
        showToast("Stock changed for " + (product ? product.name : "a cart item") + ". Review the bill.");
        render();
        return;
      }
      if (Number(product.price) <= 0 || line.price !== Number(product.price)) {
        showToast("Selling price changed for " + product.name + ". Review the bill.");
        render();
        return;
      }
    }
    const customer = state.pendingCustomer || "Walk-in customer";
    const method = document.getElementById("payment-method").value;
    if (method === "Bank transfer" && !bankTransferConfirmed) {
      showBankTransferDetails();
      return;
    }
    const sale = {
      id: "S-" + Date.now().toString(36).toUpperCase() + "-" + Math.random().toString(36).slice(2, 7).toUpperCase(),
      customer: customer,
      total: taxSummary.total,
      subtotal: taxSummary.subtotal,
      taxTotal: taxSummary.taxTotal,
      taxMode: state.taxSettings.mode,
      method: method,
      paid: paymentAmount,
      due: taxSummary.total - paymentAmount,
      date: Date.now(),
      items: cartQuantity()
    };
    const previousData = state.data;
    state.data = structuredCloneSafe(state.data);
    state.data.outbox.push(createSyncEvent("sale", {
        id: sale.id,
        customer: sale.customer,
        total: sale.total,
        taxMode: sale.taxMode,
        method: sale.method,
        paymentAmount: paymentAmount,
        date: sale.date,
        items: state.cart.map(function (line) {
          return { productId: line.id, quantity: line.quantity, price: line.price };
        })
      }));
    state.cart.forEach(function (line) {
      const product = state.data.products.find(function (item) { return item.id === line.id; });
      product.stock -= line.quantity;
    });
    state.data.sales.unshift(sale);
    if (!saveData()) {
      state.data = previousData;
      render();
      return;
    }
    state.cart = [];
    delete state.pendingCustomer;
    state.view = "dashboard";
    render();
    showToast("Sale " + sale.id + " completed · paid " + money(paymentAmount) + " · due " + money(sale.due) + ".");
    syncOutbox();
  }

  function exportInventory() {
    const rows = [["SKU", "Barcode", "Part", "Category", "Rack", "Stock", "Minimum", "Cost", "Price", "Tax code", "Tax percent"]].concat(state.data.products.map(function (product) {
      return [product.sku, product.barcode, product.name, product.category, product.rack, product.stock, product.minStock, product.cost, product.price, product.taxCode || "", product.taxPercent || 0];
    }));
    const csv = rows.map(function (row) { return row.map(function (value) { return '"' + String(value).replace(/"/g, '""') + '"'; }).join(","); }).join("\r\n");
    saveFileFromBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), "torquedesk-inventory.csv");
  }

  function handleAction(action, target) {
    const id = target.dataset.id;
    if (location.protocol !== "file:" && !state.currentUser && action !== "close-modal" && action !== "close-scanner") {
      showSignIn();
      return;
    }
    const permissions = {
      "add-product": ["owner", "storekeeper"],
      "edit-price": ["owner", "storekeeper"],
      "tax-settings": ["owner"],
      "edit-product-tax": ["owner"],
      "toggle-inventory-setup": ["owner", "storekeeper"],
      "edit-barcode": ["owner", "storekeeper"],
      "barcode-labels": ["owner", "storekeeper"],
      "scan-barcode-for-product": ["owner", "storekeeper"],
      "scan-barcode-for-new-product": ["owner", "storekeeper"],
      "adjust-stock": ["owner", "storekeeper"],
      "add-job": ["owner", "supervisor"],
      "manage-service-items": ["owner", "supervisor"],
      "edit-job-card": ["owner", "supervisor"],
      "delete-job-card": ["owner", "supervisor"],
      "refresh-audit-log": ["owner"],
      "clear-audit-filters": ["owner"],
      "service-job-billing": ["owner", "supervisor"],
      "add-service-part-line": ["owner", "supervisor"],
      "remove-service-part-line": ["owner", "supervisor"],
      "scan-service-part-code": ["owner", "supervisor"],
      "save-service-job-mechanic": ["owner", "supervisor"],
      "create-service-invoice": ["owner", "supervisor"],
      "view-service-invoice": ["owner", "supervisor"],
      "print-service-job-card": ["owner", "supervisor", "mechanic"],
      "print-service-invoice": ["owner", "cashier", "supervisor"],
      "collect-service-payment": ["owner", "cashier"],
      "advance-job": ["owner", "supervisor", "mechanic"],
      "add-to-cart": ["owner", "cashier"],
      "camera-scan": ["owner", "cashier"],
      "cart-qty": ["owner", "cashier"],
      "checkout": ["owner", "cashier"],
      "customer-name": ["owner", "cashier"],
      "export-inventory": ["owner", "storekeeper"],
      "resolve-stock-conflict": ["owner", "storekeeper"],
      "add-user": ["owner"],
      "change-own-password": ["owner"],
      "add-supplier": ["owner", "storekeeper"],
      "edit-supplier-lead-time": ["owner", "storekeeper"],
      "create-purchase-order": ["owner", "storekeeper"],
      "create-reorder-draft": ["owner", "storekeeper"],
      "add-low-stock-to-purchasing": ["owner", "storekeeper"],
      "remove-grn-queue-item": ["owner", "storekeeper"],
      "print-low-stock-order-list": ["owner", "storekeeper"],
      "approve-reorder-purchase-order": ["owner"],
      "discard-reorder-purchase-order": ["owner"],
      "add-purchase-order-line": ["owner", "storekeeper"],
      "remove-purchase-order-line": ["owner", "storekeeper"],
      "print-purchase-order": ["owner", "storekeeper"],
      "receive-purchase-order": ["owner", "storekeeper"],
      "pay-supplier": ["owner", "storekeeper"],
      "return-purchase-order": ["owner", "storekeeper"],
      "close-cash-day": ["owner", "cashier"],
      "clear-billing-search": ["owner", "cashier"],
      "collect-sale-payment": ["owner", "cashier"],
      "return-sale": ["owner", "cashier"],
      "print-sale-receipt": ["owner", "cashier"],
      "search-service": ["owner", "supervisor"],
      "clear-service-search": ["owner", "supervisor"],
      "download-customer-vehicle-template": ["owner"],
      "choose-customer-vehicle-import": ["owner"],
      "create-service-claim": ["owner", "supervisor"],
      "update-service-claim": ["owner", "supervisor"],
      "create-service-reminder": ["owner", "supervisor"],
      "complete-service-reminder": ["owner", "supervisor"],
      "job-photos": ["owner", "supervisor", "mechanic"],
      "download-job-photo": ["owner", "supervisor", "mechanic"],
      "run-report": ["owner"],
      "run-backup-recovery-test": ["owner"]
    };
    if (state.currentUser && permissions[action] && !permissions[action].includes(state.currentUser.role)) {
      showToast("Your account does not have permission for this action.");
      return;
    }
    if (action === "sync-control") {
      if (!navigator.onLine) {
        showToast("Offline. Changes are saved on this device and will sync when online.");
      } else if (!localStorage.getItem("torquedesk-token")) showSignIn();
      else syncOutbox();
      return;
    }
    if (action === "toggle-inventory-setup") {
      state.inventoryNeedsSetupOnly = !state.inventoryNeedsSetupOnly;
      render();
      return;
    }
    if (action === "sign-out") { signOut(); return; }
    if (action === "open-pos") {
      state.view = "pos";
      render();
      focusPosSearch();
      return;
    }
    if (action === "manage-service-items") { manageServiceItems(); return; }
    if (action === "edit-job-card") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job && !job.invoice) addJobModal(job);
      return;
    }
    if (action === "delete-job-card") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (!job || job.invoice || (job.issuedParts || []).length) {
        showToast("Only jobs without issued parts or a final bill can be deleted.");
        return;
      }
      deleteJobCardModal(job);
      return;
    }
    if (action === "refresh-audit-log") { loadAuditLog(); return; }
    if (action === "clear-audit-filters") {
      state.auditSearch = "";
      state.auditFrom = "";
      state.auditTo = "";
      loadAuditLog();
      return;
    }
    if (action === "view-job-estimate") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job) viewJobEstimateModal(job);
      return;
    }
    if (action === "service-job-billing") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job) serviceJobBillingModal(job);
      return;
    }
    if (action === "save-service-job-mechanic") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      const form = document.getElementById("modal-form");
      if (!job || !form || job.status !== "In Progress" || job.invoice) {
        showToast("Mechanic assignment can only be changed while the job is in progress and not yet invoiced.");
        return;
      }
      const mechanic = String(form.elements.mechanic.value || "").trim();
      if (!["Unassigned"].concat(MECHANIC_NAMES).includes(mechanic)) {
        showToast("Choose a valid mechanic.");
        return;
      }
      if (mechanic === job.mechanic) {
        showToast("That mechanic is already assigned.");
        return;
      }
      const partDrafts = collectServicePartDrafts(form);
      const previousMechanic = job.mechanic;
      const event = createSyncEvent("job.mechanic", { id: job.id, mechanic });
      job.mechanic = mechanic;
      state.data.outbox.push(event);
      if (!saveData()) {
        job.mechanic = previousMechanic;
        state.data.outbox.pop();
        return;
      }
      render();
      serviceJobBillingModal(job, partDrafts);
      showToast("Assigned mechanic updated to " + mechanic + ".");
      syncOutbox();
      return;
    }
    if (action === "create-service-invoice") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job) finalizeServiceInvoiceModal(job);
      return;
    }
    if (action === "view-service-invoice") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job && job.invoice) viewServiceInvoiceModal(job.invoice, job);
      return;
    }
    if (action === "print-service-job-card") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job) printServiceJobCard(job);
      return;
    }
    if (action === "print-service-invoice") {
      const invoice = (state.billing && state.billing.serviceInvoices || []).find(function (item) { return item.id === id; });
      if (invoice) {
        printServiceInvoice(invoice);
      } else {
        const job = state.data.jobs.find(function (item) { return item.invoice && item.invoice.id === id; });
        if (job) printServiceInvoice({ ...job.invoice, customer: job.customer, registration: job.registration });
      }
      return;
    }
    if (action === "collect-service-payment") {
      const invoice = state.billing && state.billing.serviceInvoices.find(function (item) { return item.id === id; });
      if (invoice) collectServiceInvoicePaymentModal(invoice);
      return;
    }
    if (action === "add-service-part-line") {
      const lines = document.getElementById("service-part-lines");
      if (lines) lines.insertAdjacentHTML("beforeend", servicePartIssueRowHtml(null, id));
      return;
    }
    if (action === "scan-service-part-code") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      const form = document.getElementById("modal-form");
      const line = target.closest(".service-part-line");
      if (!job || !form || !line) return;
      const lines = Array.from(form.querySelectorAll(".service-part-line"));
      const partDrafts = collectServicePartDrafts(form);
      const lineIndex = lines.indexOf(line);
      startBarcodeScanner(function (code) {
        const product = findServicePartByCode(code);
        partDrafts[lineIndex].code = code;
        partDrafts[lineIndex].productId = product ? product.id : "";
        serviceJobBillingModal(job, partDrafts);
        if (product) showToast("Selected " + product.name + ".");
      }, function () {
        serviceJobBillingModal(job, partDrafts);
      });
      return;
    }
    if (action === "remove-service-part-line") {
      const lines = document.getElementById("service-part-lines");
      if (lines && lines.children.length > 1) target.closest(".service-part-line").remove();
      return;
    }
    if (action === "add-user") { addUserModal(); return; }
    if (action === "change-own-password") { changeOwnPasswordModal(); return; }
    if (action === "add-supplier") { addSupplierModal(); return; }
    if (action === "edit-supplier-lead-time") {
      const supplier = state.purchasing && state.purchasing.suppliers.find(function (item) { return item.id === id; });
      if (supplier) editSupplierLeadTimeModal(supplier);
      return;
    }
    if (action === "create-purchase-order") { createPurchaseOrderModal(); return; }
    if (action === "create-reorder-draft") { createReorderDraftModal(id); return; }
    if (action === "add-low-stock-to-purchasing") { addLowStockToPurchasing(id); return; }
    if (action === "print-low-stock-order-list") { printLowStockOrderList(); return; }
    if (action === "remove-grn-queue-item") {
      purchasingRequest("/api/purchasing/reorder-queue/" + encodeURIComponent(id), undefined, "DELETE")
        .then(async function () {
          await loadPurchasing();
          showToast("Part removed from the client order list.");
        })
        .catch(function (error) {
          console.error("Could not remove part from client order list.", error);
          showToast("Could not remove part: " + error.message);
        });
      return;
    }
    if (action === "approve-reorder-purchase-order") {
      const order = state.purchasing && state.purchasing.orders.find(function (item) { return item.id === id; });
      if (order && order.isDraft) approveReorderPurchaseOrderModal(order);
      return;
    }
    if (action === "discard-reorder-purchase-order") {
      const order = state.purchasing && state.purchasing.orders.find(function (item) { return item.id === id; });
      if (order && order.isDraft) discardReorderPurchaseOrderModal(order);
      return;
    }
    if (action === "add-purchase-order-line") {
      const lines = document.getElementById("purchase-order-lines");
      if (lines) lines.insertAdjacentHTML("beforeend", purchaseOrderLineHtml());
      return;
    }
    if (action === "remove-purchase-order-line") {
      const lines = document.getElementById("purchase-order-lines");
      if (lines && lines.children.length > 1) target.closest(".purchase-line").remove();
      return;
    }
    if (action === "print-purchase-order") {
      const order = state.purchasing && state.purchasing.orders.find(function (item) { return item.id === id; });
      if (order) printPurchaseOrder(order);
      return;
    }
    if (action === "receive-purchase-order") {
      const order = state.purchasing && state.purchasing.orders.find(function (item) { return item.id === id; });
      if (order) receivePurchaseOrderModal(order);
      return;
    }
    if (action === "pay-supplier") {
      const supplier = state.purchasing && state.purchasing.suppliers.find(function (item) { return item.id === id; });
      if (supplier) paySupplierModal(supplier);
      return;
    }
    if (action === "return-purchase-order") {
      const order = state.purchasing && state.purchasing.orders.find(function (item) { return item.id === id; });
      if (order) returnPurchaseOrderModal(order);
      return;
    }
    if (action === "close-cash-day") { if (state.billing && !state.billing.closing) closeCashModal(); return; }
    if (action === "clear-billing-search") { loadBilling(""); return; }
    if (action === "collect-sale-payment") {
      const sale = state.billing && state.billing.sales.find(function (item) { return item.id === id; });
      if (sale) collectPaymentModal(sale);
      return;
    }
    if (action === "return-sale") {
      const sale = state.billing && state.billing.sales.find(function (item) { return item.id === id; });
      if (sale) returnSaleModal(sale);
      return;
    }
    if (action === "print-sale-receipt") {
      const sale = state.billing && state.billing.sales.find(function (item) { return item.id === id; });
      if (sale) printSaleReceipt(sale);
      return;
    }
    if (action === "search-service") { loadService(document.getElementById("service-search").value); return; }
    if (action === "download-customer-vehicle-template") { downloadCustomerVehicleTemplate(); return; }
    if (action === "choose-customer-vehicle-import") {
      const fileInput = document.getElementById("vehicle-import-file");
      if (fileInput) fileInput.click();
      return;
    }
    if (action === "clear-service-search") {
      state.serviceSearch = "";
      loadService("");
      return;
    }
    if (action === "download-job-photo") {
      const match = String(target.getAttribute("href") || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        showToast("This photo could not be downloaded.");
        return;
      }
      const downloadName = target.getAttribute("download") || "vehicle-photo.jpg";
      const nativeBridge = window.TorqueDeskAndroid;
      if (nativeBridge && typeof nativeBridge.saveBase64File === "function") {
        try {
          nativeBridge.saveBase64File(downloadName, match[1], match[2]);
        } catch (error) {
          console.error("Android file save dialog could not be opened.", error);
          showToast("Could not open the Android save dialog: " + error.message);
        }
        return;
      }
      const binary = atob(match[2]);
      const bytes = Uint8Array.from(binary, function (character) { return character.charCodeAt(0); });
      const objectUrl = URL.createObjectURL(new Blob([bytes], { type: match[1] }));
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = downloadName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
      return;
    }
    if (action === "create-service-claim" || action === "create-service-reminder" || action === "job-photos") {
      const job = state.data.jobs.find(function (item) { return item.id === id; }) ||
        (state.service && state.service.jobs.find(function (item) { return item.id === id; }));
      if (!job) { showToast("Service job was not found."); return; }
      if (action === "create-service-claim") createServiceClaimModal(job);
      else if (action === "create-service-reminder") createServiceReminderModal(job);
      else jobPhotosModal(job);
      return;
    }
    if (action === "update-service-claim") {
      const claim = state.service && state.service.claims.find(function (item) { return item.id === id; });
      if (claim) updateServiceClaimModal(claim);
      return;
    }
    if (action === "complete-service-reminder") {
      serviceRequest("/api/service/reminders/" + encodeURIComponent(id) + "/status", { status: "Completed" })
        .then(function () { return loadService(state.serviceSearch); })
        .then(function () { showToast("Reminder marked handled."); })
        .catch(function (error) { console.error("Could not update service reminder.", error); showToast(error.message); });
      return;
    }
    if (action === "run-report") {
      loadReports(document.getElementById("report-from").value, document.getElementById("report-to").value);
      return;
    }
    if (action === "run-backup-recovery-test") { runBackupRecoveryTest(); return; }
    if (action === "add-product") { addProductModal(); return; }
    if (action === "edit-price") { const product = state.data.products.find(function (item) { return item.id === id; }); if (product) editPriceModal(product); return; }
    if (action === "tax-settings") { taxSettingsModal(); return; }
    if (action === "edit-product-tax") { const product = state.data.products.find(function (item) { return item.id === id; }); if (product) editProductTaxModal(product); return; }
    if (action === "edit-barcode") { const product = state.data.products.find(function (item) { return item.id === id; }); if (product) editBarcodeModal(product); return; }
    if (action === "barcode-labels") { barcodeLabelsModal(); return; }
    if (action === "scan-barcode-for-product") {
      const product = state.data.products.find(function (item) { return item.id === id; });
      if (product) startBarcodeScanner(function (code) { editBarcodeModal(product, code); });
      return;
    }
    if (action === "scan-barcode-for-new-product") {
      const form = document.getElementById("modal-form");
      const values = form ? Object.fromEntries(new FormData(form).entries()) : {};
      startBarcodeScanner(function (code) {
        addProductModal(Object.assign({}, values, { sku: values.sku.trim() || code, barcode: code }));
        showToast("Barcode scanned. Check it and save the part.");
      }, function () {
        addProductModal(values);
      });
      return;
    }
    if (action === "camera-scan") { startBarcodeScanner(addScannedPart); return; }
    if (action === "add-job") { addJobModal(); return; }
    if (action === "export-inventory") { exportInventory(); return; }
    if (action === "bank-transfer-request-close") {
      const confirmation = document.getElementById("bank-transfer-close-confirm");
      confirmation.classList.remove("is-hidden");
      confirmation.querySelector('[data-action="bank-transfer-keep-open"]').focus();
      return;
    }
    if (action === "bank-transfer-keep-open") {
      document.getElementById("bank-transfer-close-confirm").classList.add("is-hidden");
      return;
    }
    if (action === "bank-transfer-close") {
      document.getElementById("modal-root").innerHTML = "";
      return;
    }
    if (action === "service-bank-transfer-back") {
      const pending = pendingServiceBankTransfer;
      pendingServiceBankTransfer = null;
      if (pending) pending.onCancel();
      else document.getElementById("modal-root").innerHTML = "";
      return;
    }
    if (action === "copy-bank-account-number") {
      copyBankAccountNumber();
      return;
    }
    if (action === "service-bank-transfer-confirm") {
      if (!bankTransferDetails.configured) {
        showToast("Bank details are not configured. Ask the owner.");
        return;
      }
      const received = document.getElementById("bank-transfer-received");
      if (!received || !received.checked) {
        showToast("Verify that the bank transfer was received before saving this payment.");
        return;
      }
      const pending = pendingServiceBankTransfer;
      if (!pending) {
        showToast("The service payment form has expired. Reopen it and try again.");
        document.getElementById("modal-root").innerHTML = "";
        return;
      }
      const bankModal = target.closest(".bank-transfer-modal");
      target.disabled = true;
      Promise.resolve().then(function () { return pending.onConfirm(); }).then(function () {
        if (pendingServiceBankTransfer === pending) pendingServiceBankTransfer = null;
        if (bankModal && bankModal.isConnected) document.getElementById("modal-root").innerHTML = "";
      }).catch(function (error) {
        console.error("Could not save the verified service bank transfer.", error);
        showToast("Could not save the service payment. " + error.message);
        target.disabled = false;
      });
      return;
    }
    if (action === "bank-transfer-confirm-sale") {
      if (!bankTransferDetails.configured) {
        showToast("Bank details are not configured. Ask the owner.");
        return;
      }
      const received = document.getElementById("bank-transfer-received");
      if (received && !received.checked) {
        showToast("Verify that the bank transfer was received before completing the sale.");
        return;
      }
      document.getElementById("modal-root").innerHTML = "";
      checkout(true);
      return;
    }
    if (action === "close-modal" || action === "close-scanner") {
      stopBarcodeScanner();
      document.getElementById("modal-root").innerHTML = "";
      return;
    }
    if (action === "add-to-cart") { const product = state.data.products.find(function (item) { return item.id === id; }); if (product) addToCart(product); return; }
    if (action === "cart-qty") { updateCart(id, Number(target.dataset.change)); return; }
    if (action === "checkout") { checkout(); return; }
    if (action === "adjust-stock") { const product = state.data.products.find(function (item) { return item.id === id; }); if (product) adjustStockModal(product); return; }
    if (action === "resolve-stock-conflict") {
      const conflict = state.data.conflicts.find(function (item) { return Number(item.id) === Number(id); });
      if (conflict) resolveStockConflictModal(conflict);
      return;
    }
    if (action === "advance-job") {
      const job = state.data.jobs.find(function (item) { return item.id === id; });
      if (job) {
        if (job.status !== "Pending") {
          showToast("A job is completed only when its final bill is created.");
          return;
        }
        if (state.currentUser && state.currentUser.role === "mechanic" &&
            job.mechanic.toLowerCase() !== state.currentUser.displayName.toLowerCase()) {
          showToast("Mechanics can update only their assigned jobs.");
          return;
        }
        job.status = "In Progress";
        state.data.outbox.push(createSyncEvent("job.status", { id: job.id, status: job.status }));
        saveData();
        render();
        showToast(job.id + " marked " + job.status.toLowerCase() + ".");
        syncOutbox();
      }
      return;
    }
    if (action === "customer-name") {
      openModal("Add customer", "Attach a customer name to this sale.", [field("customer", "Customer name", { placeholder: "Customer name" })].join(""), "Save customer", function (form) {
        state.pendingCustomer = form.get("customer").trim();
        render();
        showToast("Customer added to current bill.");
      });
    }
  }

  document.addEventListener("click", function (event) {
    const viewButton = event.target.closest("[data-view]");
    if (viewButton) {
      if (location.protocol !== "file:" && !state.currentUser) {
        showSignIn();
        return;
      }
      state.view = viewButton.dataset.view;
      document.getElementById("sidebar").classList.remove("open");
      render();
      if (state.view === "pos") focusPosSearch();
      if (state.view === "users") loadUsers();
      if (state.view === "purchasing") loadPurchasing();
      if (state.view === "billing") loadBilling();
      if (state.view === "service") loadService();
      if (state.view === "audit-log") loadAuditLog();
      if (state.view === "reports") {
        loadReports();
        loadBackupRuns();
      }
      return;
    }
    const actionButton = event.target.closest("[data-action]");
    if (actionButton) {
      if (actionButton.dataset.action === "download-job-photo") event.preventDefault();
      handleAction(actionButton.dataset.action, actionButton);
    }
  });

  document.addEventListener("submit", function (event) {
    if (event.target.id === "audit-log-filter") {
      event.preventDefault();
      const form = event.target;
      state.auditSearch = String(form.elements.search.value || "").trim();
      state.auditFrom = form.elements.from.value;
      state.auditTo = form.elements.to.value;
      loadAuditLog();
      return;
    }
    if (event.target.id === "billing-search-form") {
      event.preventDefault();
      const input = document.getElementById("billing-search");
      loadBilling(input ? input.value : "");
    }
  });

  function startHolidaySnow() {
    if (new Date().getMonth() !== 11) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;
    canvas.className = "holiday-snow-canvas";
    canvas.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let width = 0;
    let height = 0;
    let pixelRatio = 1;
    let particles = [];
    let lastFrame = 0;
    let frameId = 0;

    function createParticle(y, now) {
      return {
        x: Math.random() * width,
        y: y == null ? Math.random() * height : y,
        radius: 1.2 + Math.random() * 2.2,
        speed: 30 + Math.random() * 60,
        drift: (Math.random() - 0.5) * 14,
        sway: 5 + Math.random() * 20,
        phase: Math.random() * Math.PI * 2,
        phaseSpeed: 0.5 + Math.random() * 1.4,
        opacity: 0.5 + Math.random() * 0.45,
        nextGust: now + 500 + Math.random() * 3500,
        gustEnd: 0,
        gustSpeed: 0
      };
    }

    function paint(timestamp) {
      frameId = 0;
      const now = Number.isFinite(timestamp) ? timestamp : performance.now();
      const elapsed = lastFrame ? Math.min((now - lastFrame) / 1000, 0.05) : 0;
      lastFrame = now;

      if (!reducedMotion.matches && !document.hidden) {
        particles.forEach(function (particle, index) {
          if (now >= particle.nextGust) {
            particle.gustSpeed = (Math.random() - 0.5) * 100;
            particle.gustEnd = now + 500 + Math.random() * 1300;
            particle.nextGust = now + 1600 + Math.random() * 4200;
          }
          const gust = now < particle.gustEnd ? particle.gustSpeed : 0;
          particle.phase += particle.phaseSpeed * elapsed;
          particle.x += (particle.drift + gust + Math.sin(particle.phase) * particle.sway) * elapsed;
          particle.y += particle.speed * elapsed;
          if (particle.x < -particle.radius) particle.x = width + particle.radius;
          if (particle.x > width + particle.radius) particle.x = -particle.radius;
          if (particle.y > height + particle.radius) {
            particles[index] = createParticle(-Math.random() * height * 0.2 - particle.radius, now);
          }
        });
      }

      context.clearRect(0, 0, width, height);
      particles.forEach(function (particle) {
        context.globalAlpha = particle.opacity;
        context.fillStyle = "#d7e8fb";
        context.shadowColor = "#91aac8";
        context.shadowBlur = particle.radius * 2;
        context.beginPath();
        context.arc(particle.x, particle.y, particle.radius, 0, Math.PI * 2);
        context.fill();
      });
      context.globalAlpha = 1;
      context.shadowBlur = 0;

      if (!reducedMotion.matches && !document.hidden) frameId = window.requestAnimationFrame(paint);
    }

    function resize() {
      width = window.innerWidth;
      height = window.innerHeight;
      pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      const count = Math.min(130, Math.max(60, Math.round(width / 12)));
      const now = performance.now();
      particles = Array.from({ length: count }, function () { return createParticle(null, now); });
      lastFrame = 0;
      if (reducedMotion.matches || document.hidden) paint(now);
    }

    function schedule() {
      if (!frameId && !reducedMotion.matches && !document.hidden) {
        frameId = window.requestAnimationFrame(paint);
      }
    }

    window.addEventListener("resize", resize);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        if (frameId) window.cancelAnimationFrame(frameId);
        frameId = 0;
        lastFrame = 0;
      } else if (reducedMotion.matches) {
        paint(performance.now());
      } else {
        schedule();
      }
    });
    reducedMotion.addEventListener("change", function () {
      if (reducedMotion.matches) {
        if (frameId) window.cancelAnimationFrame(frameId);
        frameId = 0;
        paint(performance.now());
      } else {
        schedule();
      }
    });
    resize();
    schedule();
  }

  document.addEventListener("input", function (event) {
    if (event.target.id === "inventory-search") {
      const cursor = event.target.selectionStart;
      state.inventorySearch = event.target.value;
      render();
      const input = document.getElementById("inventory-search");
      input.focus();
      input.setSelectionRange(cursor, cursor);
    }
    if (event.target.id === "pos-search") {
      const cursor = event.target.selectionStart;
      state.posSearch = event.target.value;
      const scannedProduct = findProductByCode(state.posSearch);
      if (scannedProduct && scannedProduct.stock > 0) {
        state.posSearch = "";
        addToCart(scannedProduct);
        focusPosSearch();
      } else {
        render();
        const input = document.getElementById("pos-search");
        input.focus();
        input.setSelectionRange(cursor, cursor);
      }
    }
  });

  document.addEventListener("change", function (event) {
    if (event.target.id === "vehicle-import-file") {
      importCustomerVehicleCsv(event.target);
      return;
    }
    if (event.target.id === "inventory-category") {
      state.inventoryCategory = event.target.value;
      render();
    }
    if (event.target.id === "pos-category") {
      state.posCategory = event.target.value;
      render();
      const category = document.getElementById("pos-category");
      if (category) category.focus();
    }
    if (event.target.id === "job-filter") {
      state.jobFilter = event.target.value;
      render();
    }
  });

  document.getElementById("mobile-menu").addEventListener("click", function () {
    document.getElementById("sidebar").classList.toggle("open");
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      if (document.querySelector(".bank-transfer-modal")) {
        event.preventDefault();
        return;
      }
      stopBarcodeScanner();
      document.getElementById("modal-root").innerHTML = "";
    }
  });

  startHolidaySnow();
  render();
  window.addEventListener("online", syncOutbox);
  window.addEventListener("offline", updateSyncStatus);
  window.addEventListener("pagehide", stopBarcodeScanner);
  restoreSession();
}());
