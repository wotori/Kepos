import os, resource, runpy, sys
cpu_limit = int(sys.argv.pop()) + 1
for kind, limit in [(resource.RLIMIT_CPU, cpu_limit), (resource.RLIMIT_FSIZE, 0),
                    (resource.RLIMIT_NOFILE, 64), (resource.RLIMIT_NPROC, 0),
                    (resource.RLIMIT_CORE, 0)]:
    resource.setrlimit(kind, (limit, limit))
os.write(2, b"KEPOS_READY\n")
method = sys.argv.pop()
if method:
    # A short launch cannot exercise all event handlers. For a reported
    # bound-method arity error, reject the same defect before starting.
    import ast
    with open("main.py", "rb") as f:
        tree = ast.parse(f.read(), filename="main.py")
    for cls in (node for node in ast.walk(tree) if isinstance(node, ast.ClassDef)):
        functions = [node for node in cls.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))]
        for fn in functions:
            if fn.name != method or fn.decorator_list or fn.args.args or fn.args.posonlyargs or fn.args.vararg:
                continue
            for other in functions:
                for call in ast.walk(other):
                    if (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                            and call.func.attr == method and isinstance(call.func.value, ast.Name)
                            and call.func.value.id == "self"):
                        raise TypeError(f"line {fn.lineno}: self.{method}() requires def {method}(self)")
runpy.run_path("main.py", run_name="__main__")
