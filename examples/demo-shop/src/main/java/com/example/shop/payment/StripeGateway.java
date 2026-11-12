package com.example.shop.payment;

import org.springframework.stereotype.Component;

@Component
public class StripeGateway implements PaymentGateway {
    private final StripeClient client = new StripeClient("sk_test_dummy");

    @Override
    public PaymentResult charge(String cardToken, long amountCents) {
        if (amountCents <= 0) {
            return PaymentResult.declined("empty order");
        }
        String chargeId = client.createCharge(cardToken, amountCents);
        return chargeId != null ? PaymentResult.ok() : PaymentResult.declined("card declined");
    }

    @Override
    public void refund(long orderId, long amountCents) {
        client.refund(String.valueOf(orderId), amountCents);
    }

    static class StripeClient {
        private final String apiKey;

        StripeClient(String apiKey) {
            this.apiKey = apiKey;
        }

        String createCharge(String token, long cents) {
            return token.isBlank() ? null : "ch_" + cents;
        }

        void refund(String ref, long cents) {
            // pretend to call the remote API
        }
    }
}
