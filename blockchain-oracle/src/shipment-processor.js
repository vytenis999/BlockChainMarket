const { orderStatusNames, stageTrackingPrefixes } = require("./contracts");

const maxLocationBytes = 100;

const shipmentActions = {
  intransit: "recordInTransit",
  delivered: "recordDelivery",
};

const deliveredStatus = BigInt(orderStatusNames.indexOf("Delivered"));
const finalStatuses = new Set(
  ["Completed", "Cancelled"].map((name) =>
    BigInt(orderStatusNames.indexOf(name)),
  ),
);

function errorReason(error) {
  return error.reason ?? error.shortMessage ?? error.message;
}

function validateShipmentUpdate(update, marketplaces) {
  const configuredPrefixes = Object.keys(marketplaces).map(
    (stage) => stageTrackingPrefixes[stage],
  );
  const trackingCodeError = `Tracking code must look like ${configuredPrefixes
    .map((prefix) => `${prefix}-1`)
    .join(", ")}`;
  const match = /^([a-z]{2})\s*-?\s*([0-9]+)$/i.exec(update.trackingCode);

  if (!match) {
    return { error: trackingCodeError };
  }

  const prefix = match[1].toUpperCase();
  const stage = Object.keys(marketplaces).find(
    (name) => stageTrackingPrefixes[name] === prefix,
  );

  if (!stage) {
    return { error: trackingCodeError };
  }

  const orderId = BigInt(match[2]);

  if (orderId === 0n) {
    return { error: "Order number in the tracking code must be 1 or higher" };
  }

  const action =
    shipmentActions[update.status.toLowerCase().replace(/[\s_-]/g, "")];

  if (!action) {
    return { error: "Status must be InTransit or Delivered" };
  }

  const locationBytes = Buffer.byteLength(update.location, "utf8");

  if (locationBytes === 0 || locationBytes > maxLocationBytes) {
    return { error: `Location must be 1-${maxLocationBytes} bytes` };
  }

  return {
    stage,
    action,
    orderId,
    location: update.location,
  };
}

function createShipmentProcessor({
  marketplaces,
  store,
  provider,
  runTransaction = (task) => task(),
  logger = console,
  now = () => new Date().toISOString(),
}) {
  let isProcessingShipments = false;
  const settledOrders = new Map(
    Object.keys(marketplaces).map((stage) => [stage, new Set()]),
  );

  async function verifyOracleRole(oracleAddress) {
    for (const [stage, marketplace] of Object.entries(marketplaces)) {
      let configuredOracle;

      try {
        configuredOracle = await marketplace.oracle();
      } catch (error) {
        logger.error(
          `${stage} has no oracle() function; is its address an escrow marketplace deployment?`,
          errorReason(error),
        );
        continue;
      }

      if (configuredOracle.toLowerCase() !== oracleAddress.toLowerCase()) {
        logger.error(
          `${stage} expects oracle ${configuredOracle}, but ORACLE_PRIVATE_KEY belongs to ${oracleAddress}; its shipment updates will be rejected.`,
        );
      }
    }
  }

  async function applyShipmentUpdate(update) {
    const validated = validateShipmentUpdate(update, marketplaces);

    if (validated.error) {
      await store.updateShipmentRow(
        update.rowNumber,
        `Rejected: ${validated.error}`,
        "",
        now(),
      );
      return;
    }

    const marketplace = marketplaces[validated.stage];
    let transactionHash = "";

    try {
      await runTransaction(async () => {
        const transaction = await marketplace[validated.action](
          validated.orderId,
          validated.location,
        );
        transactionHash = transaction.hash;

        await store.updateShipmentRow(
          update.rowNumber,
          "Submitted",
          transactionHash,
          now(),
        );
        await transaction.wait();
      });

      await store.updateShipmentRow(
        update.rowNumber,
        "Confirmed",
        transactionHash,
        now(),
      );
      logger.log(
        `${validated.stage} order ${validated.orderId}: ${validated.action} confirmed (${transactionHash}).`,
      );
    } catch (error) {
      if (transactionHash && error.code !== "CALL_EXCEPTION") {
        logger.error(
          `Shipment row ${update.rowNumber} outcome unknown (${transactionHash}):`,
          errorReason(error),
        );
        return;
      }

      await store.updateShipmentRow(
        update.rowNumber,
        `Rejected: ${errorReason(error)}`,
        transactionHash,
        now(),
      );
      logger.error(
        `Shipment row ${update.rowNumber} rejected:`,
        errorReason(error),
      );
    }
  }

  async function releaseExpiredOrders() {
    const latestBlock = await provider.getBlock("latest");
    const latestTimestamp = BigInt(latestBlock.timestamp);

    for (const [stage, marketplace] of Object.entries(marketplaces)) {
      const settled = settledOrders.get(stage);
      const [orderCount, confirmationWindow] = await Promise.all([
        marketplace.orderCount(),
        marketplace.CONFIRMATION_WINDOW(),
      ]);

      for (let orderId = 1n; orderId <= orderCount; orderId++) {
        if (settled.has(orderId)) {
          continue;
        }

        const order = await marketplace.orders(orderId);

        if (finalStatuses.has(order.status)) {
          settled.add(orderId);
          continue;
        }

        if (
          order.status !== deliveredStatus ||
          latestTimestamp < order.deliveredAt + confirmationWindow
        ) {
          continue;
        }

        try {
          const receipt = await runTransaction(async () => {
            const transaction = await marketplace.releaseExpiredOrder(orderId);
            return transaction.wait();
          });

          settled.add(orderId);
          logger.log(
            `${stage} order ${orderId}: payment released after confirmation window (${receipt.hash}).`,
          );
        } catch (error) {
          logger.error(
            `Failed to release ${stage} order ${orderId}:`,
            errorReason(error),
          );
        }
      }
    }
  }

  async function processShipments() {
    if (isProcessingShipments) {
      return;
    }

    isProcessingShipments = true;

    try {
      const updates = await store.loadPendingShipmentUpdates();

      for (const update of updates) {
        await applyShipmentUpdate(update);
      }

      await releaseExpiredOrders();
    } catch (error) {
      logger.error("Failed to process shipments:", errorReason(error));
    } finally {
      isProcessingShipments = false;
    }
  }

  return {
    processShipments,
    releaseExpiredOrders,
    verifyOracleRole,
  };
}

module.exports = {
  createShipmentProcessor,
  validateShipmentUpdate,
};
