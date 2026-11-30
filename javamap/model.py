"""Builds a linked model of a Java code base from parsed files.

The model contains classes, methods, resolved method calls and class-level
dependencies. Resolution is best-effort static analysis without a compiler:
receiver types are inferred from locals, parameters, fields (including
inherited and Lombok-generated ones), static type references, ``new``
expressions and the return types of earlier calls in a chain.
"""

import hashlib
import os
import time
from collections import defaultdict

from .parser import PRIMITIVES, flatten, parse_source, type_str

SKIP_DIRS = {".git", ".hg", ".svn", "target", "build", "out", "bin", "node_modules", ".gradle",
             ".idea", ".mvn", ".vscode", ".settings", "__pycache__", ".javamap"}
MAX_FILE = 2 * 1024 * 1024

JAVA_LANG = {
    "Object", "String", "StringBuilder", "StringBuffer", "Integer", "Long", "Short", "Byte",
    "Double", "Float", "Boolean", "Character", "Number", "Math", "System", "Thread", "Runnable",
    "Exception", "RuntimeException", "Error", "Throwable", "IllegalArgumentException",
    "IllegalStateException", "NullPointerException", "UnsupportedOperationException", "Class",
    "Enum", "Record", "Iterable", "Comparable", "CharSequence", "Void", "Override", "Deprecated",
    "FunctionalInterface", "SuppressWarnings", "SafeVarargs", "AutoCloseable", "Cloneable",
    "InterruptedException", "IndexOutOfBoundsException", "ArithmeticException", "ClassCastException",
    "ThreadLocal", "StackTraceElement", "Process", "Runtime",
}
# Types too common to be interesting as dependencies.
BORING_EXTERNAL = {
    "Object", "String", "Integer", "Long", "Short", "Byte", "Double", "Float", "Boolean",
    "Character", "Number", "Void", "Override", "Deprecated", "SuppressWarnings", "Class",
    "StringBuilder", "CharSequence", "Math", "System",
}
# Method names that are far too generic to guess a target for when the receiver is unknown.
COMMON_NAMES = {
    "get", "set", "put", "add", "remove", "contains", "size", "isEmpty", "equals", "hashCode",
    "toString", "of", "apply", "accept", "test", "run", "call", "build", "builder", "stream", "map",
    "filter", "collect", "forEach", "orElse", "orElseThrow", "ifPresent", "valueOf", "name",
    "ordinal", "values", "length", "append", "format", "close", "start", "stop", "clear", "next",
    "hasNext", "iterator", "keySet", "entrySet", "getKey", "getValue", "compareTo", "getClass",
    "println", "print", "info", "debug", "warn", "error", "trace", "isPresent", "findFirst",
    "sorted", "reduce", "count", "join", "split", "trim", "substring", "charAt", "toList",
    "addAll", "containsKey", "getOrDefault", "computeIfAbsent", "putIfAbsent", "min", "max",
    "sum", "anyMatch", "allMatch", "noneMatch", "flatMap", "distinct", "limit", "skip", "peek",
    "save", "delete", "findAll", "findById", "update", "execute", "handle", "process", "init",
    "getId", "setId", "getName", "setName", "send", "write", "read", "load", "create", "validate",
    "convert", "parse", "copy", "reset", "wait", "notify", "notifyAll", "clone", "finalize",
    "getMessage", "printStackTrace", "then", "when", "thenReturn", "verify", "assertEquals",
}

JDK_MAPS = {"Map", "HashMap", "LinkedHashMap", "TreeMap", "ConcurrentHashMap", "ConcurrentMap",
            "SortedMap", "NavigableMap", "ConcurrentNavigableMap", "ConcurrentSkipListMap",
            "Hashtable", "WeakHashMap", "IdentityHashMap", "EnumMap", "Properties"}

ELEM_RET = {"get", "orElse", "orElseThrow", "orElseGet", "getFirst", "getLast", "next", "poll", "pop",
            "peek", "element", "first", "last", "join", "getNow", "take", "pollFirst", "pollLast",
            "removeFirst", "removeLast", "peekFirst", "peekLast"}
STREAM_KEEP = {"stream", "parallelStream", "filter", "sorted", "distinct", "limit", "skip", "takeWhile",
               "dropWhile", "parallel", "sequential", "unordered", "onClose"}
OPTIONAL_RET = {"findFirst", "findAny", "min", "max", "or"}
LIST_RET = {"toList", "subList", "reversed", "copyOf"}

STEREOTYPES = [
    ("controller", {"RestController", "Controller", "Path", "WebServlet", "RepositoryRestResource"}),
    ("service", {"Service"}),
    ("repository", {"Repository", "Mapper", "Dao"}),
    ("config", {"Configuration", "SpringBootApplication", "EnableAutoConfiguration", "ConfigurationProperties"}),
    ("entity", {"Entity", "Table", "Document", "Embeddable", "MappedSuperclass"}),
    ("component", {"Component", "Named", "ApplicationScoped", "RequestScoped", "Singleton", "Stateless"}),
]
REPO_SUPERS = {"JpaRepository", "CrudRepository", "PagingAndSortingRepository", "MongoRepository",
               "ReactiveCrudRepository", "JpaSpecificationExecutor", "R2dbcRepository", "ListCrudRepository"}
