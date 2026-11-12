package com.example.shop;

import com.example.shop.domain.LineItem;
import com.example.shop.domain.OrderRequest;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertThrows;

class OrderServiceImplTest {
    @Test
    void rejectsEmptyOrders() {
        assertThrows(IllegalArgumentException.class, () -> new OrderRequest("a@b.c", List.of(), "tok"));
    }

    @Test
    void subtotalMultiplies() {
        LineItem item = new LineItem("sku", 3, 250);
        assert item.subtotal() == 750;
    }
}
