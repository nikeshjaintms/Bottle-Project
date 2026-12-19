const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const app = express();

// ==========================================
// GLOBAL API REQUEST MONITORING
// ==========================================

app.use((req, res, next) => {
  const startTime = Date.now();
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  console.log(
    `[API START] ID: ${requestId} | ${req.method} ${req.originalUrl} | IP: ${req.ip}`
  );

  // Detect client aborting the incoming request
  req.on("aborted", () => {
    console.error(
      `[API ABORTED] ID: ${requestId} | ${req.method} ${req.originalUrl} | Time: ${Date.now() - startTime}ms`
    );
  });

  // Detect connection closing before response finishes
  res.on("close", () => {
    if (!res.writableFinished) {
      console.error(
        `[API DISCONNECTED] ID: ${requestId} | ${req.method} ${req.originalUrl} | Time: ${Date.now() - startTime}ms`
      );
    }
  });

  // Detect completed responses
  res.on("finish", () => {
    console.log(
      `[API COMPLETED] ID: ${requestId} | ${req.method} ${req.originalUrl} | Status: ${res.statusCode} | Time: ${Date.now() - startTime}ms`
    );
  });

  next();
});

// Add all your allowed domains in this array
const allowedOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://[::1]:5173",
  "http://localhost:5175",
  "http://127.0.0.1:5175",
  "https://erp.shayonaglass.com",
  "https://application.shayonaglass.com",
  // Add more domains here anytime you need
];

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (Postman, mobile apps, server-to-server) or localhost dev ports
    if (!origin || allowedOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true
}));

app.use(cookieParser());

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

const { initRequestCache } = require('./middleware/cache.middleware');
app.use(initRequestCache);

// ==========================================
// CACHE INVALIDATION ON WRITE REQUESTS
// ==========================================
const { invalidateMasterCache, invalidateStockCache } = require('./utils/erpCache');
const { invalidateAllPaginationMeta } = require('./utils/paginationMeta');

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        const p = req.originalUrl || req.path || '';

        // Master data caches
        if (p.startsWith('/api/bottle-per-box')) invalidateMasterCache(['bottlePerBox:all', 'bottlePerBox:index', 'bottleConnections:all', 'bottleGroups:all']);
        else if (p.startsWith('/api/bottle-connections')) invalidateMasterCache('bottleConnections:all');
        else if (p.startsWith('/api/bottle-group')) invalidateMasterCache('bottleGroups:all');
        else if (p.startsWith('/api/company')) invalidateMasterCache(['companies:all', 'companies:full']);
        else if (p.startsWith('/api/brand')) invalidateMasterCache('brands:all');
        else if (p.startsWith('/api/variant')) invalidateMasterCache('variants:all');

        // Pagination meta cache
        if (
          p.startsWith('/api/bottle-per-box') ||
          p.startsWith('/api/bottle-connections') ||
          p.startsWith('/api/bottle-group') ||
          p.startsWith('/api/company') ||
          p.startsWith('/api/brand') ||
          p.startsWith('/api/variant')
        ) {
          invalidateAllPaginationMeta().catch(() => {});
        }

        // Stock cache
        if (
          p.startsWith('/api/incoming') ||
          p.startsWith('/api/shreno-incoming') ||
          p.startsWith('/api/lacquer-plan') ||
          p.startsWith('/api/printing-plan') ||
          p.startsWith('/api/production') ||
          p.startsWith('/api/coating-production') ||
          p.startsWith('/api/ready-to-dispatch') ||
          p.startsWith('/api/dispatch') ||
          p.startsWith('/api/delivery-challan') ||
          p.startsWith('/api/bottle-group') ||
          p.startsWith('/api/variant') ||
          p.startsWith('/api/shayona-use') ||
          p.startsWith('/api/summary-stock-entry') ||
          p.startsWith('/api/bottle-spec') ||
          p.startsWith('/api/formula') ||
          p.startsWith('/api/sg-label') ||
          p.startsWith('/api/stock-entry') ||
          p.startsWith('/api/raw-material')
        ) {
          invalidateStockCache();
        }
      }
    });
  }
  next();
});

