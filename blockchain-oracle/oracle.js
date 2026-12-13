const { ethers } = require("ethers");
const { google } = require("googleapis");

const { loadConfig } = require("./src/config");
const { createReadContracts } = require("./src/contracts");
const { createDividendProcessor } = require("./src/dividend-processor");
const { createEventProcessor } = require("./src/event-processor");
const { createEventSources } = require("./src/event-sources");
const { createGoogleSheetsStore } = require("./src/google-sheets");
const { createOpenShipmentsTracker } = require("./src/open-shipments");
const { createShipmentProcessor } = require("./src/shipment-processor");
const { createTransactionQueue } = require("./src/transaction-queue");

const minRpcRequestIntervalMs = 150;
const openShipmentsRefreshIntervalMs = 60_000;

async function main() {
  require("dotenv").config();

  const config = loadConfig();

  const rpcRequest = new ethers.FetchRequest(config.sepoliaRpcUrl);
  rpcRequest.setThrottleParams({ maxAttempts: 4, slotInterval: 500 });
  let nextRequestAt = 0;
  rpcRequest.preflightFunc = async (request) => {
    const now = Date.now();
    const startAt = Math.max(now, nextRequestAt);

    nextRequestAt = startAt + minRpcRequestIntervalMs;
    await new Promise((resolve) => setTimeout(resolve, startAt - now));
    return request;
  };
  const provider = new ethers.JsonRpcProvider(
    rpcRequest,
    ethers.Network.from("sepolia"),
    { staticNetwork: true, batchMaxCount: 1 },
  );
  const auth = new google.auth.GoogleAuth({
    keyFile: "credentials.json",
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const sheets = google.sheets({
    version: "v4",
    auth,
  });
  const store = createGoogleSheetsStore({
    sheets,
    spreadsheetId: config.spreadsheetId,
  });

  await store.ensureSpreadsheetTabs();

  const openShipments = createOpenShipmentsTracker({
    store,
    marketplaceAddresses: [
      config.producerWholesalerAddress,
      config.wholesalerRetailerAddress,
      config.retailerConsumerAddress,
    ]
      .filter(Boolean)
      .map((address) => address.trim()),
  });

  await openShipments.refresh();
  setInterval(openShipments.refresh, openShipmentsRefreshIntervalMs);

  const contracts = await createReadContracts(config, provider);
  const eventSources = createEventSources({ contracts, config });
  const eventProcessor = createEventProcessor({
    provider,
    eventSources,
    store,
    eventConfirmations: config.eventConfirmations,
    eventBlockRange: config.eventBlockRange,
    oracleStartBlock: config.oracleStartBlock,
    onRowsAdded: (tabNames) =>
      tabNames.has("ProductTracking") ? openShipments.refresh() : undefined,
  });

  await eventProcessor.processEventLogs();
  setInterval(eventProcessor.processEventLogs, config.eventPollIntervalMs);

  const signerProvider = new ethers.JsonRpcProvider(
    rpcRequest,
    ethers.Network.from("sepolia"),
    { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 },
  );
  const oracleSigner = config.oraclePrivateKey
    ? new ethers.Wallet(config.oraclePrivateKey, signerProvider)
    : null;
  const runTransaction = createTransactionQueue();

  if (oracleSigner && contracts.dividendPool) {
    const dividendPool = contracts.dividendPool.connect(oracleSigner);
    const dividendProcessor = createDividendProcessor({
      dividendPool,
      provider,
      dividendPayoutBatchSize: config.dividendPayoutBatchSize,
      runTransaction,
    });

    dividendProcessor.processDividends();
    setInterval(dividendProcessor.processDividends, 15_000);
  } else {
    console.log("Dividend period automation is not configured.");
  }

  const marketplaces = Object.fromEntries(
    Object.entries({
      ProducerWholesaler: contracts.producerWholesaler,
      WholesalerRetailer: contracts.wholesalerRetailer,
      RetailerConsumer: contracts.retailerConsumer,
    })
      .filter(([, contract]) => contract && oracleSigner)
      .map(([stage, contract]) => [stage, contract.connect(oracleSigner)]),
  );

  if (Object.keys(marketplaces).length > 0) {
    const shipmentProcessor = createShipmentProcessor({
      marketplaces,
      store,
      provider,
      runTransaction,
    });

    await shipmentProcessor.verifyOracleRole(oracleSigner.address);
    shipmentProcessor.processShipments();
    setInterval(shipmentProcessor.processShipments, 15_000);
  } else {
    console.log("Shipment tracking automation is not configured.");
  }

  console.log("Blockchain Output Oracle started...");
  console.log(
    `Polling Sepolia events with ${config.eventConfirmations} block confirmations.`,
  );
}

if (require.main === module) {
  process.on("unhandledRejection", (error) => {
    console.error(
      "Background RPC error (oracle keeps running):",
      error?.shortMessage ?? error?.message ?? error,
    );
  });

  main().catch((error) => {
    console.error(
      "Failed to start oracle:",
      error.shortMessage ?? error.message,
    );
    process.exitCode = 1;
  });
}

module.exports = {
  main,
};
