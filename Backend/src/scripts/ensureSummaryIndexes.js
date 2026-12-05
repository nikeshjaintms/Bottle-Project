/**
 * Non-destructive index deployment script for Summary module.
 * Safe for production: uses createIndex(..., { background: true }) and never drops existing indexes.
 */
require("dotenv").config();
const mongoose = require("mongoose");

async function main() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGO_URI / MONGODB_URI is not set");
  }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  const specs = [
    { collection: "incomings", keys: { billToId: 1, isDeleted: 1, documentDate: 1, createdAt: 1, _id: 1 } },
    { collection: "dispatches", keys: { companyId: 1, isDeleted: 1, dispatchDate: 1, createdAt: 1, _id: 1 } },
    { collection: "shrenoincomings", keys: { isDeleted: 1, isStockSupplier: 1, date: 1, createdAt: 1, _id: 1 } }
  ];

  for (const s of specs) {
    const name = await db.collection(s.collection).createIndex(s.keys, { background: true });
    console.log(`Ensured index on ${s.collection}: ${name}`);
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Index deployment failed:", err);
  process.exit(1);
});
