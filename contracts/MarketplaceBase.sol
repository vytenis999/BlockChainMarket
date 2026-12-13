// SPDX-License-Identifier: MIT
pragma solidity ^0.8.36;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

abstract contract MarketplaceBase is ReentrancyGuard {
    uint256 public constant DIVIDEND_FEE_PERCENT = 5;
    uint256 public constant SHIPPING_DEADLINE = 10 minutes;
    uint256 public constant CONFIRMATION_WINDOW = 5 minutes;
    uint256 public constant MAX_LOCATION_LENGTH = 100;

    address payable public immutable dividendPool;
    address public immutable oracle;

    enum OrderStatus {
        None,
        Paid,
        Shipped,
        InTransit,
        Delivered,
        Completed,
        Cancelled
    }

    struct Listing {
        uint256 unitPriceWei;
        uint256 availableQuantity;
        bool active;
    }

    struct Order {
        uint256 productId;
        uint256 quantity;
        uint256 productPrice;
        uint256 dividendFee;
        address buyer;
        OrderStatus status;
        uint64 createdAt;
        uint64 deliveredAt;
    }

    mapping(uint256 => Listing) public listings;
    mapping(uint256 => Order) public orders;
    mapping(address => uint256) public pendingPayments;

    uint256 public orderCount;

    event ProductListed(
        uint256 indexed productId,
        uint256 availableQuantity,
        uint256 unitPriceWei
    );

    event OrderStatusChanged(
        uint256 indexed orderId,
        uint256 indexed productId,
        address indexed buyer,
        address seller,
        uint256 quantity,
        OrderStatus status,
        string location
    );

    event OrderCompleted(
        uint256 indexed orderId,
        uint256 indexed productId,
        address indexed buyer,
        address seller,
        uint256 quantity,
        uint256 productPrice,
        uint256 dividendFee,
        address dividendPool,
        bool autoReleased
    );

    event PaymentDeferred(address indexed recipient, uint256 amount);

    event PaymentWithdrawn(address indexed recipient, uint256 amount);

    constructor(address payable _dividendPool, address _oracle) {
        require(_dividendPool != address(0), "Invalid dividend pool address");
        require(_oracle != address(0), "Invalid oracle address");

        dividendPool = _dividendPool;
        oracle = _oracle;
    }

    modifier onlyOracle() {
        require(msg.sender == oracle, "Only oracle can perform this action");
        _;
    }

    function listProduct(
        uint256 _productId,
        uint256 _quantity,
        uint256 _unitPriceWei
    ) external {
        _requireSeller();

        require(_quantity > 0, "Quantity must be greater than zero");
        require(_unitPriceWei > 0, "Price must be greater than zero");

        listings[_productId] = Listing({
            unitPriceWei: _unitPriceWei,
            availableQuantity: _quantity,
            active: true
        });

        emit ProductListed(_productId, _quantity, _unitPriceWei);
    }

    function calculatePayment(
        uint256 _productId,
        uint256 _quantity
    )
        external
        view
        returns (
            uint256 productPrice,
            uint256 dividendFee,
            uint256 totalPayment
        )
    {
        Listing memory listing = listings[_productId];

        require(listing.active, "Product is not listed");

        return _calculatePayment(listing.unitPriceWei, _quantity);
    }

    function getListing(
        uint256 _productId
    )
        external
        view
        returns (uint256 unitPriceWei, uint256 availableQuantity, bool active)
    {
        Listing memory listing = listings[_productId];

        return (
            listing.unitPriceWei,
            listing.availableQuantity,
            listing.active
        );
    }

    function buyProduct(
        uint256 _productId,
        uint256 _quantity
    ) external payable nonReentrant returns (uint256 orderId) {
        Listing storage listing = listings[_productId];

        require(listing.active, "Product is not for sale");
        _requireValidBuyer();
        require(_quantity > 0, "Quantity must be greater than zero");
        require(
            listing.availableQuantity >= _quantity,
            "Not enough listed quantity"
        );

        (
            uint256 productPrice,
            uint256 dividendFee,
            uint256 totalPayment
        ) = _calculatePayment(listing.unitPriceWei, _quantity);

        require(msg.value == totalPayment, "Incorrect ETH payment");

        listing.availableQuantity -= _quantity;

        if (listing.availableQuantity == 0) {
            listing.active = false;
        }

        orderId = ++orderCount;
        orders[orderId] = Order({
            productId: _productId,
            quantity: _quantity,
            productPrice: productPrice,
            dividendFee: dividendFee,
            buyer: msg.sender,
            status: OrderStatus.Paid,
            createdAt: uint64(block.timestamp),
            deliveredAt: 0
        });

        _emitStatusChanged(orderId, "Payment held in escrow");
    }

    function shipOrder(uint256 _orderId, string calldata _location) external {
        _requireSeller();

        Order storage order = _getOrder(_orderId);

        require(
            order.status == OrderStatus.Paid,
            "Order is not awaiting shipment"
        );

        order.status = OrderStatus.Shipped;

        _emitStatusChanged(_orderId, _validLocation(_location));
    }

    function recordInTransit(
        uint256 _orderId,
        string calldata _location
    ) external onlyOracle {
        Order storage order = _getOrder(_orderId);

        _requireInTransit(order);

        order.status = OrderStatus.InTransit;

        _emitStatusChanged(_orderId, _validLocation(_location));
    }

    function recordDelivery(
        uint256 _orderId,
        string calldata _location
    ) external onlyOracle {
        Order storage order = _getOrder(_orderId);

        _requireInTransit(order);

        order.status = OrderStatus.Delivered;
        order.deliveredAt = uint64(block.timestamp);

        _emitStatusChanged(_orderId, _validLocation(_location));
    }

    function confirmReceipt(uint256 _orderId) external nonReentrant {
        Order storage order = _getOrder(_orderId);

        require(msg.sender == order.buyer, "Only buyer can confirm receipt");
        require(
            order.status == OrderStatus.Delivered ||
                order.status == OrderStatus.Shipped ||
                order.status == OrderStatus.InTransit,
            "Order is not on its way"
        );

        _completeOrder(_orderId, order, false);
    }

    function releaseExpiredOrder(uint256 _orderId) external nonReentrant {
        Order storage order = _getOrder(_orderId);

        require(
            order.status == OrderStatus.Delivered,
            "Order is not delivered"
        );
        require(
            block.timestamp >= order.deliveredAt + CONFIRMATION_WINDOW,
            "Confirmation window is still open"
        );

        _completeOrder(_orderId, order, true);
    }

    function cancelOrder(uint256 _orderId) external nonReentrant {
        Order storage order = _getOrder(_orderId);

        require(order.status == OrderStatus.Paid, "Order cannot be cancelled");

        if (msg.sender != _seller()) {
            require(
                msg.sender == order.buyer,
                "Only seller or buyer can cancel"
            );
            require(
                block.timestamp >= order.createdAt + SHIPPING_DEADLINE,
                "Shipping deadline has not passed"
            );
        }

        order.status = OrderStatus.Cancelled;

        _restoreListingQuantity(order.productId, order.quantity);

        _emitStatusChanged(_orderId, "Order cancelled and payment refunded");

        _sendOrDefer(order.buyer, order.productPrice + order.dividendFee);
    }

    function withdrawPayments() external nonReentrant {
        uint256 amount = pendingPayments[msg.sender];

        require(amount > 0, "No payment available");

        pendingPayments[msg.sender] = 0;

        (bool success, ) = payable(msg.sender).call{value: amount}("");

        require(success, "Payment withdrawal failed");

        emit PaymentWithdrawn(msg.sender, amount);
    }

    function _setUnitPrice(uint256 _productId, uint256 _newPriceWei) internal {
        _requireSeller();

        require(listings[_productId].active, "Product is not listed");
        require(_newPriceWei > 0, "Price must be greater than zero");

        listings[_productId].unitPriceWei = _newPriceWei;
    }

    function _completeOrder(
        uint256 _orderId,
        Order storage _order,
        bool _autoReleased
    ) private {
        _order.status = OrderStatus.Completed;

        _emitStatusChanged(
            _orderId,
            _autoReleased
                ? "Payment released after confirmation window"
                : "Receipt confirmed by buyer"
        );

        emit OrderCompleted(
            _orderId,
            _order.productId,
            _order.buyer,
            _seller(),
            _order.quantity,
            _order.productPrice,
            _order.dividendFee,
            dividendPool,
            _autoReleased
        );

        _sendOrDefer(_seller(), _order.productPrice);

        if (_order.dividendFee > 0) {
            (bool feePaid, ) = dividendPool.call{value: _order.dividendFee}("");
            require(feePaid, "Dividend fee payment failed");
        }
    }

    function _restoreListingQuantity(
        uint256 _productId,
        uint256 _quantity
    ) private {
        Listing storage listing = listings[_productId];

        unchecked {
            uint256 restored = listing.availableQuantity + _quantity;

            listing.availableQuantity =
                restored < _quantity ? type(uint256).max : restored;
        }

        listing.active = true;
    }

    function _sendOrDefer(address _recipient, uint256 _amount) private {
        (bool success, ) = payable(_recipient).call{value: _amount}("");

        if (!success) {
            pendingPayments[_recipient] += _amount;

            emit PaymentDeferred(_recipient, _amount);
        }
    }

    function _emitStatusChanged(
        uint256 _orderId,
        string memory _location
    ) private {
        Order storage order = orders[_orderId];

        emit OrderStatusChanged(
            _orderId,
            order.productId,
            order.buyer,
            _seller(),
            order.quantity,
            order.status,
            _location
        );
    }

    function _getOrder(
        uint256 _orderId
    ) private view returns (Order storage order) {
        order = orders[_orderId];

        require(order.status != OrderStatus.None, "Order does not exist");
    }

    function _requireInTransit(Order storage _order) private view {
        require(
            _order.status == OrderStatus.Shipped ||
                _order.status == OrderStatus.InTransit,
            "Order is not in transit"
        );
    }

    function _validLocation(
        string calldata _location
    ) private pure returns (string calldata) {
        uint256 length = bytes(_location).length;

        require(
            length > 0 && length <= MAX_LOCATION_LENGTH,
            "Location must be 1-100 bytes"
        );

        return _location;
    }

    function _calculatePayment(
        uint256 _unitPriceWei,
        uint256 _quantity
    )
        private
        pure
        returns (
            uint256 productPrice,
            uint256 dividendFee,
            uint256 totalPayment
        )
    {
        productPrice = _unitPriceWei * _quantity;
        dividendFee = (productPrice * DIVIDEND_FEE_PERCENT) / 100;
        totalPayment = productPrice + dividendFee;
    }

    function _seller() internal view virtual returns (address);

    function _requireSeller() internal view virtual;

    function _requireValidBuyer() internal view virtual;
}
