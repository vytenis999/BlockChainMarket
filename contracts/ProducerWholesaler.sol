// SPDX-License-Identifier: MIT
pragma solidity ^0.8.36;

import {MarketplaceBase} from "./MarketplaceBase.sol";

contract ProducerWholesaler is MarketplaceBase {
    address public immutable producer;

    constructor(
        address payable _dividendPool,
        address _oracle
    ) MarketplaceBase(_dividendPool, _oracle) {
        producer = msg.sender;
    }

    function setWholesalePrice(
        uint256 _productId,
        uint256 _newPriceWei
    ) external {
        _setUnitPrice(_productId, _newPriceWei);
    }

    function _seller() internal view override returns (address) {
        return producer;
    }

    function _requireSeller() internal view override {
        require(
            msg.sender == producer,
            "Only producer can perform this action"
        );
    }

    function _requireValidBuyer() internal view override {
        require(msg.sender != producer, "Producer cannot buy own product");
    }
}
