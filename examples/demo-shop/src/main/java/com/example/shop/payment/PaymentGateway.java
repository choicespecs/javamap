package com.example.shop.payment;

public interface PaymentGateway {
    PaymentResult charge(String cardToken, long amountCents);
    void refund(long orderId, long amountCents);
}
