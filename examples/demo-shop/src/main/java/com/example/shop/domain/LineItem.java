package com.example.shop.domain;

public record LineItem(String sku, int quantity, long unitCents) {
    public long subtotal() {
        return unitCents * quantity;
    }
}
