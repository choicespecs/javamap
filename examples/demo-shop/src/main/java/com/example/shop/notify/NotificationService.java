package com.example.shop.notify;

import com.example.shop.domain.Order;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

@Service
public class NotificationService {
    private final EmailSender email;

    public NotificationService(EmailSender email) {
        this.email = email;
    }

    public void orderPlaced(Order order) {
        email.send(order.getCustomerEmail(), "Order confirmed", render(order));
    }

    public void orderCancelled(Order order) {
        email.send(order.getCustomerEmail(), "Order cancelled", render(order));
    }

    @Scheduled(cron = "0 0 * * * *")
    public void flushOutbox() {
        email.flush();
    }

    private String render(Order order) {
        return "Order #" + order.getId() + " total " + order.totalCents();
    }
}
