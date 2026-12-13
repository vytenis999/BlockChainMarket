const spreadsheetTabs = {
  ValueChain: {
    lastColumn: "Q",
    headers: [
      "Event Recorded At",
      "Stage",
      "Event",
      "Order ID",
      "Product ID",
      "Seller Address",
      "Buyer Address",
      "Quantity",
      "Product Price (ETH)",
      "Product Price (Wei)",
      "Dividend Fee (ETH)",
      "Dividend Fee (Wei)",
      "Dividend Pool Contract Address",
      "Settlement",
      "Transaction Hash",
      "Block Number",
      "Event ID",
    ],
  },
  ProductTracking: {
    lastColumn: "N",
    headers: [
      "Event Recorded At",
      "Tracking Code",
      "Stage",
      "Order ID",
      "Product ID",
      "Seller Address",
      "Buyer Address",
      "Quantity",
      "Status",
      "Location",
      "Status Changed At",
      "Transaction Hash",
      "Block Number",
      "Event ID",
    ],
  },
  Shipments: {
    lastColumn: "F",
    headers: [
      "Tracking Code",
      "Status",
      "Location",
      "Oracle Status",
      "Transaction Hash",
      "Processed At",
    ],
  },
  OpenShipments: {
    lastColumn: "J",
    headers: [
      "Tracking Code",
      "Status",
      "Next Step",
      "Last Location",
      "Status Since",
      "Stage",
      "Product ID",
      "Quantity",
      "Seller Address",
      "Buyer Address",
    ],
  },
  Investments: {
    lastColumn: "J",
    headers: [
      "Event Recorded At",
      "Event",
      "Investor Address",
      "Token Amount (KTU)",
      "Payment (ETH)",
      "Payment (Wei)",
      "Token Sale Contract Address",
      "Block Number",
      "Transaction Hash",
      "Event ID",
    ],
  },
  DividendPeriods: {
    lastColumn: "N",
    headers: [
      "Event Recorded At",
      "Event",
      "Period ID",
      "Period Duration (Seconds)",
      "Period Started At",
      "Period Closed At",
      "Period-End Balance Block",
      "Dividend Fund (ETH)",
      "Dividend Fund (Wei)",
      "All KTU Tokens Sold to Date",
      "Period Investors Count",
      "Block Number",
      "Transaction Hash",
      "Event ID",
    ],
  },
  DividendPayments: {
    lastColumn: "J",
    headers: [
      "Event Recorded At",
      "Event",
      "Period ID",
      "Investor Address",
      "Amount Paid (ETH)",
      "Amount Paid (Wei)",
      "Dividend Pool Contract Address",
      "Block Number",
      "Transaction Hash",
      "Event ID",
    ],
  },
  OracleState: {
    lastColumn: "B",
    headers: ["Key", "Value"],
  },
};

const eventTabNames = [
  "ValueChain",
  "ProductTracking",
  "Investments",
  "DividendPeriods",
  "DividendPayments",
];
const lastProcessedBlockKey = "lastProcessedBlock";

function arraysEqual(left, right) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function columnLetter(columnNumber) {
  let value = columnNumber;
  let result = "";

  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }

  return result;
}

function eventId(log) {
  return `${log.address.toLowerCase()}:${log.transactionHash}:${log.index}`;
}

async function addEventRow(tabName, row, log, recordedEventIds, appendRow) {
  const id = eventId(log);
  const tabEventIds = recordedEventIds.get(tabName);

  if (tabEventIds.has(id)) {
    return false;
  }

  await appendRow(tabName, [...row, id]);
  tabEventIds.add(id);
  return true;
}

function legacyTabName(tabName, existingTabs, date = new Date()) {
  const stamp = date.toISOString().slice(0, 19).replace(/[-:T]/g, "");
  let candidate = `${tabName}_legacy_${stamp}`;

  for (let suffix = 2; existingTabs.has(candidate); suffix++) {
    candidate = `${tabName}_legacy_${stamp}_${suffix}`;
  }

  return candidate;
}

