package com.example.shop.domain;

public enum OrderStatus {
    NEW("New") {
        @Override
        public OrderStatus next() { return PAID; }
    },
    PAID("Paid") {
        @Override
        public OrderStatus next() { return SHIPPED; }
    },
    SHIPPED("Shipped"),
    CANCELLED("Cancelled");

    private final String label;

    OrderStatus(String label) {
        this.label = label;
    }

    public String label() {
        return label;
    }

    public OrderStatus next() {
        return this;
    }
}
