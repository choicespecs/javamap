package com.example.shop.service;

import com.example.shop.domain.Order;
import com.example.shop.domain.OrderRequest;
import com.example.shop.domain.OrderStatus;
import com.example.shop.notify.NotificationService;
import com.example.shop.payment.PaymentGateway;
import com.example.shop.payment.PaymentResult;
import com.example.shop.repo.OrderRepository;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;

@Slf4j
@Service
public class OrderServiceImpl implements OrderService {

    private final OrderRepository orders;
    private final InventoryService inventory;
    private final PaymentGateway payments;
    private final NotificationService notifications;

    public OrderServiceImpl(OrderRepository orders, InventoryService inventory,
                            PaymentGateway payments, NotificationService notifications) {
        this.orders = orders;
        this.inventory = inventory;
        this.payments = payments;
        this.notifications = notifications;
    }

    @Override
    @Transactional
    public Order placeOrder(OrderRequest request) {
        inventory.reserve(request.items());
        Order order = new Order();
        order.setCustomerEmail(request.customerEmail());
        order.setItems(request.items());

        PaymentResult result = payments.charge(request.cardToken(), order.totalCents());
        if (!result.approved()) {
            inventory.release(request.items());
            throw new IllegalStateException("Payment declined: " + result.message());
        }
        order.advance();
        Order saved = orders.save(order);
        notifications.orderPlaced(saved);
        log.info("Placed order {}", saved.getId());
        return saved;
    }

    @Override
    public Order findOrder(long id) {
        return orders.findById(id).orElseThrow(() -> new OrderNotFoundException(id));
    }

    @Override
    public List<Order> recentOrders() {
        return orders.findTop20ByOrderByIdDesc();
    }

    @Override
    @Transactional
    public void cancel(long id) {
        Order order = findOrder(id);
        payments.refund(order.getId(), order.totalCents());
        inventory.release(order.getItems());
        order.setStatus(OrderStatus.CANCELLED);
        notifications.orderCancelled(orders.save(order));
    }
}
