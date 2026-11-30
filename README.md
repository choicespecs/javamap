# JavaMap

A local, offline tool that scans a Java code base and visualizes its classes, dependencies and call flow in your browser. Point it at a repo and trace what calls what, all the way from an HTTP endpoint down to the repository, without opening an IDE.

- **No dependencies.** Python 3.8+ standard library only. Nothing to `pip install`, no JDK, no build.
- **Entirely local.** It reads `.java` source files from your disk and nothing else. It never compiles, runs or uploads your code, and makes no network requests. The UI loads no CDNs or fonts, and its Content-Security-Policy only allows requests back to the local server.
- **Private to your machine.** The server binds to `127.0.0.1` and rejects requests with a foreign `Host` header (DNS-rebinding protection). State-changing requests require a JSON body, so other websites can't trigger them.

## Run it

```sh
./javamap.sh                                  # opens http://127.0.0.1:7788
./javamap.sh ~/code/order-service             # open straight into a project
./javamap.sh ~/code/order-service --port 9000 --no-browser
./javamap.sh examples/demo-shop               # try the bundled sample
```

Or run `python3 -m javamap …` from the repo root. On the home screen, type a folder path (press **Tab** to complete folder names). Recently opened projects are listed there.

### Share a report

```sh
./javamap.sh ~/code/order-service --export order-service.html      # one self-contained HTML file
./javamap.sh ~/code/order-service --export report.html --no-source # without embedding source code
./javamap.sh ~/code/order-service --json model.json                # raw model for your own tooling
```

The exported HTML works offline. Double-click it, or attach it to a ticket. It contains the model and, unless you pass `--no-source`, the source files and Call Flow value expressions. Treat reports that include source like the code itself.

## What you get

| View | What it shows |
|---|---|
| **Overview** | Size of the code base, where requests start, the most called methods, the most connected classes, and every package with a breakdown of class roles. |
| **Dependency graph** | Classes as boxes colored by role (controller, service, repository, entity, config, DTO, record, enum, interface, exception…), and arrows for **calls**, **creates** (`new`), **extends**, **implements**, **has** (field types) and **uses** (parameter / local / return types). Hover an arrow to see why two classes are connected. **Focus** on a class to see its 1–3 hop neighborhood (both directions, or only what it depends on / what uses it). Switch to the **package** level for big projects, filter by package, or show library types. Drag to pan, scroll to zoom, drag boxes to rearrange. |
| **Call flow** | Search **Classes**, **Methods**, or **All**, or start from an entry point. Trace the selected method four ways. **Call tree**: everything it calls, in execution order, expandable level by level, with line numbers that open the source. Open **Values** on a Call tree or Callers row to inspect arguments by call site and source expressions for object creation, builders, assignments, map entries, and return values. These are best-effort observations from source and can vary at runtime. **Sequence diagram**: a UML-style diagram with a lifeline per class, activation bars and arrows in call order, to any depth. **Call graph**: a left-to-right graph of the methods it reaches. **Callers**: walks backwards from a method to everything that calls it, up to the endpoints. Calls through an interface lead to the implementation (`via OrderService`). Toggles let you show library calls, trivial getters/setters, guessed calls and test code. |
| **Classes** | Package tree, and for each class: annotations, supertypes, every method with call and caller counts and override info, fields with linked types, what it depends on, what uses it, subclasses / implementations and nested types. |
| **Entry points** | HTTP endpoints (Spring MVC `@GetMapping`/`@PostMapping`/`@RequestMapping` including class-level paths, JAX-RS, servlets) listed by verb and path, plus message listeners (Kafka, RabbitMQ, JMS, SQS, `@EventListener`), `@Scheduled` jobs, `main` methods, `CommandLineRunner`s, AWS Lambda handlers and tests. |

Everything is linked: click a class to open it, a method to trace it, a line number to see the code in the source panel. Every view has its own URL (`#/p/<id>/flow?m=…&tab=seq`), so you can bookmark it. Press `/` to search all classes and methods (`Order.place` and camel-case initials like `OSI` work). While a tab is open, JavaMap notices when `.java` files change on disk and rebuilds the model by itself.

