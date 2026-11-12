"""Run with:  python3 -m unittest discover tests"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from javamap.model import build_model  # noqa: E402
from javamap.parser import parse_source  # noqa: E402

DEMO = os.path.join(os.path.dirname(__file__), "..", "examples", "demo-shop")


class ParserTest(unittest.TestCase):
    def test_structure(self):
        src = """
        package a.b;
        import java.util.List;
        @Service
        public class Foo<T> extends Base implements Runnable, java.io.Closeable {
            private final List<String> names = new ArrayList<>();
            int x, y = 2;
            public Foo(int x) { this.x = x; init(); }
            @Override public void run() { names.forEach(n -> helper.go(n)); }
            static <R> R make(Class<R> c) { return null; }
            enum Kind { A { void f() {} }, B; }
            record P(int a, String b) {}
            interface I { default void d() { run(); } }
        }
        """
        r = parse_source(src)
        self.assertEqual(r["package"], "a.b")
        self.assertEqual(r["errors"], [])
        foo = r["types"][0]
        self.assertEqual(foo["name"], "Foo")
        self.assertEqual([t["name"] for t in foo["implements"]], ["Runnable", "java.io.Closeable"])
        self.assertEqual(sorted(f["name"] for f in foo["fields"]), ["names", "x", "y"])
        names = [m["name"] for m in foo["methods"]]
        for n in ("Foo", "run", "make", "<init>"):
            self.assertIn(n, names)
        self.assertEqual(sorted(t["name"] for t in foo["types"]), ["I", "Kind", "P"])

    def test_calls_and_receivers(self):
        r = parse_source("class A { void m() { svc.find(1, new HashMap<String, Integer>()).get().save(x); Foo::bar; } }")
        calls = r["types"][0]["methods"][0]["body"]["calls"]
        find = next(c for c in calls if c.get("name") == "find")
        self.assertEqual(find["argc"], 2)
        self.assertEqual(find["recv"], {"k": "name", "name": "svc"})
        save = next(c for c in calls if c.get("name") == "save")
        self.assertEqual(save["recv"]["k"], "call")
        self.assertTrue(any(c.get("ref") and c.get("name") == "bar" for c in calls))


class ModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = build_model(DEMO)
        cls.calls = {(c["f"].split(".")[-1], c.get("t", "").split(".")[-1]) for c in cls.m["calls"]}

    def has(self, f, t):
        self.assertIn((f, t), self.calls)

    def test_no_parse_errors(self):
        self.assertEqual(self.m["stats"]["parseErrors"], 0)

    def test_field_and_interface_calls(self):
        self.has("OrderController#place(OrderRequest)", "OrderService#placeOrder(OrderRequest)")
        self.has("OrderServiceImpl#placeOrder(OrderRequest)", "PaymentGateway#charge(String,long)")

    def test_lombok_and_records(self):
        self.has("OrderServiceImpl#placeOrder(OrderRequest)", "Order#setCustomerEmail(String)")
        self.has("OrderServiceImpl#placeOrder(OrderRequest)", "OrderRequest#items()")

    def test_lambda_param_and_chains(self):
        self.has("InventoryService#release(List)", "LineItem#sku()")
        self.has("Order#totalCents()", "LineItem#subtotal()")

    def test_overrides_and_entries(self):
        ms = {m["id"].split(".")[-1]: m for m in self.m["methods"]}
        self.assertEqual(ms["OrderServiceImpl#cancel(long)"]["overrides"].split(".")[-1], "OrderService#cancel(long)")
        self.assertEqual(ms["OrderController#get(long)"]["entry"]["label"], "GET /api/orders/{id}")
        self.assertEqual(ms["ShopApplication#main(String[])"]["entry"]["type"], "main")
        self.assertEqual(ms["NotificationService#flushOutbox()"]["entry"]["type"], "scheduled")

    def test_roles(self):
        roles = {c["simple"]: c["role"] for c in self.m["classes"]}
        self.assertEqual(roles["OrderController"], "controller")
        self.assertEqual(roles["OrderRepository"], "repository")
        self.assertEqual(roles["Order"], "entity")


if __name__ == "__main__":
    unittest.main()
