// SPDX-License-Identifier: MIT
pragma solidity ^0.8.36;

import {MarketplaceBase} from "./MarketplaceBase.sol";

contract WholesalerRetailer is MarketplaceBase {
    address public immutable wholesaler;

    constructor(
        address payable _dividendPool,
        address _oracle
    ) MarketplaceBase(_dividendPool, _oracle) {
        wholesaler = msg.sender;
    }

    function setRetailPrice(uint256 _productId, uint256 _newPriceWei) external {
        _setUnitPrice(_productId, _newPriceWei);
    }

    function _seller() internal view override returns (address) {
        return wholesaler;
    }

    function _requireSeller() internal view override {
        require(
            msg.sender == wholesaler,
            "Only wholesaler can perform this action"
        );
    }

    function _requireValidBuyer() internal view override {
        require(msg.sender != wholesaler, "Wholesaler cannot buy own product");
    }
}