const compression = require("compression");
app.use(compression());

app.use("/uploads", express.static("uploads"));

app.use("/api/auth", require("./routes/auth.routes"));
app.use("/api/users", require("./routes/user.routes"));
app.use("/api/company", require("./routes/company.routes"));
app.use("/api/company-address", require("./routes/companyAddress.routes"));
app.use("/api/brand", require("./routes/brand.routes"));
app.use("/api/variant", require("./routes/variant.routes"));
app.use("/api/bottle-spec", require("./routes/bottlespecs.routes"));
app.use("/api/bottle-specs", require("./routes/bottlespecs.routes"));
app.use("/api/production", require("./routes/production.routes"));
app.use("/api/coating-production", require("./routes/coatingProduction.routes"));
app.use("/api/roles", require("./routes/role.routes"));
app.use("/api/permissions", require("./routes/permission.routes"));
app.use("/api/vision", require("./routes/vision.routes"));
app.use("/api/printing-type", require("./routes/printingType.routes"));
app.use("/api/printing-color", require("./routes/printingColor.routes"));
app.use("/api/coating-type", require("./routes/coatingType.routes"));
app.use("/api/text-color", require("./routes/textcolor.routes"));
app.use("/api/operator", require("./routes/operator.routes"));
app.use("/api/shift", require("./routes/shift.routes"));
app.use("/api/formula", require("./routes/formula.routes"));
app.use("/api/raw-material", require("./routes/rawMaterial.routes"));
app.use("/api/sg-label", require("./routes/sgLabel.routes"));
app.use("/api/sg-label-2", require("./routes/sgLabelTwoRoutes"));
app.use("/api/stock-entry", require("./routes/stockEntry.routes"));
app.use("/api/invoice-vision", require("./routes/invoiceVision.routes"));
app.use("/api/challan-vision", require("./routes/challanVision.routes"));
app.use("/api/shreno-vision", require("./routes/shrenoVision.routes"));
app.use("/api/unit", require("./routes/unit.routes"));
app.use("/api/incoming", require("./routes/incoming.routes"));
app.use("/api/bottle-per-box", require("./routes/bottlePerBox.routes"));
app.use("/api/bottle-group", require("./routes/bottleGroup.routes"));
app.use("/api/bottle-groups", require("./routes/bottleGroup.routes"));
app.use("/api/bottle-connections", require("./routes/bottleConnection.routes"));
app.use("/api/item-type", require("./routes/itemType.routes"));
app.use("/api/lacquer-plan", require("./routes/lacquerPlan.routes"));
app.use("/api/printing-plan", require("./routes/printingPlan.routes"));
app.use("/api/shreno-incoming", require("./routes/shrenoIncoming.routes"));
app.use("/api/dispatch", require("./routes/dispatch.routes"));
app.use("/api/delivery-challan", require("./routes/deliveryChallan.routes"));
app.use("/api/delivery-challans", require("./routes/deliveryChallan.routes"));
app.use("/api/ready-to-dispatch", require("./routes/readyToDispatch.routes"));
app.use("/api/summary", require("./routes/summary.routes"));
app.use("/api/shayona-use", require("./routes/shayonaUse.routes"));
app.use("/api/summary-stock-entry", require("./routes/summaryStockEntry.routes"));
app.use("/api/financial-years", require("./routes/financialYear.routes"));
app.use("/api/dashboard", require("./routes/dashboard.routes"));

// Added testing routes for the browser
app.get("/", (req, res) => {
  res.json({ message: "Welcome to the Bottle Project API! The backend is running successfully." });
});

app.get("/api", (req, res) => {
  res.json({ message: "Bottle Project API is active. Please specify a specific endpoint (e.g., /api/users)." });
});

module.exports = app;