require("dotenv").config();
const app = require("./src/app");
const connectDB = require("./src/config/db");
const seedRBAC = require("./src/seeders/rbac.seeder");
const { reconcileAllActiveStock } = require("./src/utils/stockRecompute");
const { syncAllChallansToDispatch } = require("./src/services/deliveryChallanDispatchSync.service");
const { autoAdoptStoredSoldPendingAtStartup } = require("./src/utils/planChallanSync");

const PORT = process.env.PORT || 5000;

connectDB().then(async () => {
    seedRBAC();
    await reconcileAllActiveStock();
    await syncAllChallansToDispatch();
    const adoptedCount = await autoAdoptStoredSoldPendingAtStartup();
    console.log(`[Auto-adopt Sold/Pending] adopted ${adoptedCount} plan(s).`);
});

app.listen(PORT, () => {
    console.log(`server is running on port ${PORT}`);
});
