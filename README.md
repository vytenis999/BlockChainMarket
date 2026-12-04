# BlockChainPR

Decentralized commerce and investment system running on the Ethereum Sepolia test network. Supply chain participants settle transactions in ETH, while the system's ERC-20 investment token, `KTUToken` (`KTU`), represents investment ownership and grants dividend rights. Every purchase is held in escrow until the goods reach the buyer: the seller is paid, and the 5% dividend fee is forwarded, only after the buyer confirms receipt. A Node.js oracle records each order's movement on-chain from courier updates, writes the product journey and completed sales to Google Sheets, and initiates periodic dividend payouts.

## Technologies

- Solidity 0.8.36
- OpenZeppelin Contracts 5.6.1
- Ethereum Sepolia
- Node.js
- ethers.js 6
- Google Sheets API

## Project Structure

```text
BlockChainPR/
|-- contracts/
|   |-- DividendPool.sol
|   |-- MarketplaceBase.sol
|   |-- TokenSale.sol
|   |-- KTUToken.sol
|   |-- ProducerWholesaler.sol
|   |-- WholesalerRetailer.sol
|   `-- RetailerConsumer.sol
|-- blockchain-oracle/
|   |-- src/
|   |   |-- config.js
|   |   |-- contracts.js
|   |   |-- dividend-processor.js
|   |   |-- event-processor.js
|   |   |-- event-sources.js
|   |   |-- google-sheets.js
|   |   |-- shipment-processor.js
|   |   `-- transaction-queue.js
|   |-- oracle.js
|   |-- package.json
|   |-- credentials.json
|   `-- .env
|-- SETUP.md
|-- SETUP_LT.md
|-- REMIX_TEST_SCENARIO.md
|-- REMIX_TEST_SCENARIO_LT.md
|-- README_LT.md
`-- README.md
```

## Smart Contracts

| Contract                 | Purpose                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `KTUToken.sol`           | OpenZeppelin ERC-20 investment token with an initial supply of 1,000,000 KTU tokens, burning, and ERC20Votes balance checkpoints. |
| `TokenSale.sol`          | Sells KTU tokens transferred to the contract in advance in exchange for ETH.                                                      |
| `DividendPool.sol`       | Collects 5% ETH fees, records KTU token balance snapshots, and periodically transfers ETH directly to investors.                  |
| `MarketplaceBase.sol`    | Abstract marketplace contract base with shared offers, prices, inventory, escrowed ETH payments, and order tracking.              |
| `ProducerWholesaler.sol` | Manages producer offers and escrowed orders from wholesalers.                                                                     |
| `WholesalerRetailer.sol` | Manages wholesaler offers and escrowed orders from retailers.                                                                     |
| `RetailerConsumer.sol`   | Manages retailer offers and escrowed orders from consumers.                                                                       |

`MarketplaceBase` is not deployed separately. `ProducerWholesaler`, `WholesalerRetailer`, and `RetailerConsumer` inherit the shared marketplace logic, but they are deployed as three independent contracts and can be extended with different features. Each contract stores its own offers independently. The product ID is an identifier agreed upon by the participants; the contracts do not verify the physical product's origin, condition, or quantity purchased at an earlier stage.

## Supply Chain and Product Tracking

```text
Producer -> Wholesaler -> Retailer -> Consumer
```

Every purchase creates an order. The marketplace contract holds the whole payment in escrow until the goods reach the buyer:

1. The seller lists the available product quantity and unit price.
2. The buyer obtains the payment amount in wei through `calculatePayment`.
3. The buyer calls `buyProduct` and passes the returned `totalPayment` as the transaction's ETH `value`. The contract creates an order with status `Paid`; its ID is the new `orderCount()`. The full payment, including the 5% fee, stays in the marketplace contract.
4. The seller hands the goods over and calls `shipOrder(orderId, location)`. The status becomes `Shipped`.
5. The oracle records the movement reported by the courier with `recordInTransit(orderId, location)`, which can be repeated, and `recordDelivery(orderId, location)`. The status becomes `InTransit` and then `Delivered`.
6. The buyer calls `confirmReceipt(orderId)`. Only now is the product price transferred to the seller and the 5% fee, rounded down to whole wei, to `DividendPool`. The status becomes `Completed`.
7. The oracle writes every status change to the `ProductTracking` sheet and every completed sale to the `ValueChain` sheet.

| Status      | Set by                                                                     | Meaning                                                     |
| ----------- | -------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `Paid`      | Buyer, `buyProduct`                                                        | Payment held in escrow; the goods have not left the seller. |
| `Shipped`   | Seller, `shipOrder`                                                        | The seller has dispatched the goods.                        |
| `InTransit` | Oracle, `recordInTransit`                                                  | The courier reported a new location.                        |
| `Delivered` | Oracle, `recordDelivery`                                                   | The courier reported delivery to the buyer.                 |
| `Completed` | Buyer, `confirmReceipt`, or anyone after the window, `releaseExpiredOrder` | The seller and `DividendPool` have been paid.               |
| `Cancelled` | Seller or buyer, `cancelOrder`                                             | The order was never shipped and the buyer was refunded.     |

Exceptions:

- The buyer may confirm receipt as soon as the order is shipped, without waiting for the oracle.
- If the buyer does not confirm within `CONFIRMATION_WINDOW` (5 minutes) after the recorded delivery, anyone can call `releaseExpiredOrder(orderId)`. The oracle does this automatically.
- The seller can cancel a `Paid` order at any time with `cancelOrder(orderId)`. The buyer can cancel it once `SHIPPING_DEADLINE` (10 minutes) has passed without shipment. The buyer gets the full payment back and the quantity returns to the listing.
- If an ETH transfer to the seller or a refund to the buyer fails, the amount is kept in `pendingPayments` and the recipient collects it with `withdrawPayments()`.