HTTP_ANN = {"GetMapping": "GET", "PostMapping": "POST", "PutMapping": "PUT", "DeleteMapping": "DELETE",
            "PatchMapping": "PATCH", "RequestMapping": "", "GET": "GET", "POST": "POST", "PUT": "PUT",
            "DELETE": "DELETE", "PATCH": "PATCH"}
LISTENER_ANN = {"KafkaListener", "RabbitListener", "JmsListener", "SqsListener", "EventListener",
                "StreamListener", "TransactionalEventListener", "Incoming", "MessageMapping",
                "SubscribeMapping", "ServiceActivator"}
SCHEDULE_ANN = {"Scheduled", "Schedule", "Schedules"}
TEST_ANN = {"Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate"}
LOG_ANN = {"Slf4j", "Log4j2", "Log4j", "Log", "CommonsLog", "XSlf4j", "JBossLog", "Flogger"}


def is_test_path(rel):
    p = "/" + rel.replace(os.sep, "/")
    base = os.path.basename(rel)
    return ("/src/test/" in p or "/test/" in p or "/tests/" in p or base.endswith("Test.java")
            or base.endswith("Tests.java") or base.endswith("IT.java"))


def find_java_files(root):
    out = []
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in SKIP_DIRS and not x.startswith("."))
        for f in sorted(files):
            if f.endswith(".java") and f != "module-info.java" and f != "package-info.java":
                full = os.path.join(d, f)
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                if st.st_size <= MAX_FILE:
                    out.append((full, st.st_mtime, st.st_size))
    return out


def fingerprint(files):
    h = hashlib.sha1()
    for full, mt, sz in files:
        h.update(("%s|%s|%s\n" % (full, mt, sz)).encode("utf-8", "replace"))
    return h.hexdigest()


_PARSE_CACHE = {}


def parse_file_cached(full, mtime, size):
    key = (full, mtime, size)
    hit = _PARSE_CACHE.get(full)
    if hit and hit[0] == key:
        return hit[1]
    with open(full, "rb") as f:
        text = f.read().decode("utf-8", errors="replace")
    res = parse_source(text, full)
    _PARSE_CACHE[full] = (key, res)
    return res


def base_name(name):
    """Strip a qualified name to its last segment."""
    return name.rsplit(".", 1)[-1]


class Cls(object):
    def __init__(self, td, fqn, file_ctx, outer):
        self.td = td
        self.id = fqn
        self.simple = td["name"]
        self.kind = td["kind"]
        self.outer = outer
        self.ctx = file_ctx
        self.nested = {}
        self.fields = {}
        self.methods = []
        self.supers = None
        self.ext_supers = []
        self.tparams = set(td["tparams"])
        self.display = fqn[len(file_ctx["package"]) + 1:] if file_ctx["package"] else fqn


