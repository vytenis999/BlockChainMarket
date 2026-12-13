const { Transaction } = require("ethers");

const { orderStatusNames, stageTrackingPrefixes } = require("./contracts");

const maxLocationBytes = 100;
const defaultDroppedTransactionTimeoutMs = 5 * 60_000;

const notBroadcastErrorCodes = new Set([
  "INSUFFICIENT_FUNDS",
  "NONCE_EXPIRED",
  "REPLACEMENT_UNDERPRICED",
]);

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
  currentTime = () => Date.now(),
  droppedTransactionTimeoutMs = defaultDroppedTransactionTimeoutMs,
}) {
  let isProcessingShipments = false;
  const unknownTransactionsSince = new Map();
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

  async function submitShipmentTransaction(update, validated) {
    const marketplace = marketplaces[validated.stage];
    const signer = marketplace.runner;

    return runTransaction(async () => {
      const request = await marketplace[validated.action].populateTransaction(
        validated.orderId,
        validated.location,
      );
      const populated = await signer.populateTransaction(request);
      const signedTransaction = await signer.signTransaction(populated);
      const transactionHash = Transaction.from(signedTransaction).hash;

      await store.updateShipmentRow(
        update.rowNumber,
        "Submitted",
        transactionHash,
        now(),
      );

      let response;

      try {
        response = await provider.broadcastTransaction(signedTransaction);
      } catch (error) {
        if (notBroadcastErrorCodes.has(error.code)) {
          await store.updateShipmentRow(update.rowNumber, "", "", "");
        }

        throw error;
      }

      return response.wait();
    });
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

    try {
      const receipt = await submitShipmentTransaction(update, validated);

      await store.updateShipmentRow(
        update.rowNumber,
        "Confirmed",
        receipt.hash,
        now(),
      );
      logger.log(
        `${validated.stage} order ${validated.orderId}: ${validated.action} confirmed (${receipt.hash}).`,
      );
    } catch (error) {
      if (error.code !== "CALL_EXCEPTION") {
        logger.error(
          `Shipment row ${update.rowNumber} not finished, will retry:`,
          errorReason(error),
        );
        return;
      }

      await store.updateShipmentRow(
        update.rowNumber,
        `Rejected: ${errorReason(error)}`,
        error.receipt?.hash ?? "",
        now(),
      );
      logger.error(
        `Shipment row ${update.rowNumber} rejected:`,
        errorReason(error),
      );
    }
  }

  async function reconcileSubmittedUpdate(update) {
    const { transactionHash } = update;
    const receipt = await provider.getTransactionReceipt(transactionHash);

    if (receipt) {
      unknownTransactionsSince.delete(transactionHash);

      if (receipt.status === 1) {
        await store.updateShipmentRow(
          update.rowNumber,
          "Confirmed",
          transactionHash,
          now(),
        );
        logger.log(
          `Shipment row ${update.rowNumber}: submitted transaction confirmed (${transactionHash}).`,
        );
      } else {
        await store.updateShipmentRow(
          update.rowNumber,
          "Rejected: transaction reverted",
          transactionHash,
          now(),
        );
        logger.error(
          `Shipment row ${update.rowNumber} rejected: transaction reverted (${transactionHash}).`,
        );
      }

      return;
    }

    if (await provider.getTransaction(transactionHash)) {
      unknownTransactionsSince.delete(transactionHash);
      return;
    }

    if (!unknownTransactionsSince.has(transactionHash)) {
      unknownTransactionsSince.set(transactionHash, currentTime());
    }

    const submittedAt = Date.parse(update.processedAt);
    const unknownSince = Number.isNaN(submittedAt)
      ? unknownTransactionsSince.get(transactionHash)
      : submittedAt;

    if (currentTime() - unknownSince < droppedTransactionTimeoutMs) {
      return;
    }

    unknownTransactionsSince.delete(transactionHash);
    logger.error(
      `Shipment row ${update.rowNumber}: transaction ${transactionHash} was dropped; submitting it again.`,
    );
    await applyShipmentUpdate(update);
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
        try {
          if (update.oracleStatus === "Submitted") {
            await reconcileSubmittedUpdate(update);
          } else {
            await applyShipmentUpdate(update);
          }
        } catch (error) {
          logger.error(
            `Shipment row ${update.rowNumber} will be retried:`,
            errorReason(error),
          );
        }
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
