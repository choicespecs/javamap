"""Run with:  python3 -m unittest discover tests"""
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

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
        self.assertEqual(find["args"], ["1", "new HashMap<String, Integer>()"])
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

    def test_call_flow_values(self):
        with TemporaryDirectory() as root:
            Path(root, "Example.java").write_text("""
                import java.util.HashMap;
                import java.util.Map;
                class Example {
                    int count;
                    Object run() {
                        var map = new HashMap<String, Object>();
                        this.count += 2;
                        var item = Item.builder().name("a,b").build();
                        item.setName("x");
                        map.put("first", item);
                        map.put("second", new Item());
                        send(new Item(), Map.of("left", count, "right", item));
                        send(item, map);
                        return map;
                    }
                    void send(Item item, Map data) {}
                }
                @Builder class Item { void setName(String name) {} }
            """, encoding="utf-8")
            model = build_model(root)

        method = next(m for m in model["methods"] if m["name"] == "run")
        values = method["values"]
        self.assertEqual([(v["label"], v["op"], v["value"]) for v in values if v["kind"] == "assignment"][1],
                         ("this.count", "+=", "2"))
        self.assertEqual([(v["key"], v["value"]) for v in values if v["kind"] == "map"],
                         [('"first"', "item"), ('"second"', "new Item()"), ('"left"', "count"), ('"right"', "item")])
        self.assertTrue(any(v["kind"] == "object" and v["label"] == "Item" for v in values))
        self.assertTrue(any(v["kind"] == "build" and v["type"] == "Item" for v in values))
        self.assertTrue(any(v["kind"] == "builder" and v["args"] == ['"a,b"'] for v in values))
        self.assertTrue(any(v["kind"] == "setter" and v["args"] == ['"x"'] for v in values))
        self.assertEqual(values[-1]["value"], "map")
        calls = [c for c in model["calls"] if c.get("t", "").startswith("Example#send(")]
        self.assertEqual([c["args"] for c in calls],
                         [["new Item()", 'Map.of("left", count, "right", item)'], ["item", "map"]])

    def test_constructor_field_bindings(self):
        with TemporaryDirectory() as root:
            Path(root, "Receipt.java").write_text("""
                class Receipt {
                    int totalCents;
                    String customer;
                    int adjusted;
                    Receipt(String name, int amount, int adjustment) {
                        this.totalCents = amount;
                        customer = name;
                        adjustment += 1;
                        this.adjusted = adjustment;
                    }
                }
                record Note(String text) {}
            """, encoding="utf-8")
            model = build_model(root)

        constructors = {m["name"]: m for m in model["methods"] if m["kind"] == "ctor"}
        self.assertEqual([(v["field"], v["parameter"]) for v in constructors["Receipt"]["constructorFields"]],
                         [("totalCents", 1), ("customer", 0)])
        self.assertEqual([(v["field"], v["parameter"]) for v in constructors["Note"]["constructorFields"]],
                         [("text", 0)])


if __name__ == "__main__":
    unittest.main()
