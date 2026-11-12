package com.example.shop.domain;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import lombok.Data;

import java.util.ArrayList;
import java.util.List;

@Data
@Entity
public class Order {
    @Id
    private long id;
    private String customerEmail;
    private OrderStatus status = OrderStatus.NEW;
    private List<LineItem> items = new ArrayList<>();

    public long totalCents() {
        long total = 0;
        for (LineItem item : items) {
            total += item.subtotal();
        }
        return total;
    }

    public void advance() {
        this.status = status.next();
    }
}
