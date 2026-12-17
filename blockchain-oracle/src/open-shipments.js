const { orderStatusNames } = require("./contracts");

const nextSteps = {
  Shipped: "Pick up from seller",
  InTransit: "Deliver to buyer",
};

const column = {
  trackingCode: 1,
  stage: 2,
  productId: 4,
  seller: 5,
  buyer: 6,
  quantity: 7,
  status: 8,
  location: 9,
  statusChangedAt: 10,
  blockNumber: 12,
  eventId: 13,
};

function eventContractAddress(row) {
  return (row[column.eventId] ?? "").split(":")[0].trim().toLowerCase();
}

function buildOpenShipments(trackingRows, marketplaceAddresses) {
  const latest = new Map();
  const activeAddresses = marketplaceAddresses
    ? new Set(marketplaceAddresses.map((address) => address.toLowerCase()))
    : null;

  trackingRows.forEach((row, rowIndex) => {
    const trackingCode = (row[column.trackingCode] ?? "").trim();
    const rank = orderStatusNames.indexOf(row[column.status]);

    if (trackingCode === "" || rank < 0) {
      return;
    }

    if (activeAddresses && !activeAddresses.has(eventContractAddress(row))) {
      return;
    }

    const candidate = {
      row,
      rank,
      blockNumber: Number(row[column.blockNumber]) || 0,
      rowIndex,
    };
    const current = latest.get(trackingCode);

    if (
      !current ||
      candidate.rank > current.rank ||
      (candidate.rank === current.rank &&
        candidate.blockNumber >= current.blockNumber)
    ) {
      latest.set(trackingCode, candidate);
    }
  });

  return [...latest.entries()]
    .filter(([, { row }]) => nextSteps[row[column.status]])
    .sort(
      ([, left], [, right]) =>
        left.blockNumber - right.blockNumber || left.rowIndex - right.rowIndex,
    )
    .map(([trackingCode, { row }]) => [
      trackingCode,
      row[column.status],
      nextSteps[row[column.status]],
      row[column.location] ?? "",
      row[column.statusChangedAt] ?? "",
      row[column.stage] ?? "",
      row[column.productId] ?? "",
      row[column.quantity] ?? "",
      row[column.seller] ?? "",
      row[column.buyer] ?? "",
    ]);
}

function createOpenShipmentsTracker({
  store,
  marketplaceAddresses,
  logger = console,
}) {
  let lastWritten = null;
  let isRefreshing = false;
  let refreshAgain = false;

  async function refresh() {
    if (isRefreshing) {
      refreshAgain = true;
      return;
    }

    isRefreshing = true;

    try {
      do {
        refreshAgain = false;

        const openShipments = buildOpenShipments(
          await store.loadProductTrackingRows(),
          marketplaceAddresses,
        );
        const serialized = JSON.stringify(openShipments);

        if (serialized !== lastWritten) {
          await store.replaceOpenShipments(openShipments);
          lastWritten = serialized;
          logger.log(
            `OpenShipments updated: ${openShipments.length} order(s) with the courier.`,
          );
        }
      } while (refreshAgain);
    } catch (error) {
      lastWritten = null;
      logger.error(
        "Failed to update OpenShipments:",
        error.shortMessage ?? error.message,
      );
    } finally {
      isRefreshing = false;
    }
  }

  return {
    refresh,
  };
}

module.exports = {
  buildOpenShipments,
  createOpenShipmentsTracker,
};
