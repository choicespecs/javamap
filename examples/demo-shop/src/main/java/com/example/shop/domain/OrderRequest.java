package com.example.shop.domain;

import java.util.List;

public record OrderRequest(String customerEmail, List<LineItem> items, String cardToken) {
    public OrderRequest {
        if (items == null || items.isEmpty()) {
            throw new IllegalArgumentException("order needs items");
        }
    }
}
