package com.example.shop.notify;

import org.springframework.stereotype.Component;

import java.util.ArrayDeque;
import java.util.Deque;

@Component
public class EmailSender {
    private final Deque<String> outbox = new ArrayDeque<>();

    public void send(String to, String subject, String body) {
        outbox.add(to + "|" + subject + "|" + body);
    }

    public void flush() {
        while (!outbox.isEmpty()) {
            deliver(outbox.poll());
        }
    }

    private void deliver(String message) {
        System.out.println("sending " + message);
    }
}