Courier updates reach the blockchain through the oracle. A person or system acting as the courier adds a row to the `Shipments` sheet with the order's tracking code, the status (`InTransit` or `Delivered`) and the location. A tracking code is the stage prefix plus the order ID: `PW-2` is `ProducerWholesaler` order 2, `WR-2` is `WholesalerRetailer` order 2 and `RC-2` is `RetailerConsumer` order 2. The prefix is needed because each marketplace numbers its orders from 1. The courier finds the codes in the `OpenShipments` sheet, which the oracle keeps up to date: it lists every order that has been shipped and is not yet delivered, with its tracking code, next step, last location, seller and buyer. An order appears there once the seller calls `shipOrder` and disappears once it is delivered or completed. The `ProductTracking` sheet keeps every order's full history. The oracle sends the matching transaction from its wallet and writes the result and transaction hash back to the row. Each marketplace accepts these updates only from the oracle address given to its constructor.

## Investment and Dividends

An investor buys KTU tokens with ETH through `TokenSale.buyTokens(wholeTokenAmount)`, which takes a whole number of tokens. The KTU investment token uses OpenZeppelin's ERC-20 implementation and supports `ERC20Permit` and `ERC20Votes` checkpoints. Its initial supply is 1,000,000 KTU tokens, with no further minting; `burn` and `burnFrom` can reduce the total supply. Each KTU token holder's voting power is automatically delegated to that same address, so their `getPastVotes` value matches their KTU token balance at the selected historical block.

The fund for each closed period is distributed according to the following formula:

```text
investor dividend = period ETH pool * investor KTU token balance at snapshot block / eligible KTU token supply at snapshot block
```

Each payout is rounded down to whole wei. Once all payout batches are processed, any rounding remainder becomes available for a later period.

When a period is closed, `DividendPool` records the previous block and reads balances through `getPastVotes`. The eligible supply is the total KTU token supply at that block minus the unsold KTU token balance held by `TokenSale`. Tokens awaiting sale therefore do not dilute investor dividends.

When KTU tokens are transferred to another address, future dividend rights pass to the recipient. The payout for an already closed period does not change because it belongs to the address that held KTU tokens at the recorded snapshot block.

The initial period duration is 3 minutes. The administrator can change it by calling `setPeriodDuration(newDuration)` and specifying the new duration in seconds. The value must be greater than zero. The new duration applies only to the next period, so the end time of a period already in progress does not change. A period is closed through the public `closeDividendPeriod` method. The next closing time can be read from `nextPeriodCloseAt()`. If a 3-minute period started at 10:00 but was not closed until 10:07, the next period is considered to have started at 10:06 rather than 10:07. This preserves the original period schedule. Even if several configured intervals pass before closure, the contract closes only one dividend period. Separate dividend periods are not created for the other elapsed intervals.

The oracle closes the period and calls `payDividendBatch` to attempt direct ETH transfers to investors' wallets. Each batch processes up to 50 addresses from the historical holder list. Batches reduce the computational cost of a single transaction. A new period cannot be closed until all addresses for the previous period have been processed.

If an ETH transfer fails without reverting the batch transaction, the amount is reserved in `deferredDividends` and a `DividendDeferred` event is emitted. Once the batches are complete, a new period can be closed even if deferred amounts remain unclaimed. The oracle does not automatically retry these amounts. An investor can call `claimDividend` to claim their deferred amounts and any unpaid dividend from the current closed period.

Ethereum does not execute functions on a timer by itself, so the oracle process must run continuously and its wallet must hold Sepolia ETH for transaction fees. If the eligible KTU token supply at the snapshot block is zero, the collected fees remain available in the pool for a later period with eligible holders.

## Setup and Running

For environment requirements, contract compilation and deployment, Google Sheets configuration, oracle settings, and startup instructions, see [SETUP.md](SETUP.md). For the complete manual Sepolia acceptance flow, see [REMIX_TEST_SCENARIO.md](REMIX_TEST_SCENARIO.md).

## Security and Limitations

- `.env` and `credentials.json` are secret files. They must not be published or committed to Git history; leaked RPC and Service Account keys must be revoked and regenerated immediately.
- The initial 3-minute dividend period is suitable for demonstrations, but on a live network the administrator should increase it through a `setPeriodDuration` transaction.
- The oracle wallet pays the transaction fees for direct payouts. As the number of investors grows, processing all batches may take longer than the configured period; in that case, the next period is closed only after the previous batches have been processed. Deferred amounts do not block the next period.
- The KTU token holder list retains all historical recipients, so processing it becomes more expensive as it grows, even for addresses that no longer hold KTU tokens. A larger system should consider a claim-based design, but this would require contract changes: the current contract still requires all batch addresses to be processed before the next period can close.
- The `ERC20Votes` snapshot records the previous block. A KTU token transfer in the same block as the period closure affects only the next period.
- The seller specifies the offered quantity. The contracts do not verify physical inventory or product condition, and delivery is only as reliable as the oracle's courier data and the buyer's confirmation.
- The oracle is trusted to report shipments truthfully. A false delivery record would release the payment to the seller once the confirmation window ends. There is no dispute process: an order that was shipped but is neither confirmed by the buyer nor recorded as delivered stays in escrow.
- The 10-minute shipping deadline and 5-minute confirmation window are demonstration constants in `MarketplaceBase`. A live system would use days, and changing them requires redeploying the marketplaces.
- The oracle restores events from the `OracleState` checkpoint. A suitable `ORACLE_START_BLOCK` must be specified for the initial historical import; a block that is too old increases the number of RPC requests.

## License

The Solidity files are licensed under the MIT License. The oracle package is licensed under the ISC License.
