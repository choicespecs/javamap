"""A small, dependency-free structural parser for Java source files.

It is not a full Java compiler front end. It understands enough of the
language to recover what JavaMap needs:

* package, imports and static imports
* type declarations (class, interface, enum, record, @interface), nested
  types, enum constants with bodies, and their annotations / supertypes
* fields, constructors, methods, parameters, return types
* inside method bodies: local variable types, ``new`` expressions, method
  calls with their receiver expression and argument count, method
  references (``Foo::bar``), casts and other type references

Receivers are recorded symbolically (``this``, a name, a field chain, the
result of an earlier call, ...) and are resolved to concrete classes later
by :mod:`javamap.model`, once every file in the repository has been parsed.
"""

import re

TOKEN_RE = re.compile(r'''
  (?P<ws>\s+)
| (?P<lc>//[^\n]*)
| (?P<bc>/\*.*?\*/)
| (?P<tb>"""(?:\\.|[^\\])*?""")
| (?P<str>"(?:\\.|[^"\\\n])*")
| (?P<chr>'(?:\\.|[^'\\\n])+')
| (?P<num>(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)[lLfFdD]?)
| (?P<id>(?:[^\W\d]|\$)[\w$]*)
| (?P<op>\.\.\.|->|::|\+\+|--|&&|\|\||[=!<>+\-*/%&|^]=|[{}()\[\];,.@=<>!~?:+\-*/&|^%])
| (?P<other>.)
''', re.S | re.X)

PRIMITIVES = {"boolean", "byte", "char", "short", "int", "long", "float", "double", "void"}
MODIFIERS = {"public", "private", "protected", "static", "final", "abstract", "native",
             "synchronized", "transient", "volatile", "strictfp", "default", "sealed"}
KEYWORDS = {
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
    "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
    "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
    "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void",
    "volatile", "while", "true", "false", "null",
}
# Identifiers that may legitimately precede a call in an expression.
EXPR_PREFIX_WORDS = {"return", "throw", "else", "case", "yield", "assert", "do", "default"}
NOT_CALLS = {"if", "for", "while", "switch", "catch", "synchronized", "return", "new", "throw",
             "try", "else", "do", "assert", "case", "yield"}


class Tok(object):
    __slots__ = ("k", "v", "line", "start", "end")

    def __init__(self, k, v, line, start, end):
        self.k, self.v, self.line = k, v, line
        self.start, self.end = start, end

    def __repr__(self):
        return "%s:%r@%d" % (self.k, self.v, self.line)


def tokenize(text):
    toks = []
    line = 1
    for m in TOKEN_RE.finditer(text):
        kind = m.lastgroup
        val = m.group()
        if kind in ("ws", "lc", "bc"):
            line += val.count("\n")
            continue
        if kind == "tb":
            toks.append(Tok("str", '"' + val[3:-3].strip()[:200] + '"', line, *m.span()))
            line += val.count("\n")
            continue
        if kind == "other":
            continue
        toks.append(Tok(kind, val, line, *m.span()))
    toks.append(Tok("eof", "", line, len(text), len(text)))
    return toks


class ParseError(Exception):
    pass


def type_info(name, args=None, dims=0):
    return {"name": name, "args": args or [], "dims": dims}


def type_str(t):
    if t is None:
        return "?"
    s = t["name"]
    if t["args"]:
        s += "<" + ", ".join(type_str(a) for a in t["args"]) + ">"
    return s + "[]" * t["dims"]


