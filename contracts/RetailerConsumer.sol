// SPDX-License-Identifier: MIT
pragma solidity ^0.8.36;

import {MarketplaceBase} from "./MarketplaceBase.sol";

contract RetailerConsumer is MarketplaceBase {
    address public immutable retailer;

    constructor(
        address payable _dividendPool,
        address _oracle
    ) MarketplaceBase(_dividendPool, _oracle) {
        retailer = msg.sender;
    }

    function setProductPrice(
        uint256 _productId,
        uint256 _newPriceWei
    ) external {
        _setUnitPrice(_productId, _newPriceWei);
    }

    function _seller() internal view override returns (address) {
        return retailer;
    }

    function _requireSeller() internal view override {
        require(
            msg.sender == retailer,
            "Only retailer can perform this action"
        );
    }

    function _requireValidBuyer() internal view override {
        require(msg.sender != retailer, "Retailer cannot buy own product");
    }
}