class Builder(object):
    def __init__(self, root):
        self.root = os.path.realpath(root)
        self.classes = {}
        self.by_simple = defaultdict(list)
        self.methods = {}
        self.methods_by_name = defaultdict(list)
        self.files = []
        self._type_cache = {}
        self.calls = []
        self.deps = defaultdict(int)
        self.errors = 0

    # ---------------------------------------------------------- collection
    def load(self, files):
        for full, mt, sz in files:
            rel = os.path.relpath(full, self.root)
            try:
                res = parse_file_cached(full, mt, sz)
            except Exception as e:  # noqa - never let one bad file kill a scan
                self.files.append({"path": rel, "pkg": "", "lines": 0, "classes": [],
                                   "errors": ["could not parse: %s" % e], "test": is_test_path(rel)})
                continue
            ctx = {
                "package": res["package"], "path": rel, "test": is_test_path(rel),
                "imports": {base_name(i): i for i in res["imports"]},
                "wildcards": res["wildcards"], "static": res["staticImports"], "top": {},
            }
            finfo = {"path": rel, "pkg": res["package"], "lines": res["lines"], "classes": [],
                     "errors": res["errors"][:5], "test": ctx["test"]}
            self.errors += len(res["errors"])
            for td in res["types"]:
                fq = (res["package"] + "." if res["package"] else "") + td["name"]
                ctx["top"][td["name"]] = fq
            for td in res["types"]:
                fq = (res["package"] + "." if res["package"] else "") + td["name"]
                self._add_class(td, fq, ctx, None, finfo)
            self.files.append(finfo)

    def _add_class(self, td, fqn, ctx, outer, finfo):
        if fqn in self.classes:
            fqn = "%s@%s" % (fqn, os.path.dirname(ctx["path"]))
        c = Cls(td, fqn, ctx, outer)
        self.classes[fqn] = c
        self.by_simple[c.simple].append(c)
        finfo["classes"].append(fqn)
        if outer is not None:
            outer.nested[c.simple] = fqn
            c.display = outer.display + "." + c.simple
        for f in td["fields"]:
            c.fields.setdefault(f["name"], f)
        for comp in td["components"]:
            c.fields.setdefault(comp["name"], {"name": comp["name"], "type": comp["type"],
                                               "line": td["line"], "mods": ["private", "final"],
                                               "annotations": [], "component": True})
        for sub in td["types"]:
            self._add_class(sub, fqn + "." + sub["name"], ctx, c, finfo)
        return c

    # ---------------------------------------------------------- type resolution
    def resolve_name(self, name, cls, method=None):
        """Resolve a type name used inside `cls`.

        Returns ('p', fqn) for project classes, ('x', label) for external
        types, or None for primitives / type variables / unknowns.
        """
        if not name or name in PRIMITIVES or name in ("var", "?"):
            return None
        if method is not None and name in method.get("tparams", ()):
            return None
        key = (cls.id if cls else None, name)
        if key in self._type_cache and not (method and method.get("tparams")):
            return self._type_cache[key]
        r = self._resolve_name(name, cls)
        self._type_cache[key] = r
        return r

    def _resolve_name(self, name, cls):
        if "." in name:
            if name in self.classes:
                return ("p", name)
            first, rest = name.split(".", 1)
            r = self._resolve_name(first, cls) if cls else None
            if r and r[0] == "p":
                cand = r[1] + "." + rest
                if cand in self.classes:
                    return ("p", cand)
                return None
            if first[:1].islower():
                # fully qualified external type like java.util.List
                return ("x", name)
            return ("x", name)
        c = cls
        while c is not None:
            if name in c.tparams:
                return None
            if name == c.simple:
                return ("p", c.id)
            if name in c.nested:
                return ("p", c.nested[name])
            # member types inherited from project supertypes
            for s in self.supers(c):
                sc = self.classes[s]
                if name in sc.nested:
                    return ("p", sc.nested[name])
            c = c.outer
        if cls is None:
            return ("x", name) if name[:1].isupper() else None
        ctx = cls.ctx
        if name in ctx["top"]:
            return ("p", ctx["top"][name])
        imp = ctx["imports"].get(name)
        if imp:
            if imp in self.classes:
                return ("p", imp)
            return ("x", name)
        if ctx["package"]:
            cand = ctx["package"] + "." + name
        else:
            cand = name
        if cand in self.classes:
            return ("p", cand)
        for w in ctx["wildcards"]:
            cand = w + "." + name
            if cand in self.classes:
                return ("p", cand)
        if name[:1].isupper():
            return ("x", name)
        return None

    def supers(self, c):
        """Direct project supertypes (fqns) of class c."""
        if c.supers is not None:
            return c.supers
        c.supers = []  # guard against cycles while resolving
        out, ext = [], []
        td = c.td
        lst = [("extends", t) for t in td["extends"]] + [("implements", t) for t in td["implements"]]
        for kind, t in lst:
            r = self._resolve_name(t["name"], c.outer) if c.outer else None
            if not r or r[0] != "p":
                r = self._resolve_name(t["name"], c) if r is None or r[0] != "p" else r
            if r and r[0] == "p" and r[1] != c.id:
                out.append(r[1])
            else:
                ext.append((kind, base_name(t["name"])))
        c.supers = out
        c.ext_supers = ext
        return out

    def all_supers(self, c):
        seen, order, queue = set(), [], list(self.supers(c))
        while queue:
            s = queue.pop(0)
            if s in seen or s == c.id:
                continue
            seen.add(s)
            order.append(s)
            queue.extend(self.supers(self.classes[s]))
        return order

    def has_ext_super(self, c):
        for s in [c.id] + self.all_supers(c):
            self.supers(self.classes[s])
            if self.classes[s].ext_supers:
                return self.classes[s]
        return None

    # ---------------------------------------------------------- members
    def build_methods(self):
        for c in list(self.classes.values()):
            anns = {a["name"] for a in c.td["annotations"]}
            seen_ids = set()
            explicit = {(m["name"], len(m["params"])) for m in c.td["methods"]}
            for m in c.td["methods"]:
                self._add_method(c, m, seen_ids)
            # record accessors / canonical constructor
            if c.kind == "record":
                for comp in c.td["components"]:
                    if (comp["name"], 0) not in explicit:
                        self._add_method(c, {"name": comp["name"], "kind": "method", "params": [],
                                             "ret": comp["type"], "mods": ["public"], "annotations": [],
                                             "line": c.td["line"], "end": c.td["line"], "tparams": [],
                                             "body": None, "synthetic": "record accessor"}, seen_ids)
                if (c.simple, len(c.td["components"])) not in explicit:
                    self._add_method(c, {"name": c.simple, "kind": "ctor", "params": c.td["components"],
                                         "ret": None, "mods": ["public"], "annotations": [],
                                         "line": c.td["line"], "end": c.td["line"], "tparams": [],
                                         "body": None, "synthetic": "canonical constructor"}, seen_ids)
            # Lombok
            getters = anns & {"Data", "Getter", "Value"}
            setters = anns & {"Data", "Setter"}
            if anns & LOG_ANN and "log" not in c.fields:
                c.fields["log"] = {"name": "log", "type": {"name": "Logger", "args": [], "dims": 0},
                                   "line": c.td["line"], "mods": ["static"], "annotations": [], "synthetic": True}
            for fname, f in list(c.fields.items()):
                if f.get("enumConst") or f.get("synthetic") or "static" in f["mods"]:
                    continue
                fanns = {a["name"] for a in f["annotations"]}
                cap = fname[:1].upper() + fname[1:]
                if getters or "Getter" in fanns:
                    gname = ("is" if f["type"]["name"] == "boolean" else "get") + cap
                    if (gname, 0) not in explicit:
                        self._add_method(c, {"name": gname, "kind": "method", "params": [], "ret": f["type"],
                                             "mods": ["public"], "annotations": [], "line": f["line"],
                                             "end": f["line"], "tparams": [], "body": None,
                                             "synthetic": "Lombok getter"}, seen_ids)
                if (setters or "Setter" in fanns) and "final" not in f["mods"]:
                    sname = "set" + cap
                    if (sname, 1) not in explicit:
                        self._add_method(c, {"name": sname, "kind": "method",
                                             "params": [{"name": fname, "type": f["type"]}],
                                             "ret": {"name": "void", "args": [], "dims": 0},
                                             "mods": ["public"], "annotations": [], "line": f["line"],
                                             "end": f["line"], "tparams": [], "body": None,
                                             "synthetic": "Lombok setter"}, seen_ids)

    def _add_method(self, c, m, seen_ids):
        if m["kind"] == "init":
            mid = "%s#%s" % (c.id, m["name"])
        else:
            mid = "%s#%s(%s)" % (c.id, m["name"], ",".join(
                base_name(p["type"]["name"]) + "[]" * p["type"]["dims"] for p in m["params"]))
        base, n = mid, 2
        while mid in seen_ids or mid in self.methods:
            mid = "%s~%d" % (base, n)
            n += 1
        seen_ids.add(mid)
        rec = {"id": mid, "cls": c, "m": m, "name": m["name"], "kind": m["kind"],
               "argc": len(m["params"]),
               "varargs": bool(m["params"]) and bool(m["params"][-1].get("varargs")),
               "overrides": None, "entry": None}
        self.methods[mid] = rec
        self.methods_by_name[m["name"]].append(rec)
        c.methods.append(rec)
        return rec

    def find_in(self, c, name, argc):
        best = None
        for rec in c.methods:
            if rec["name"] != name or rec["kind"] == "init":
                continue
            if argc < 0 or rec["argc"] == argc or (rec["varargs"] and argc >= rec["argc"] - 1):
                return rec
            if best is None:
                best = rec
        return best if best is not None and argc < 0 else None

    def lookup(self, c, name, argc):
        """Find method `name` with `argc` arguments in c or its supertypes."""
        r = self.find_in(c, name, argc)
        if r:
            return r
        for s in self.all_supers(c):
            r = self.find_in(self.classes[s], name, argc)
            if r:
                return r
        return None

    def ctor(self, c, argc):
        ctors = [m for m in c.methods if m["kind"] == "ctor"]
        if not ctors:
            # implicit default constructor (created on demand)
            seen = {m["id"] for m in c.methods}
            return self._add_method(c, {"name": c.simple, "kind": "ctor", "params": [], "ret": None,
                                        "mods": ["public"], "annotations": [], "line": c.td["line"],
                                        "end": c.td["line"], "tparams": [], "body": None,
                                        "synthetic": "default constructor"}, seen)
        for m in ctors:
            if argc < 0 or m["argc"] == argc or (m["varargs"] and argc >= m["argc"] - 1):
                return m
        return ctors[0]

    # ---------------------------------------------------------- receivers
    def field_lookup(self, c, name):
        for cid in [c.id] + self.all_supers(c):
            cc = self.classes[cid]
            if name in cc.fields:
                return cc.fields[name], cc
        return None, None

    def rtype(self, t, cls, method=None):
        """Resolve a parsed type_info into (ref, type_info, ctx cls)."""
        if t is None:
            return None
        if t["dims"]:
            return (None, t, cls)
        r = self.resolve_name(t["name"], cls, method)
        return (r, t, cls)

    def elem_of(self, rt, cls, method):
        if rt is None:
            return None
        ref, t, ctx = rt
        if t["dims"]:
            t2 = dict(t, dims=t["dims"] - 1)
            return self.rtype(t2, ctx, method)
        if t["args"]:
            return self.rtype(t["args"][-1] if base_name(t["name"]).endswith("Map") else t["args"][0],
                              ctx, method)
        return None

    def name_type(self, name, cls, method, depth=0):
        m = method["m"]
        body = m.get("body") or {}
        loc = body.get("locals", {}).get(name)
        if loc is not None:
            if "lambdaOf" in loc:
                rt = method.get("_recv", {}).get(loc["lambdaOf"])
                if rt is None or rt[1] is None:
                    return None
                args = rt[1].get("args") or []
                if len(args) >= 2 and base_name(rt[1]["name"]).endswith("Map") and loc["pos"] < 2:
                    return self.rtype(args[loc["pos"]], rt[2], m)
                return self.elem_of(rt, cls, m)
            if "elemOf" in loc:
                if depth > 3:
                    return None
                return self.elem_of(self.name_type(loc["elemOf"], cls, method, depth + 1), cls, m)
            return self.rtype(loc, cls, m)
        for p in m["params"]:
            if p["name"] == name:
                return self.rtype(p["type"], cls, m)
        c = cls
        while c is not None:
            f, owner = self.field_lookup(c, name)
            if f is not None:
                return self.rtype(f["type"], owner)
            c = c.outer
        return None

    def recv_type(self, recv, cls, method, call_types):
        k = recv["k"]
        if k == "this":
            return (("p", cls.id), {"name": cls.simple, "args": [], "dims": 0}, cls)
        if k == "super":
            sup = self.supers(cls)
            if sup:
                return (("p", sup[0]), {"name": base_name(sup[0]), "args": [], "dims": 0}, cls)
            if cls.ext_supers:
                return (("x", cls.ext_supers[0][1]), None, cls)
            return None
        if k == "type":
            r = self.resolve_name(recv["name"], cls, method["m"])
            return (r, {"name": recv["name"], "args": [], "dims": 0}, cls) if r else None
        if k == "typed":
            return self.rtype(recv["type"], cls, method["m"])
        if k == "name":
            rt = self.name_type(recv["name"], cls, method)
            if rt is not None:
                return rt
            r = self.resolve_name(recv["name"], cls, method["m"]) if recv["name"][:1].isupper() else None
            if r:
                return (r, {"name": recv["name"], "args": [], "dims": 0}, cls)
            return None
        if k == "field":
            flat = flatten(recv)
            if flat and self.name_type(flat.split(".", 1)[0], cls, method) is None:
                r = self.resolve_name(flat, cls, method["m"])
                if r and r[0] == "p":
                    return (r, {"name": flat, "args": [], "dims": 0}, cls)
            of = self.recv_type(recv["of"], cls, method, call_types)
            if of and of[0] and of[0][0] == "p":
                f, owner = self.field_lookup(self.classes[of[0][1]], recv["name"])
                if f is not None:
                    return self.rtype(f["type"], owner)
            return None
        if k == "call":
            return call_types.get(recv["idx"])
        if k == "elem":
            return self.elem_of(self.recv_type(recv["of"], cls, method, call_types), cls, method["m"])
        return None

    # ---------------------------------------------------------- calls
    def resolve_calls(self):
        for rec in list(self.methods.values()):
            body = rec["m"].get("body")
            if not body:
                continue
            cls = rec["cls"]
            call_types = {}
            rec["_recv"] = {}
            outs = []
            values = list(body["values"])
            for idx, call in enumerate(body["calls"]):
                out, rt = self._resolve_call(call, cls, rec, call_types, idx)
                call_types[idx] = rt
                if out:
                    if call.get("args"):
                        out["args"] = call["args"]
                    values.extend(self.call_values(call, out, rec["_recv"].get(idx), rt, cls))
                    outs.append((call.get("pos", 0), idx, out))
            # evaluation order: a call runs after its receiver and its arguments
            outs.sort(key=lambda x: (x[0], x[1]))
            self.calls.extend(o for _, _, o in outs)
            if values:
                rec["values"] = sorted(values, key=lambda value: value["line"])
        # constructors implicitly run instance initializers
        for c in self.classes.values():
            init = next((m for m in c.methods if m["kind"] == "init" and m["name"] == "<init>"), None)
            if not init:
                continue
            for m in c.methods:
                if m["kind"] != "ctor":
                    continue
                body = m["m"].get("body")
                if body and any(x["k"] == "ctorcall" and x["which"] == "this" for x in body["calls"]):
                    continue
                self.calls.append({"f": m["id"], "t": init["id"], "l": m["m"]["line"], "k": "implicit"})

    def call_values(self, call, out, receiver_type, result_type, cls):
        args = call.get("args", [])
        event = {"line": call["line"]}
        if call.get("ref"):
            return []
        if call["k"] == "new":
            return [dict(event, kind="object", label=type_str(call["type"]), args=args)]
        if call["k"] != "call":
            return []
        name = call["name"]
        recv = call.get("recv", {})
        receiver = ("this." + recv["name"] if recv["k"] == "field" and recv["of"]["k"] == "this"
                    else flatten(recv))
        ref = receiver_type[0] if receiver_type else None
        owner = ref[1] if ref and ref[0] == "x" else None
        if owner:
            owner = cls.ctx["imports"].get(owner, owner)
        elif not ref and receiver and receiver.startswith("java.util."):
            owner = receiver
        if owner and base_name(owner) in JDK_MAPS and ("." not in owner or owner.startswith("java.util.")):
            label = (receiver or base_name(owner)) + "." + name
            if name in ("put", "putIfAbsent", "replace", "setProperty", "entry") and len(args) == 2:
                return [dict(event, kind="map", label=label, key=args[0], value=args[1])]
            if name == "of" and len(args) % 2 == 0:
                return [dict(event, kind="map", label=label, key=k, value=v) for k, v in zip(args[::2], args[1::2])]
        label = out.get("x") or ((receiver + ".") if receiver else "") + name
        if ref and ref[0] == "b":
            return [dict(event, kind="build" if name == "build" else "builder", label=label, args=args,
                         type=self.classes[ref[1]].display)]
        if name == "build" and result_type and result_type[1]:
            return [dict(event, kind="build", label=label, args=args, type=type_str(result_type[1]))]
        if args and len(name) > 3 and name.startswith("set") and name[3].isupper():
            return [dict(event, kind="setter", label=label, args=args)]
        return []

    def repo_entity(self, tc):
        """Entity type of a Spring Data repository interface, if tc is one."""
        for cid in [tc.id] + self.all_supers(tc):
            c = self.classes[cid]
            for t in c.td["extends"] + c.td["implements"]:
                if base_name(t["name"]) in REPO_SUPERS and t["args"]:
                    return t["args"][0], c
        return None

    def inherited_ret(self, tc, name):
        ent = self.repo_entity(tc)
        if not ent:
            return None
        t, ctx = ent
        if name in ("save", "saveAndFlush", "getById", "getReferenceById", "getOne"):
            return self.rtype(t, ctx)
        if name in ("findById", "findOne"):
            return (("x", "Optional"), {"name": "Optional", "args": [t], "dims": 0}, ctx)
        if name in ("findAll", "findAllById", "saveAll", "saveAllAndFlush"):
            return (("x", "List"), {"name": "List", "args": [t], "dims": 0}, ctx)
        return None

    def ext_ret(self, rt, name):
        """Return type of common JDK container / stream / Optional calls."""
        t = rt[1] if rt else None
        if not t or not t.get("args"):
            return None
        tname = base_name(t["name"])
        if name in ELEM_RET and not (name == "peek" and tname.endswith("Stream")):
            return self.elem_of(rt, rt[2], None)
        if name in STREAM_KEEP:
            return (("x", "Stream"), dict(t, name="Stream"), rt[2])
        if name in OPTIONAL_RET:
            return (("x", "Optional"), dict(t, name="Optional", args=t["args"][:1]), rt[2])
        if name in LIST_RET:
            return (("x", "List"), dict(t, name="List", args=t["args"][:1]), rt[2])
        if name in ("values",) and tname.endswith("Map") and len(t["args"]) >= 2:
            return (("x", "Collection"), dict(t, name="Collection", args=t["args"][1:2]), rt[2])
        if name in ("keySet",) and tname.endswith("Map"):
            return (("x", "Set"), dict(t, name="Set", args=t["args"][:1]), rt[2])
        return None

    def _resolve_call(self, call, cls, rec, call_types, idx=0):
        line = call["line"]
        base = {"f": rec["id"], "l": line}
        if call.get("ref"):
            base["r"] = 1
        if call["k"] == "new":
            r = self.resolve_name(call["type"]["name"], cls, rec["m"])
            rt = (r, call["type"], cls)
            if r and r[0] == "p":
                target = self.classes[r[1]]
                if target.kind in ("interface", "annotation") or "abstract" in target.td["mods"]:
                    base.update({"c": target.id, "x": "new " + target.simple + "(…) {…}", "k": "new"})
                else:
                    ct = self.ctor(target, call["argc"])
                    base.update({"t": ct["id"], "k": "new"})
                self.dep(cls, r[1], "creates")
                return base, rt
            label = base_name(call["type"]["name"])
            base.update({"x": "new " + label + "()", "k": "new"})
            self.ext_dep(cls, label, "creates")
            return base, rt
        if call["k"] == "ctorcall":
            if call["which"] == "this":
                target = self.ctor(cls, call["argc"])
                base.update({"t": target["id"], "k": "this"})
                return base, None
            sup = self.supers(cls)
            if sup and self.classes[sup[0]].kind not in ("interface",):
                target = self.ctor(self.classes[sup[0]], call["argc"])
                base.update({"t": target["id"], "k": "super"})
                return base, None
            label = cls.ext_supers[0][1] if cls.ext_supers else "Object"
            base.update({"x": "super " + label + "()", "k": "super"})
            return base, None

        name, argc, recv = call["name"], call["argc"], call.get("recv", {"k": "?"})
        base["k"] = "call"
        target = None
        tclass = None
        if recv["k"] == "self":
            c = cls
            while c is not None and target is None:
                target = self.lookup(c, name, argc)
                if target is None and tclass is None and self.has_ext_super(c) is not None:
                    tclass = c
                c = c.outer
            if target is None:
                for owner, member in cls.ctx["static"]:
                    if member == name or member == "*":
                        oc = self.classes.get(owner)
                        if oc is not None:
                            target = self.lookup(oc, name, argc)
                            if target:
                                break
                        elif member == name:
                            base["x"] = base_name(owner) + "." + name
                            return base, None
            if target is None and tclass is not None:
                ext = self.has_ext_super(tclass)
                base.update({"c": tclass.id, "x": "%s.%s" % (ext.ext_supers[0][1], name)})
                return base, None
        else:
            rt = self.recv_type(recv, cls, rec, call_types)
            rec["_recv"][idx] = rt
            ref = rt[0] if rt else None
            if ref and ref[0] == "b":
                # Lombok builder chain
                tc = self.classes[ref[1]]
                base.update({"c": tc.id, "x": "%sBuilder.%s" % (tc.simple, name)})
                if name == "build":
                    return base, (("p", tc.id), {"name": tc.simple, "args": [], "dims": 0}, tc)
                return base, rt
            if ref and ref[0] == "p":
                tc = self.classes[ref[1]]
                target = self.lookup(tc, name, argc)
                if target is None and name in ("builder", "toBuilder") and {
                        a["name"] for a in tc.td["annotations"]} & {"Builder", "SuperBuilder"}:
                    base.update({"c": tc.id, "x": "%s.%s" % (tc.simple, name)})
                    self.dep(cls, tc.id, "calls")
                    return base, (("b", tc.id), None, tc)
                if target is None:
                    # inherited from a library supertype, or generated (e.g. Spring Data)
                    base.update({"c": tc.id, "x": "%s.%s" % (tc.simple, name)})
                    self.dep(cls, tc.id, "calls")
                    return base, self.inherited_ret(tc, name)
            elif ref and ref[0] == "x":
                label = base_name(ref[1]) if "." not in ref[1] or ref[1][:1].islower() else ref[1]
                base["x"] = "%s.%s" % (label, name)
                return base, self.ext_ret(rt, name)
            else:
                # unknown receiver: guess by a unique method name
                if name not in COMMON_NAMES:
                    cands = [m for m in self.methods_by_name.get(name, ())
                             if m["kind"] == "method" and (argc < 0 or m["argc"] == argc)
                             and not m["m"].get("synthetic")]
                    owners = {m["cls"].id for m in cands}
                    if len(owners) == 1:
                        target = cands[0]
                        base["g"] = 1
                if target is None:
                    label = flatten(recv) if recv["k"] in ("name", "field") else None
                    base["x"] = "%s.%s" % (label or "?", name)
                    return base, None
        if target is None:
            base["x"] = name
            return base, None
        base["t"] = target["id"]
        if target["cls"].id != cls.id and not base.get("g"):
            self.dep(cls, target["cls"].id, "calls")
        ret = target["m"].get("ret")
        rt = self.rtype(ret, target["cls"], target["m"]) if ret and ret["name"] != "void" else None
        return base, rt

    # ---------------------------------------------------------- deps
    def roll(self, cid):
        c = self.classes.get(cid)
        while c is not None and c.kind == "enumconst":
            c = c.outer
        return c.id if c else cid

    def dep(self, cls, target, kind):
        a, b = self.roll(cls.id), self.roll(target)
        if a != b:
            self.deps[(a, b, kind, False)] += 1

    def ext_dep(self, cls, label, kind):
        if label in BORING_EXTERNAL or not label[:1].isupper():
            return
        self.deps[(self.roll(cls.id), label, kind, True)] += 1

    def type_deps(self, cls, t, kind, method=None):
        if t is None:
            return
        stack = [t]
        while stack:
            x = stack.pop()
            stack.extend(x.get("args", ()))
            r = self.resolve_name(x["name"], cls, method)
            if r is None:
                continue
            if r[0] == "p":
                self.dep(cls, r[1], kind)
            else:
                self.ext_dep(cls, base_name(r[1]), kind)

    def build_deps(self):
        for c in self.classes.values():
            for s in self.supers(c):
                k = "implements" if self.classes[s].kind == "interface" and c.kind != "interface" else "extends"
                self.dep(c, s, k)
            for kind, label in c.ext_supers:
                self.ext_dep(c, label, kind)
            for f in c.fields.values():
                if not f.get("enumConst"):
                    self.type_deps(c, f["type"], "has")
            for m in c.methods:
                mm = m["m"]
                for p in mm["params"]:
                    self.type_deps(c, p["type"], "uses", mm)
                if mm.get("ret"):
                    self.type_deps(c, mm["ret"], "uses", mm)
                body = mm.get("body")
                if body:
                    for t in body["typeRefs"]:
                        self.type_deps(c, t, "uses", mm)

    # ---------------------------------------------------------- overrides / entry points
    def build_overrides(self):
        for c in self.classes.values():
            sups = self.all_supers(c)
            if not sups:
                continue
            for m in c.methods:
                if m["kind"] != "method" or "static" in m["m"]["mods"]:
                    continue
                for s in sups:
                    o = self.find_in(self.classes[s], m["name"], m["argc"])
                    if o is not None and o["kind"] == "method":
                        m["overrides"] = o["id"]
                        break

    def role(self, c):
        anns = {a["name"] for a in c.td["annotations"]}
        if c.ctx["test"] or anns & {"SpringBootTest", "WebMvcTest", "DataJpaTest", "ExtendWith", "RunWith"}:
            return "test"
        for role, names in STEREOTYPES:
            if anns & names:
                return role
        self.supers(c)
        if {lbl for _, lbl in c.ext_supers} & REPO_SUPERS:
            return "repository"
        if c.kind in ("interface", "enum", "record", "annotation"):
            return c.kind
        if c.kind == "enumconst":
            return "enum"
        if c.simple.endswith(("Exception", "Error")):
            return "exception"
        if c.simple.endswith(("Dto", "DTO", "Request", "Response")):
            return "dto"
        return "class"

    def entry(self, m, c, class_path):
        mm = m["m"]
        anns = mm["annotations"]
        names = {a["name"] for a in anns}
        if (m["name"] == "main" and "static" in mm["mods"] and len(mm["params"]) == 1
                and mm["params"][0]["type"]["name"] == "String"):
            return {"type": "main", "label": "main()"}
        for a in anns:
            if a["name"] in HTTP_ANN:
                verb = HTTP_ANN[a["name"]]
                if a["name"] == "RequestMapping":
                    ids = a.get("ids", [])
                    verb = next((x for x in ids if x in ("GET", "POST", "PUT", "DELETE", "PATCH")), "ANY")
                path = a["args"][0] if a["args"] else ""
                if a["name"] in ("GET", "POST", "PUT", "DELETE", "PATCH"):
                    path = next((x["args"][0] for x in anns if x["name"] == "Path" and x["args"]), "")
                full = "/" + "/".join(s.strip("/") for s in (class_path, path) if s.strip("/"))
                return {"type": "http", "label": "%s %s" % (verb, full), "verb": verb, "path": full}
        hit = names & LISTENER_ANN
        if hit:
            a = next(x for x in anns if x["name"] in hit)
            return {"type": "listener", "label": ("@%s %s" % (a["name"], ", ".join(a["args"][:2]))).strip()}
        if names & SCHEDULE_ANN:
            a = next(x for x in anns if x["name"] in SCHEDULE_ANN)
            return {"type": "scheduled", "label": "@Scheduled %s" % ", ".join(a["args"][:1])}
        if names & TEST_ANN:
            return {"type": "test", "label": "@Test"}
        ext = {lbl for _, lbl in c.ext_supers}
        if m["name"] == "run" and ext & {"CommandLineRunner", "ApplicationRunner"}:
            return {"type": "main", "label": "CommandLineRunner.run()"}
        if m["name"] in ("doGet", "doPost", "doPut", "doDelete", "service") and ext & {"HttpServlet", "GenericServlet"}:
            return {"type": "http", "label": "Servlet %s" % m["name"]}
        if m["name"] in ("handleRequest", "onMessage") and ext & {"RequestHandler", "RequestStreamHandler", "MessageListener"}:
            return {"type": "listener", "label": "%s.%s" % (", ".join(sorted(ext)), m["name"])}
        return None

    def build_entries(self):
        for c in self.classes.values():
            class_path = ""
            for a in c.td["annotations"]:
                if a["name"] in ("RequestMapping", "Path") and a["args"]:
                    class_path = a["args"][0]
            for m in c.methods:
                e = self.entry(m, c, class_path)
                if e:
                    m["entry"] = e

    # ---------------------------------------------------------- output
    def constructor_fields(self, method):
        source = method["m"]
        body = source.get("body") or {}
        params = {p["name"]: i for i, p in enumerate(source["params"]) if not p.get("varargs")}
        parameter_names = {p["name"] for p in source["params"]}
        fields = []
        for value in body.get("values", ()):
            if value["kind"] != "assignment":
                continue
            label = value["label"]
            if label in parameter_names:
                # A later field assignment would use the updated parameter.
                params.pop(label, None)
                continue
            if value["op"] != "=" or value["value"] not in params:
                continue
            name = label[5:] if label.startswith("this.") else label
            if label == name and name in body["locals"]:
                continue
            field, _ = self.field_lookup(method["cls"], name)
            if field and "static" not in field["mods"]:
                fields.append({"field": name, "parameter": params[value["value"]], "line": value["line"]})
        if source.get("compact") or source.get("synthetic") == "canonical constructor":
            fields.extend({"field": name, "parameter": i, "line": source["line"]} for name, i in params.items())
        return fields

    def export(self):
        classes = []
        for c in sorted(self.classes.values(), key=lambda x: x.id):
            self.supers(c)
            sup = []
            for s in c.supers:
                k = "implements" if self.classes[s].kind == "interface" and c.kind != "interface" else "extends"
                sup.append({"id": s, "k": k})
            for k, lbl in c.ext_supers:
                sup.append({"x": lbl, "k": k})
            fields = []
            for f in c.fields.values():
                r = self.resolve_name(f["type"]["name"], c) if not f["type"]["dims"] else None
                fields.append({"name": f["name"], "type": type_str(f["type"]), "ref": r[1] if r and r[0] == "p" else None,
                               "line": f["line"], "mods": f["mods"], "ann": [a["name"] for a in f["annotations"]],
                               "enumConst": bool(f.get("enumConst")), "synthetic": bool(f.get("synthetic"))})
            pkg = c.ctx["package"]
            classes.append({
                "id": c.id, "name": c.display, "simple": c.simple, "pkg": pkg, "kind": c.kind,
                "role": self.role(c), "file": c.ctx["path"], "line": c.td["line"], "end": c.td["end"],
                "mods": c.td["mods"], "ann": [{"name": a["name"], "args": a["args"]} for a in c.td["annotations"]],
                "tparams": c.td["tparams"], "supers": sup, "fields": fields,
                "methods": [m["id"] for m in c.methods], "outer": c.outer.id if c.outer else None,
                "test": c.ctx["test"],
            })
        methods = []
        for m in self.methods.values():
            mm = m["m"]
            params = []
            for p in mm["params"]:
                r = self.resolve_name(p["type"]["name"], m["cls"], mm) if not p["type"]["dims"] else None
                params.append({"name": p["name"], "type": type_str(p["type"]),
                               "ref": r[1] if r and r[0] == "p" else None})
            ret = mm.get("ret")
            rr = self.resolve_name(ret["name"], m["cls"], mm) if ret and not ret["dims"] else None
            methods.append({
                "id": m["id"], "cls": m["cls"].id, "name": m["name"], "kind": m["kind"],
                "params": params, "ret": type_str(ret) if ret else None,
                "retRef": rr[1] if rr and rr[0] == "p" else None,
                "line": mm["line"], "end": mm["end"], "mods": mm["mods"],
                "ann": [{"name": a["name"], "args": a["args"]} for a in mm["annotations"]],
                "abstract": bool(mm.get("abstract")), "synthetic": mm.get("synthetic"),
                "overrides": m["overrides"], "entry": m["entry"],
            })
            if m.get("values"):
                methods[-1]["values"] = m["values"]
            if m["kind"] == "ctor":
                fields = self.constructor_fields(m)
                if fields:
                    methods[-1]["constructorFields"] = fields
        deps = [{"s": s, "t": t, "k": k, "n": n, "x": x} for (s, t, k, x), n in self.deps.items()]
        resolved = sum(1 for c in self.calls if c.get("t") and not c.get("g"))
        return {
            "root": self.root, "name": os.path.basename(self.root.rstrip(os.sep)) or self.root,
            "scannedAt": int(time.time()),
            "stats": {"files": len(self.files), "classes": len(classes), "methods": len(methods),
                      "calls": len(self.calls), "resolved": resolved,
                      "lines": sum(f["lines"] for f in self.files), "parseErrors": self.errors},
            "files": self.files, "classes": classes, "methods": methods, "calls": self.calls, "deps": deps,
        }


def build_model(root, files=None):
    root = os.path.realpath(root)
    if files is None:
        files = find_java_files(root)
    b = Builder(root)
    b.load(files)
    b.build_methods()
    b.build_overrides()
    b.resolve_calls()
    b.build_deps()
    b.build_entries()
    return b.export()