function createGoogleSheetsStore({ sheets, spreadsheetId, logger = console }) {
  async function ensureSpreadsheetTabs() {
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties(sheetId,title)",
    });

    const sheetIds = new Map(
      spreadsheet.data.sheets.map((sheet) => [
        sheet.properties.title,
        sheet.properties.sheetId,
      ]),
    );
    const existingTabs = new Set(sheetIds.keys());
    const tabNames = Object.keys(spreadsheetTabs);
    const presentTabs = tabNames.filter((tabName) => existingTabs.has(tabName));
    const currentTopRows = new Map();

    if (presentTabs.length > 0) {
      const response = await sheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges: presentTabs.map((tabName) => `${tabName}!A1:ZZ2`),
      });

      presentTabs.forEach((tabName, index) => {
        const values = response.data.valueRanges?.[index]?.values ?? [];
        currentTopRows.set(tabName, {
          headers: (values[0] ?? []).map((value) => String(value)),
          hasData: (values[1] ?? []).some((value) => String(value) !== ""),
        });
      });
    }

    const tabsToArchive = [];
    const tabsNeedingHeaders = [];

    for (const tabName of tabNames) {
      const current = currentTopRows.get(tabName);

      if (!current) {
        tabsNeedingHeaders.push(tabName);
        continue;
      }

      if (arraysEqual(current.headers, spreadsheetTabs[tabName].headers)) {
        continue;
      }

      if (current.hasData) {
        tabsToArchive.push(tabName);
      }

      tabsNeedingHeaders.push(tabName);
    }

    const requests = [];

    for (const tabName of tabsToArchive) {
      const archivedName = legacyTabName(tabName, existingTabs);

      existingTabs.add(archivedName);
      requests.push({
        updateSheetProperties: {
          properties: { sheetId: sheetIds.get(tabName), title: archivedName },
          fields: "title",
        },
      });
      logger.log(
        `${tabName} has rows in an older column layout; renamed it to ${archivedName} and created a new ${tabName} tab.`,
      );
    }

    for (const tabName of tabNames) {
      if (!currentTopRows.has(tabName) || tabsToArchive.includes(tabName)) {
        requests.push({ addSheet: { properties: { title: tabName } } });
      }
    }

    if (requests.length > 0) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests },
      });
    }

    const staleHeaderTabs = tabsNeedingHeaders.filter(
      (tabName) =>
        currentTopRows.get(tabName)?.headers.length > 0 &&
        !tabsToArchive.includes(tabName),
    );

    if (staleHeaderTabs.length > 0) {
      await sheets.spreadsheets.values.batchClear({
        spreadsheetId,
        requestBody: {
          ranges: staleHeaderTabs.map((tabName) => `${tabName}!1:1`),
        },
      });
    }

    if (tabsNeedingHeaders.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: "RAW",
          data: tabsNeedingHeaders.map((tabName) => ({
            range: `${tabName}!A1:${spreadsheetTabs[tabName].lastColumn}1`,
            values: [spreadsheetTabs[tabName].headers],
          })),
        },
      });
    }
  }

  async function appendRow(tabName, row) {
    const configuration = spreadsheetTabs[tabName];

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${tabName}!A:${configuration.lastColumn}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [row],
      },
    });

    logger.log(`Google Sheets row added to ${tabName}:`);
    logger.log(row);
  }

  async function loadRecordedEventIds() {
    const entries = await Promise.all(
      eventTabNames.map(async (tabName) => {
        const configuration = spreadsheetTabs[tabName];
        const eventIdColumn = configuration.headers.indexOf("Event ID") + 1;
        const column = columnLetter(eventIdColumn);
        const response = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${tabName}!${column}2:${column}`,
        });

        return [
          tabName,
          new Set((response.data.values ?? []).flat().filter(Boolean)),
        ];
      }),
    );

    return new Map(entries);
  }

  async function getLastProcessedBlock() {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: "OracleState!A2:B2",
    });
    const [key, value] = response.data.values?.[0] ?? [];

    if (key !== lastProcessedBlockKey || value === undefined) {
      return null;
    }

    const blockNumber = Number.parseInt(value, 10);

    if (!Number.isSafeInteger(blockNumber) || blockNumber < -1) {
      throw new Error("OracleState contains an invalid last processed block.");
    }

    return blockNumber;
  }

  async function setLastProcessedBlock(blockNumber) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: "OracleState!A2:B2",
      valueInputOption: "RAW",
      requestBody: {
        values: [[lastProcessedBlockKey, blockNumber.toString()]],
      },
    });
  }

  async function loadPendingShipmentUpdates() {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: "Shipments!A2:F",
    });

    return (response.data.values ?? [])
      .map((row, index) => ({
        rowNumber: index + 2,
        trackingCode: (row[0] ?? "").trim(),
        status: (row[1] ?? "").trim(),
        location: (row[2] ?? "").trim(),
        oracleStatus: (row[3] ?? "").trim(),
        transactionHash: (row[4] ?? "").trim(),
        processedAt: (row[5] ?? "").trim(),
      }))
      .filter(
        (update) =>
          (update.oracleStatus === "Submitted" &&
            update.transactionHash !== "") ||
          (update.oracleStatus === "" &&
            update.trackingCode !== "" &&
            update.status !== "" &&
            update.location !== ""),
      );
  }

  async function updateShipmentRow(
    rowNumber,
    oracleStatus,
    transactionHash,
    processedAt,
  ) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Shipments!D${rowNumber}:F${rowNumber}`,
      valueInputOption: "RAW",
      requestBody: {
        values: [[oracleStatus, transactionHash, processedAt]],
      },
    });
  }

  async function loadProductTrackingRows() {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `ProductTracking!A2:${spreadsheetTabs.ProductTracking.lastColumn}`,
    });

    return response.data.values ?? [];
  }

  async function replaceOpenShipments(rows) {
    const { lastColumn } = spreadsheetTabs.OpenShipments;

    if (rows.length > 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `OpenShipments!A2:${lastColumn}${rows.length + 1}`,
        valueInputOption: "RAW",
        requestBody: {
          values: rows,
        },
      });
    }

    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: `OpenShipments!A${rows.length + 2}:${lastColumn}`,
    });
  }

  return {
    addEventRow: (tabName, row, log, recordedEventIds) =>
      addEventRow(tabName, row, log, recordedEventIds, appendRow),
    appendRow,
    ensureSpreadsheetTabs,
    getLastProcessedBlock,
    loadPendingShipmentUpdates,
    loadProductTrackingRows,
    loadRecordedEventIds,
    replaceOpenShipments,
    setLastProcessedBlock,
    updateShipmentRow,
  };
}

module.exports = {
  addEventRow,
  columnLetter,
  createGoogleSheetsStore,
  eventId,
  spreadsheetTabs,
};
