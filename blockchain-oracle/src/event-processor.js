const { EventLog } = require("ethers");

// Fetches every source event with a single eth_getLogs call. (Infura rate limit)
async function queryEventRange(eventSources, fromBlock, toBlock, provider) {
  const sourcesByKey = new Map();

  for (const source of eventSources) {
    const fragment = source.contract.interface.getEvent(source.eventName);
    const address = (await source.contract.getAddress()).toLowerCase();

    sourcesByKey.set(`${address}:${fragment.topicHash}`, { source, fragment });
  }

  const matches = [...sourcesByKey.values()];
  const logs = await provider.getLogs({
    address: [
      ...new Set([...sourcesByKey.keys()].map((key) => key.split(":")[0])),
    ],
    topics: [[...new Set(matches.map(({ fragment }) => fragment.topicHash))]],
    fromBlock,
    toBlock,
  });

  return logs
    .flatMap((log) => {
      const match = sourcesByKey.get(
        `${log.address.toLowerCase()}:${log.topics[0]}`,
      );

      return match
        ? [
            {
              log: new EventLog(
                log,
                match.source.contract.interface,
                match.fragment,
              ),
              source: match.source,
            },
          ]
        : [];
    })
    .sort((left, right) => {
      if (left.log.blockNumber !== right.log.blockNumber) {
        return left.log.blockNumber - right.log.blockNumber;
      }

      return left.log.index - right.log.index;
    });
}

function createEventProcessor({
  provider,
  eventSources,
  store,
  eventConfirmations,
  eventBlockRange,
  oracleStartBlock,
  onRowsAdded = () => {},
  logger = console,
}) {
  let isProcessingEvents = false;

  async function processEventLogs() {
    if (isProcessingEvents || eventSources.length === 0) {
      return;
    }

    isProcessingEvents = true;

    const updatedTabs = new Set();

    try {
      const latestBlock = await provider.getBlockNumber();
      const confirmedBlock = latestBlock - eventConfirmations;

      if (confirmedBlock < 0) {
        return;
      }

      let lastProcessedBlock = await store.getLastProcessedBlock();

      if (lastProcessedBlock === null) {
        lastProcessedBlock =
          oracleStartBlock === null ? confirmedBlock : oracleStartBlock - 1;
        await store.setLastProcessedBlock(lastProcessedBlock);

        logger.log(
          oracleStartBlock === null
            ? `Event checkpoint initialized at block ${lastProcessedBlock}. Set ORACLE_START_BLOCK to backfill older events.`
            : `Event backfill initialized at block ${oracleStartBlock}.`,
        );
      }

      if (lastProcessedBlock >= confirmedBlock) {
        return;
      }

      const recordedEventIds = await store.loadRecordedEventIds();

      while (lastProcessedBlock < confirmedBlock) {
        const fromBlock = lastProcessedBlock + 1;
        const toBlock = Math.min(
          fromBlock + eventBlockRange - 1,
          confirmedBlock,
        );
        const events = await queryEventRange(
          eventSources,
          fromBlock,
          toBlock,
          provider,
        );

        for (const { log, source } of events) {
          const added = await store.addEventRow(
            source.tabName,
            await source.toRow(log),
            log,
            recordedEventIds,
          );

          if (added) {
            updatedTabs.add(source.tabName);
          }
        }

        await store.setLastProcessedBlock(toBlock);
        lastProcessedBlock = toBlock;
        logger.log(`Processed confirmed event blocks ${fromBlock}-${toBlock}.`);
      }
    } catch (error) {
      logger.error(
        "Failed to process blockchain events:",
        error.shortMessage ?? error.message,
      );
    } finally {
      isProcessingEvents = false;
    }

    if (updatedTabs.size > 0) {
      await onRowsAdded(updatedTabs);
    }
  }

  return {
    processEventLogs,
  };
}

module.exports = {
  createEventProcessor,
  queryEventRange,
};
