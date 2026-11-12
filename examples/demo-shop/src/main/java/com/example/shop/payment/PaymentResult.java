package com.example.shop.payment;

public record PaymentResult(boolean approved, String message) {
    public static PaymentResult ok() { return new PaymentResult(true, "ok"); }
    public static PaymentResult declined(String why) { return new PaymentResult(false, why); }
}
