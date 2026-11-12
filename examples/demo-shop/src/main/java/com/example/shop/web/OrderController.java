package com.example.shop.web;

import com.example.shop.domain.Order;
import com.example.shop.domain.OrderRequest;
import com.example.shop.service.OrderService;
import org.springframework.web.bind.annotation.*;

import java.util.List;

@RestController
@RequestMapping("/api/orders")
public class OrderController {

    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @PostMapping
    public OrderResponse place(@RequestBody OrderRequest request) {
        Order order = orderService.placeOrder(request);
        return OrderResponse.from(order);
    }

    @GetMapping("/{id}")
    public OrderResponse get(@PathVariable long id) {
        return OrderResponse.from(orderService.findOrder(id));
    }

    @GetMapping
    public List<OrderResponse> list() {
        return orderService.recentOrders().stream().map(OrderResponse::from).toList();
    }

    @PostMapping("/{id}/cancel")
    public void cancel(@PathVariable long id) {
        orderService.cancel(id);
    }
}
