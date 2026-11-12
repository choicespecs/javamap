package com.example.shop.service;

import com.example.shop.domain.Order;
import com.example.shop.domain.OrderRequest;

import java.util.List;

public interface OrderService {
    Order placeOrder(OrderRequest request);
    Order findOrder(long id);
    List<Order> recentOrders();
    void cancel(long id);
}