class FileParser(object):
    def __init__(self, text, path=""):
        self.path = path
        self.text = text
        self.t = tokenize(text)
        self.n = len(self.t)
        self.package = ""
        self.imports = []          # fully qualified single-type imports
        self.wildcards = []        # package (or type) names imported with .*
        self.static_imports = []   # (owner fqn, member or '*')
        self.types = []            # top-level TypeDecl dicts
        self.errors = []

    # ------------------------------------------------------------ helpers
    def v(self, i):
        return self.t[i].v if i < self.n else ""

    def k(self, i):
        return self.t[i].k if i < self.n else "eof"

    def line(self, i):
        return self.t[min(i, self.n - 1)].line

    def match_close(self, i):
        """Index of the bracket that closes the one at i ((, [ or {)."""
        o = self.t[i].v
        c = {"(": ")", "[": "]", "{": "}"}[o]
        depth = 0
        j = i
        while j < self.n:
            v = self.t[j].v
            if self.t[j].k == "op":
                if v == o:
                    depth += 1
                elif v == c:
                    depth -= 1
                    if depth == 0:
                        return j
            j += 1
        return self.n - 1

    def match_open(self, i):
        """Index of the bracket that opens the one closed at i."""
        c = self.t[i].v
        o = {")": "(", "]": "[", "}": "{"}[c]
        depth = 0
        j = i
        while j >= 0:
            if self.t[j].k == "op":
                v = self.t[j].v
                if v == c:
                    depth += 1
                elif v == o:
                    depth -= 1
                    if depth == 0:
                        return j
            j -= 1
        return 0

    def skip_angles(self, i):
        """i at '<'; return index after the matching '>' (or i if not generics)."""
        depth = 0
        j = i
        while j < self.n:
            v = self.t[j].v
            if v == "<":
                depth += 1
            elif v == ">":
                depth -= 1
                if depth == 0:
                    return j + 1
            elif v in (";", "{", "}", "=", ")") and self.t[j].k == "op":
                return i
            j += 1
        return i

    def qualified(self, i):
        """Parse a.b.C starting at i; returns (name, next index)."""
        if self.k(i) != "id":
            raise ParseError("expected identifier at line %d" % self.line(i))
        parts = [self.v(i)]
        i += 1
        while self.v(i) == "." and self.k(i + 1) == "id":
            parts.append(self.v(i + 1))
            i += 2
        return ".".join(parts), i

    def annotation(self, i):
        """i at '@'. Returns (annotation dict, next index)."""
        name, i = self.qualified(i + 1)
        ann = {"name": name.split(".")[-1], "args": [], "line": self.line(i - 1)}
        if self.v(i) == "(":
            end = self.match_close(i)
            strs = [self.t[j].v[1:-1] for j in range(i + 1, end) if self.t[j].k == "str"]
            ann["args"] = strs[:8]
            # enum-ish args like RequestMethod.POST
            ids = [self.t[j].v for j in range(i + 1, end) if self.t[j].k == "id"]
            if ids:
                ann["ids"] = ids[:12]
            i = end + 1
        return ann, i

    def modifiers(self, i):
        mods, anns = [], []
        while True:
            v = self.v(i)
            if v == "@" and self.v(i + 1) != "interface":
                a, i = self.annotation(i)
                anns.append(a)
            elif v in MODIFIERS and self.k(i) == "id":
                mods.append(v)
                i += 1
            elif v == "non" and self.v(i + 1) == "-" and self.v(i + 2) == "sealed":
                mods.append("non-sealed")
                i += 3
            else:
                return mods, anns, i

    def parse_type(self, i, strict=False):
        """Parse a type reference. Returns (type_info, next index).

        In strict mode (used inside method bodies) anything that does not look
        like a type raises ParseError instead of being skipped leniently.
        """
        while self.v(i) == "@":
            _, i = self.annotation(i)
        if self.k(i) != "id" or (self.v(i) in KEYWORDS and self.v(i) not in PRIMITIVES):
            raise ParseError("expected type at line %d" % self.line(i))
        parts = [self.v(i)]
        i += 1
        args = []
        while True:
            if self.v(i) == "<":
                args, i = self.type_args(i, strict)
            if self.v(i) == "." and self.k(i + 1) == "id" and self.v(i + 1) not in KEYWORDS:
                parts.append(self.v(i + 1))
                i += 2
                continue
            if self.v(i) == "." and self.v(i + 1) == "@":
                i += 1
                while self.v(i) == "@":
                    _, i = self.annotation(i)
                if self.k(i) == "id":
                    parts.append(self.v(i))
                    i += 1
                continue
            break
        dims = 0
        while True:
            while self.v(i) == "@":
                _, i = self.annotation(i)
            if self.v(i) == "[" and self.v(i + 1) == "]":
                dims += 1
                i += 2
            else:
                break
        if self.v(i) == "...":
            dims += 1
        return type_info(".".join(parts), args, dims), i

    def type_args(self, i, strict=False):
        """i at '<'. Returns (list of type_info, next index)."""
        args = []
        i += 1
        if self.v(i) == ">":
            return [], i + 1
        while True:
            while self.v(i) == "@":
                _, i = self.annotation(i)
            if self.v(i) == "?":
                i += 1
                if self.v(i) in ("extends", "super"):
                    t, i = self.parse_type(i + 1, strict)
                    args.append(t)
                else:
                    args.append(type_info("?"))
            else:
                t, i = self.parse_type(i, strict)
                args.append(t)
            while self.v(i) == "&":
                _, i = self.parse_type(i + 1, strict)
            if self.v(i) == ",":
                i += 1
                continue
            if self.v(i) == ">":
                return args, i + 1
            raise ParseError("bad type arguments at line %d" % self.line(i))

    def type_params(self, i):
        """i at '<' of a declaration's type parameters. Returns (names, next)."""
        names = []
        end = self.skip_angles(i)
        depth = 0
        for j in range(i, end):
            v = self.v(j)
            if v == "<":
                depth += 1
            elif v == ">":
                depth -= 1
            elif depth == 1 and self.k(j) == "id" and self.v(j - 1) in ("<", ",") and v != "?":
                names.append(v)
        return names, end

    # ------------------------------------------------------------ file level
    def parse(self):
        i = 0
        while self.k(i) != "eof":
            try:
                i = self._top(i)
            except ParseError as e:
                self.errors.append(str(e))
                i = self._recover(i)
        return self

    def _recover(self, i):
        start = i
        while self.k(i) != "eof":
            v = self.v(i)
            if v == ";":
                return i + 1
            if v == "{":
                return self.match_close(i) + 1
            i += 1
        return max(i, start + 1)

    def _top(self, i):
        v = self.v(i)
        if v == ";":
            return i + 1
        if v == "package":
            self.package, i = self.qualified(i + 1)
            return i + 1
        if v == "import":
            i += 1
            static = False
            if self.v(i) == "static":
                static = True
                i += 1
            name, i = self.qualified(i)
            wild = False
            if self.v(i) == "." and self.v(i + 1) == "*":
                wild = True
                i += 2
            if static:
                if wild:
                    self.static_imports.append((name, "*"))
                else:
                    owner, _, member = name.rpartition(".")
                    self.static_imports.append((owner, member))
            elif wild:
                self.wildcards.append(name)
            else:
                self.imports.append(name)
            return i + 1
        if v in ("module", "open") and self.path.endswith("module-info.java"):
            return self.n - 1
        mods, anns, i = self.modifiers(i)
        td, i = self.type_decl(i, mods, anns, None)
        if td is None:
            raise ParseError("unexpected %r at line %d" % (self.v(i), self.line(i)))
        self.types.append(td)
        return i

    # ------------------------------------------------------------ declarations
    def is_type_decl(self, i):
        v = self.v(i)
        if v in ("class", "interface", "enum") and self.k(i + 1) == "id":
            return True
        if v == "@" and self.v(i + 1) == "interface":
            return True
        if v == "record" and self.k(i + 1) == "id" and self.v(i + 2) in ("(", "<"):
            return True
        return False

    def type_decl(self, i, mods, anns, outer):
        if not self.is_type_decl(i):
            return None, i
        kind = self.v(i)
        if kind == "@":
            kind = "annotation"
            i += 1
        start_line = self.line(i)
        i += 1
        name = self.v(i)
        i += 1
        td = {
            "name": name, "kind": kind, "line": start_line, "end": start_line,
            "mods": mods, "annotations": anns, "tparams": [],
            "extends": [], "implements": [], "fields": [], "methods": [],
            "types": [], "outer": outer, "components": [],
        }
        if self.v(i) == "<":
            td["tparams"], i = self.type_params(i)
        if kind == "record" and self.v(i) == "(":
            end = self.match_close(i)
            td["components"] = self.params(i, end)
            i = end + 1
        while self.v(i) in ("extends", "implements", "permits"):
            which = self.v(i)
            i += 1
            lst = []
            while True:
                t, i = self.parse_type(i)
                lst.append(t)
                if self.v(i) == ",":
                    i += 1
                    continue
                break
            if which == "extends":
                td["extends"] = lst
            elif which == "implements":
                td["implements"] = lst
        if self.v(i) != "{":
            raise ParseError("expected { for %s at line %d" % (name, self.line(i)))
        end = self.match_close(i)
        self.class_body(i + 1, end, td)
        td["end"] = self.line(end)
        return td, end + 1

    def class_body(self, i, end, td):
        if td["kind"] == "enum":
            i = self.enum_constants(i, end, td)
        while i < end:
            try:
                i = self.member(i, end, td)
            except ParseError as e:
                self.errors.append(str(e))
                # skip to the end of this member
                while i < end:
                    v = self.v(i)
                    if v == ";":
                        i += 1
                        break
                    if v == "{":
                        i = self.match_close(i) + 1
                        break
                    i += 1

    def enum_constants(self, i, end, td):
        while i < end:
            while self.v(i) == "@":
                _, i = self.annotation(i)
            if self.v(i) == ";":
                return i + 1
            if self.k(i) != "id":
                return i
            cname = self.v(i)
            cline = self.line(i)
            i += 1
            td["fields"].append({"name": cname, "type": type_info(td["name"]), "line": cline,
                                 "mods": ["public", "static", "final"], "annotations": [],
                                 "enumConst": True})
            if self.v(i) == "(":
                close = self.match_close(i)
                self.add_initializer(td, True, i, close + 1)
                i = close + 1
            if self.v(i) == "{":
                close = self.match_close(i)
                sub = {
                    "name": cname, "kind": "enumconst", "line": cline, "end": self.line(close),
                    "mods": [], "annotations": [], "tparams": [],
                    "extends": [type_info(td["name"])], "implements": [], "fields": [],
                    "methods": [], "types": [], "outer": td, "components": [],
                }
                self.class_body(i + 1, close, sub)
                td["types"].append(sub)
                i = close + 1
            if self.v(i) == ",":
                i += 1
                continue
            if self.v(i) == ";":
                return i + 1
            return i
        return i

    def add_initializer(self, td, static, start, end):
        name = "<clinit>" if static else "<init>"
        m = None
        for x in td["methods"]:
            if x["name"] == name and x["kind"] == "init":
                m = x
                break
        if m is None:
            m = {"name": name, "kind": "init", "params": [], "ret": None, "mods": ["static"] if static else [],
                 "annotations": [], "line": self.line(start), "end": self.line(end - 1), "tparams": [],
                 "body": empty_body()}
            td["methods"].append(m)
        m["end"] = max(m["end"], self.line(end - 1))
        BodyScanner(self, start, end, m["body"]).scan()

    def member(self, i, end, td):
        v = self.v(i)
        if v == ";":
            return i + 1
        if v == "{":
            close = self.match_close(i)
            self.add_initializer(td, False, i + 1, close)
            return close + 1
        if v == "static" and self.v(i + 1) == "{":
            close = self.match_close(i + 1)
            self.add_initializer(td, True, i + 2, close)
            return close + 1
        start_line = self.line(i)
        mods, anns, i = self.modifiers(i)
        if anns:
            start_line = anns[0]["line"]
        if self.is_type_decl(i):
            sub, i = self.type_decl(i, mods, anns, td)
            td["types"].append(sub)
            return i
        tparams = []
        if self.v(i) == "<":
            tparams, i = self.type_params(i)
        # constructor: Name(
        if self.k(i) == "id" and self.v(i + 1) == "(" and self.v(i) == td["name"]:
            return self.method_rest(i + 1, td, self.v(i), None, mods, anns, tparams, start_line, "ctor")
        # compact record constructor: Name {
        if td["kind"] == "record" and self.v(i) == td["name"] and self.v(i + 1) == "{":
            close = self.match_close(i + 1)
            m = {"name": td["name"], "kind": "ctor", "params": list(td["components"]), "ret": None,
                 "mods": mods, "annotations": anns, "line": start_line, "end": self.line(close),
                 "tparams": [], "body": empty_body(), "compact": True}
            BodyScanner(self, i + 2, close, m["body"]).scan()
            td["methods"].append(m)
            return close + 1
        rtype, i = self.parse_type(i)
        if self.k(i) != "id":
            raise ParseError("expected member name at line %d" % self.line(i))
        name = self.v(i)
        i += 1
        if self.v(i) == "(":
            return self.method_rest(i, td, name, rtype, mods, anns, tparams, start_line, "method")
        # field declarators
        static = "static" in mods or td["kind"] == "interface"
        while True:
            ftype = dict(rtype)
            while self.v(i) == "[" and self.v(i + 1) == "]":
                ftype["dims"] = ftype["dims"] + 1
                i += 2
            td["fields"].append({"name": name, "type": ftype, "line": self.line(i - 1), "mods": mods,
                                 "annotations": anns})
            if self.v(i) == "=":
                e = self.expr_end(i + 1, end)
                self.add_initializer(td, static, i + 1, e)
                i = e
            if self.v(i) == ",":
                i += 1
                if self.k(i) != "id":
                    raise ParseError("expected field name at line %d" % self.line(i))
                name = self.v(i)
                i += 1
                continue
            if self.v(i) == ";":
                return i + 1
            raise ParseError("unexpected %r in field at line %d" % (self.v(i), self.line(i)))

    def expr_end(self, i, limit):
        """Scan an expression; stop at ',' or ';' at nesting depth 0."""
        depth = 0
        while i < limit:
            v = self.v(i)
            if self.k(i) == "op":
                if v in ("(", "[", "{"):
                    depth += 1
                elif v in (")", "]", "}"):
                    if depth == 0:
                        return i
                    depth -= 1
                elif depth == 0 and v in (",", ";"):
                    return i
            elif v == "new" and self.k(i) == "id":
                try:
                    _, j = self.parse_type(i + 1)
                    i = j
                    continue
                except ParseError:
                    pass
            i += 1
        return i

    def params(self, i, end):
        """Parse a parameter list between '(' at i and ')' at end."""
        out = []
        i += 1
        while i < end:
            _, anns, i = self.modifiers(i)
            if i >= end:
                break
            t, i = self.parse_type(i)
            varargs = False
            if self.v(i) == "...":
                varargs = True
                i += 1
            if self.v(i) == "this":  # receiver parameter
                i += 1
            elif self.k(i) == "id":
                name = self.v(i)
                i += 1
                while self.v(i) == "[" and self.v(i + 1) == "]":
                    t = dict(t, dims=t["dims"] + 1)
                    i += 2
                out.append({"name": name, "type": t, "varargs": varargs,
                            "annotations": anns})
            if self.v(i) == ",":
                i += 1
            elif i < end:
                i = end
        return out

    def method_rest(self, i, td, name, rtype, mods, anns, tparams, start_line, kind):
        close = self.match_close(i)
        params = self.params(i, close)
        i = close + 1
        while self.v(i) == "[" and self.v(i + 1) == "]":
            i += 2
        throws = []
        if self.v(i) == "throws":
            i += 1
            while True:
                t, i = self.parse_type(i)
                throws.append(t)
                if self.v(i) == ",":
                    i += 1
                    continue
                break
        m = {"name": name, "kind": kind, "params": params, "ret": rtype, "mods": mods,
             "annotations": anns, "line": start_line, "end": self.line(i), "tparams": tparams,
             "throws": throws, "body": empty_body()}
        if self.v(i) == "default":  # annotation element default
            while self.v(i) != ";" and self.k(i) != "eof":
                i = self.match_close(i) if self.v(i) in ("(", "{", "[") else i
                i += 1
            m["abstract"] = True
            td["methods"].append(m)
            return i + 1
        if self.v(i) == ";":
            m["abstract"] = True
            td["methods"].append(m)
            return i + 1
        if self.v(i) != "{":
            raise ParseError("expected method body for %s at line %d" % (name, self.line(i)))
        bclose = self.match_close(i)
        m["end"] = self.line(bclose)
        BodyScanner(self, i + 1, bclose, m["body"]).scan()
        td["methods"].append(m)
        return bclose + 1


