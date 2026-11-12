package com.example.shop.service;

import com.example.shop.domain.LineItem;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

@Service
public class InventoryService {
    private final Map<String, Integer> stock = new ConcurrentHashMap<>();

    public void reserve(List<LineItem> items) {
        for (LineItem item : items) {
            int left = available(item.sku()) - item.quantity();
            if (left < 0) {
                throw new IllegalStateException("Out of stock: " + item.sku());
            }
            stock.put(item.sku(), left);
        }
    }

    public void release(List<LineItem> items) {
        items.forEach(i -> stock.merge(i.sku(), i.quantity(), Integer::sum));
    }

    private int available(String sku) {
        return stock.getOrDefault(sku, 100);
    }
}