## Test Call Flow values

Run the bundled demo from the repository root.

```sh
./javamap.sh examples/demo-shop
```

1. Open **Call flow** and select **Classes** in the search dropdown. Search for `OrderResponse`, select the class, then choose `from(Order)`.
2. In **Call tree**, click **Values** on the `new OrderResponse(long, String, long)` row. Under **Fields set by this constructor**, expect these mappings from the record constructor:

   | Field | Argument at this call site |
   |---|---|
   | `id` | `order.getId()` |
   | `status` | `order.getStatus().label()` |
   | `totalCents` | `order.totalCents()` |

   Click the line beside a mapping to open the record declaration. For an explicit constructor assignment, the line opens the assignment itself.
3. Switch search to **Methods**, search for `reserve`, and select `InventoryService.reserve(List<…>)`. Click **Values** on the root row. Look for the assignment to `left` and the `stock.put` map entry with key `item.sku()` and value `left`.
4. Switch search to **All** and search for `OrderResponse`. Results include both the class and `OrderResponse.from(Order)`.

The panel shows source expressions. Runtime inputs and branches can change the values. Direct constructor parameter-to-field assignments get a field mapping. Computed assignments are shown as expressions inside the constructor.

Run the automated checks from the repository root.

```sh
python3 -m unittest discover tests
```

## How it works

JavaMap has its own small Java parser (`javamap/parser.py`). It tokenizes each file and recovers its structure: packages, imports, classes, interfaces, enums (including constant bodies), records, annotations, nested types, fields, constructors and methods. Inside method bodies it records local variable types, `new` expressions, method calls with their receiver expression and argument count, method references (`Foo::bar`), lambdas and casts.

`javamap/model.py` then resolves names across the whole project, the way the compiler would, but best effort:

- Types resolve through nested types, same-file types, single and wildcard imports, the same package, and `java.lang`.
- A call's receiver type comes from locals, parameters, fields (including inherited ones and outer-class fields), static type references, `this`/`super`, `new`, casts, array elements, lambda parameters (`orders.forEach(o -> o.ship())`), and the return types of earlier calls in a chain (`a.getB().getC().run()`).
- Methods resolve through the class hierarchy, then outer classes, then static imports. Overloads are matched by argument count. Interface and abstract calls link to their overriding implementations.
- Common frameworks are understood: Lombok (`@Data`/`@Getter`/`@Setter` accessors, `@Builder` chains, `@Slf4j` loggers), records (accessors, canonical and compact constructors), Spring Data repositories (inherited `save`/`findById`/`findAll` with the right entity types), and `Optional`/`Stream`/collection element types.
- If a receiver's type can't be determined but only one project class defines a method with that name and arity, the call is linked and marked **guess**. You can hide guesses.

Because it reads source without compiling, it can't see generated code, reflection, dependency-injection wiring beyond "interface → implementations", or types that come from library methods it doesn't model. Those calls show as library calls or `?.method`. The Overview tab reports what share of call sites resolved into project code.

Build output and tool folders (`target`, `build`, `out`, `bin`, `node_modules`, `.gradle`, `.idea`, dot-folders) are skipped. Files under `src/test`, or named `*Test.java` / `*Tests.java` / `*IT.java`, are marked as tests and hidden by default.

## Layout

```
javamap/
  parser.py        # tokenizer + structural Java parser (no dependencies)
  model.py         # cross-file name/type resolution, call graph, dependencies, entry points
  server.py        # stdlib HTTP server (127.0.0.1 only) + static HTML export
  __main__.py      # CLI
  static/          # index.html, app.js, style.css (vanilla JS + SVG, no build step)
examples/demo-shop # a small Spring-style sample project
tests/             # python3 -m unittest discover tests
javamap.sh         # launcher
```

Recent projects are saved in `~/.javamap/recent.json`. Set `JAVAMAP_HOME` to move it, and `JAVAMAP_PORT` to change the default port.