def empty_body():
    return {"locals": {}, "calls": [], "typeRefs": [], "values": []}


class BodyScanner(object):
    """Extracts locals, calls and type references from a token range."""

    def __init__(self, fp, start, end, out):
        self.p = fp
        self.start, self.end = start, end
        self.out = out
        self.paren_call = {}   # index of '(' -> call index
        self.consumed = set()  # '(' positions already used by `new`
        self.base = len(out["calls"])

    def add_call(self, call, paren_idx):
        self.out["calls"].append(call)
        if paren_idx is not None:
            self.paren_call[paren_idx] = len(self.out["calls"]) - 1
        return len(self.out["calls"]) - 1

    def expression(self, start, end):
        if start >= end:
            return ""
        p = self.p
        left, right = p.t[start].start, p.t[end - 1].end
        return p.text[left:min(right, left + 240)] + ("…" if right - left > 240 else "")

    def arguments(self, open_idx):
        p = self.p
        close = p.match_close(open_idx)
        if close == open_idx + 1:
            return [], close
        depth = 0
        args = []
        start = j = open_idx + 1
        while j < close:
            v = p.v(j)
            k = p.k(j)
            if k == "op" and v in ("(", "[", "{"):
                depth += 1
            elif k == "op" and v in (")", "]", "}"):
                depth -= 1
            elif depth == 0 and v == ",":
                args.append(self.expression(start, j))
                start = j + 1
            elif v == "new" and k == "id" and p.v(j + 1) != "<":
                # skip generic args of `new Foo<A, B>(`
                q = j + 1
                while p.k(q) == "id" or p.v(q) == ".":
                    q += 1
                if p.v(q) == "<":
                    j = max(p.skip_angles(q), j + 1)
                    continue
            elif v == "." and p.v(j + 1) == "<":
                j = max(p.skip_angles(j + 1), j + 1)
                continue
            j += 1
        args.append(self.expression(start, close))
        return args, close

    def receiver(self, k):
        """Describe the expression ending at token k (just before a '.')."""
        p = self.p
        if k < self.start:
            return {"k": "?"}
        v = p.v(k)
        kind = p.k(k)
        if kind == "id":
            if v == "this":
                if p.v(k - 1) == "." and p.k(k - 2) == "id":
                    return {"k": "type", "name": p.v(k - 2)}
                return {"k": "this"}
            if v == "super":
                return {"k": "super"}
            if v == "class" and p.v(k - 1) == ".":
                return {"k": "type", "name": "Class"}
            if v in KEYWORDS:
                return {"k": "?"}
            if p.v(k - 1) == "." and k - 2 >= self.start:
                return {"k": "field", "of": self.receiver(k - 2), "name": v}
            return {"k": "name", "name": v}
        if v == ")":
            o = p.match_open(k)
            if o in self.paren_call:
                return {"k": "call", "idx": self.paren_call[o]}
            # ((Type) expr).m()  -> cast
            if p.v(o + 1) == "(":
                try:
                    t, j = p.parse_type(o + 2, strict=True)
                    if p.v(j) == ")":
                        return {"k": "typed", "type": t}
                except ParseError:
                    pass
            if k - 1 == o + 1:  # (x).m()
                return self.receiver(k - 1)
            return {"k": "?"}
        if v == "]":
            o = p.match_open(k)
            return {"k": "elem", "of": self.receiver(o - 1)}
        if kind == "str":
            return {"k": "typed", "type": type_info("String")}
        return {"k": "?"}

    def try_local(self, j):
        """If a local variable declaration starts at j, record it."""
        p = self.p
        prev = p.v(j - 1)
        if prev in (".", "new", "::") or (p.k(j - 1) == "id" and prev not in ("final", "instanceof")
                                           and prev not in EXPR_PREFIX_WORDS):
            return
        if prev in EXPR_PREFIX_WORDS:
            return
        try:
            t, q = p.parse_type(j, strict=True)
        except ParseError:
            return
        if p.k(q) != "id" or p.v(q) in KEYWORDS:
            return
        after = p.v(q + 1)
        if after not in ("=", ";", ",", ":", ")", "[", "&&", "||", "->", "?"):
            return
        name = p.v(q)
        if t["name"] == "var":
            if after == "=" and p.v(q + 2) == "new":
                try:
                    t, _ = p.parse_type(q + 3, strict=True)
                except ParseError:
                    t = None
            elif after == "=" and p.v(q + 2) == "(":
                try:
                    t2, r = p.parse_type(q + 3, strict=True)
                    t = t2 if p.v(r) == ")" else None
                except ParseError:
                    t = None
            elif after == ":":
                # for (var x : coll)
                if p.k(q + 2) == "id" and p.v(q + 3) == ")":
                    self.out["locals"].setdefault(name, {"elemOf": p.v(q + 2)})
                return
            else:
                t = None
            if t is None:
                return
        if name not in self.out["locals"]:
            self.out["locals"][name] = t
        self.out["typeRefs"].append(t)

    def scan_assignment(self, j):
        p = self.p
        start = j - 1
        while start >= self.start:
            if p.v(start) == "]":
                start = p.match_open(start) - 1
                continue
            if p.k(start) != "id":
                return
            if start - 2 < self.start or p.v(start - 1) != ".":
                break
            start -= 2
        if start < self.start:
            return
        end = p.expr_end(j + 1, self.end)
        if end > j + 1:
            self.out["values"].append({"kind": "assignment", "line": p.line(j),
                                       "label": self.expression(start, j), "op": p.v(j),
                                       "value": self.expression(j + 1, end)})

    def scan(self):
        p = self.p
        j = self.start
        end = self.end
        while j < end:
            tok = p.t[j]
            v = tok.v
            if tok.k == "id":
                if v == "return" and p.v(j + 1) != ";":
                    value = self.expression(j + 1, p.expr_end(j + 1, end))
                    if value:
                        self.out["values"].append({"kind": "return", "line": tok.line, "value": value})
                if v == "new":
                    j = self.scan_new(j)
                    continue
                if v not in KEYWORDS or v in PRIMITIVES:
                    self.try_local(j)
                nxt = p.v(j + 1)
                if nxt == "->" and p.v(j - 1) in ("(", ","):
                    self.lambda_params([v], j)
                if nxt == "(" and (j + 1) not in self.consumed and v not in NOT_CALLS:
                    self.scan_call(j)
                elif nxt == "." and p.v(j + 2) == "class" and v not in KEYWORDS:
                    self.out["typeRefs"].append(type_info(v))
                elif v == "catch" and nxt == "(":
                    try:
                        q = j + 2
                        while p.v(q) in ("final", "@"):
                            q = p.annotation(q)[1] if p.v(q) == "@" else q + 1
                        while True:
                            t, q = p.parse_type(q, strict=True)
                            self.out["typeRefs"].append(t)
                            if p.v(q) == "|":
                                q += 1
                                continue
                            break
                        if p.k(q) == "id":
                            self.out["locals"].setdefault(p.v(q), t)
                    except ParseError:
                        pass
            elif tok.k == "op":
                if v in ("=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="):
                    self.scan_assignment(j)
                if v == ")" and p.v(j + 1) == "->":
                    o = p.match_open(j)
                    names = [p.v(q) for q in range(o + 1, j) if p.k(q) == "id" and p.v(q + 1) in (",", ")")]
                    self.lambda_params(names, o)
                if v == "::":
                    self.scan_ref(j)
                elif v == "(" and p.k(j + 1) == "id" and p.v(j - 1) not in ("if", "while", "for", "switch"):
                    self.try_cast(j)
            j += 1

    def lambda_params(self, names, at):
        """Remember untyped lambda params; their type comes from the enclosing call's receiver."""
        p = self.p
        depth = 0
        k = at - 1
        while k >= self.start:
            v = p.v(k)
            if p.k(k) == "op":
                if v in (")", "]"):
                    depth += 1
                elif v in ("(", "["):
                    if depth == 0:
                        break
                    depth -= 1
                elif v in ("{", "}", ";") and depth == 0:
                    return
            k -= 1
        if k < self.start or k not in self.paren_call:
            return
        idx = self.paren_call[k]
        for pos, n in enumerate(names):
            self.out["locals"].setdefault(n, {"lambdaOf": idx, "pos": pos})

    def try_cast(self, j):
        p = self.p
        if p.k(j - 1) == "id" and p.v(j - 1) not in EXPR_PREFIX_WORDS:
            return
        try:
            t, q = p.parse_type(j + 1, strict=True)
        except ParseError:
            return
        if p.v(q) != ")":
            return
        nxt = p.t[q + 1]
        base = t["name"].split(".")[-1]
        if not base[:1].isupper():
            return
        if nxt.k in ("id", "str", "num", "chr") or nxt.v in ("(", "!", "~"):
            if nxt.k == "id" and nxt.v in ("instanceof",):
                return
            self.out["typeRefs"].append(t)

    def scan_new(self, j):
        p = self.p
        line = p.line(j)
        try:
            t, q = p.parse_type(j + 1, strict=False)
        except ParseError:
            return j + 1
        # new Foo<>()  -> parse_type handles '<>' since type_args returns [] on '<>'
        if p.v(q) == "(":
            args, close = self.arguments(q)
            self.consumed.add(q)
            self.add_call({"k": "new", "type": t, "argc": len(args), "args": args, "line": line, "pos": close}, q)
            self.out["typeRefs"].append(t)
            nxt = close + 1
            if p.v(nxt) == "{":
                # anonymous class: keep scanning inside it (calls belong to this method)
                self.out["typeRefs"].append(t)
            return q
        if p.v(q) == "[" or p.v(q) == "{":
            self.out["typeRefs"].append(t)
        return q

    def scan_call(self, j):
        p = self.p
        name = p.v(j)
        prev = p.v(j - 1)
        pk = p.k(j - 1)
        # a declaration inside an anonymous / local class: `void foo(`, `List<X> foo(`, `int[] foo(`
        if pk == "id" and prev not in EXPR_PREFIX_WORDS:
            return
        if prev == "]" and p.v(j - 2) == "[":
            return
        # annotation inside a body: @Foo(...) or @a.b.Foo(...)
        q = j - 1
        while p.v(q) == "." and p.k(q - 1) == "id":
            q -= 2
        if p.v(q) == "@":
            return
        recv = None
        if prev == ">":
            o = j - 1
            depth = 0
            while o >= self.start:
                if p.v(o) == ">":
                    depth += 1
                elif p.v(o) == "<":
                    depth -= 1
                    if depth == 0:
                        break
                elif p.v(o) in (";", "{", "}", "(", ")", "="):
                    o = -1
                    break
                o -= 1
            if o >= self.start and p.v(o - 1) == ".":
                recv = self.receiver(o - 2)
            elif o >= self.start:
                return  # generic method declaration
        args, close = self.arguments(j + 1)
        call = {"k": "call", "name": name, "argc": len(args), "args": args, "line": p.line(j), "pos": close}
        if name in ("this", "super"):
            call = {"k": "ctorcall", "which": name, "argc": len(args), "args": args, "line": p.line(j), "pos": close}
        elif recv is not None:
            call["recv"] = recv
        elif prev == ".":
            call["recv"] = self.receiver(j - 2)
        else:
            call["recv"] = {"k": "self"}
        self.add_call(call, j + 1)

    def scan_ref(self, j):
        p = self.p
        name = p.v(j + 1)
        if p.k(j + 1) != "id":
            return
        k = j - 1
        if p.v(k) == ">":  # List<String>::size
            depth = 0
            while k >= self.start:
                if p.v(k) == ">":
                    depth += 1
                elif p.v(k) == "<":
                    depth -= 1
                    if depth == 0:
                        k -= 1
                        break
                k -= 1
        if p.v(k) == "]" and p.v(k - 1) == "[":  # int[]::new
            return
        recv = self.receiver(k)
        if name == "new":
            if recv["k"] == "name":
                t = type_info(recv["name"])
            elif recv["k"] == "field":
                t = type_info(flatten(recv) or "?")
            else:
                return
            self.add_call({"k": "new", "type": t, "argc": -1, "line": p.line(j), "ref": True, "pos": j}, None)
            return
        self.add_call({"k": "call", "name": name, "argc": -1, "line": p.line(j), "recv": recv,
                       "ref": True, "pos": j}, None)


def flatten(recv):
    """a.b.C as a dotted string if the receiver is a plain name chain."""
    if recv["k"] == "name":
        return recv["name"]
    if recv["k"] == "field":
        base = flatten(recv["of"])
        return base + "." + recv["name"] if base else None
    return None


def parse_source(text, path=""):
    fp = FileParser(text, path).parse()
    return {
        "package": fp.package,
        "imports": fp.imports,
        "wildcards": fp.wildcards,
        "staticImports": fp.static_imports,
        "types": fp.types,
        "errors": fp.errors,
        "lines": fp.t[-1].line if fp.t else 0,
    }
