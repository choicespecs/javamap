package com.example.shop.web;

import com.example.shop.domain.Order;

public record OrderResponse(long id, String status, long totalCents) {
    public static OrderResponse from(Order order) {
        return new OrderResponse(order.getId(), order.getStatus().label(), order.totalCents());
    }
}
