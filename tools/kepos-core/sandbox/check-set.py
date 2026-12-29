import ast, importlib.machinery, json, pathlib, sys
names = sys.argv[1:]
local = {n[:-3] for n in names}
for name in names:
    try:
        text = pathlib.Path(name).read_text(encoding="utf-8")
        tree = ast.parse(text, filename=name)
        compile(tree, name, "exec", dont_inherit=True)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                deps = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                deps = [node.module or ""] if not node.level else [""]
            else:
                continue
            for dep in deps:
                base = dep.split(".")[0]
                if (dep in local or base in sys.builtin_module_names or
                    base and importlib.machinery.PathFinder.find_spec(base, sys.path) is not None):
                    continue
                print(json.dumps([name, "dependency", node.lineno]))
                sys.exit(0)
    except SyntaxError as e:
        print(json.dumps([name, "syntax", e.lineno]))
        sys.exit(0)
print("[]")
