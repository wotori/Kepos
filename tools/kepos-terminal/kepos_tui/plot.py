"""Small function plots for the terminal. Only the arithmetic of web/src/math/curve.ts."""
import math
import operator
import re


_FUNCTIONS = {"sin": math.sin, "cos": math.cos, "tan": math.tan, "exp": math.exp,
              "sqrt": math.sqrt, "abs": abs, "ln": math.log, "log": math.log}
_BINARY = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv,
           "^": math.pow}
_PRIORITY = {"+": 1, "-": 1, "*": 2, "/": 2, "^": 4}
_DOTS = ((1, 2, 4, 64), (8, 16, 32, 128))


def _combine(op, left, right):
    return lambda x: op(left(x), right(x))


def _curve(source):
    """Parse bounded, untrusted text into functions over real floats only."""
    if len(source) > 200:
        raise ValueError
    source = re.sub(r"^(?:f\(x\)|y)\s*=\s*", "", source.strip().lower())
    source = source.replace("π", "pi").replace("−", "-").replace("²", "^2")
    tokens = re.findall(r"[a-z]+|[0-9]+\.?[0-9]*|\.[0-9]+|\S", source)
    if len(tokens) > 100:
        raise ValueError
    tokens.reverse()

    def operand():
        name = tokens.pop()
        if name == "x":
            return lambda x: x
        if name in ("-", "+"):
            arg = expression(3)
            return arg if name == "+" else lambda x: -arg(x)
        if name == "(" or name in _FUNCTIONS:
            if name != "(" and tokens.pop() != "(":
                raise ValueError
            arg = expression()
            if tokens.pop() != ")":
                raise ValueError
            return arg if name == "(" else lambda x: _FUNCTIONS[name](arg(x))
        value = math.pi if name == "pi" else math.e if name == "e" else float(name)
        if not math.isfinite(value):
            raise ValueError
        return lambda x: value

    def expression(priority=0):
        left = operand()
        while tokens and _PRIORITY.get(tokens[-1], -1) >= priority:
            symbol = tokens.pop()
            # Powers associate to the right, with higher precedence than unary minus.
            right = expression(_PRIORITY[symbol] + (symbol != "^"))
            left = _combine(_BINARY[symbol], left, right)
        return left

    try:
        fn = expression()
    except IndexError:
        raise ValueError from None
    if tokens:
        raise ValueError
    return fn


def _samples(fn, center):
    # Odd sample count includes both endpoints and the exact origin.
    for i in range(-2 * center, 2 * center + 1):
        try:
            y = fn(5 * i / (2 * center))
            yield y if math.isfinite(y) else None
        except (ArithmeticError, ValueError):
            yield None


def _trace(values, bound, cols, rows, zero):
    """Two by four dots per cell. Don't draw across domain holes and jumps."""
    dots = [[0] * cols for _ in range(rows)]
    scale = 4 * max(zero, rows - 1 - zero)
    last = None
    for i, value in enumerate(values):
        if value is None or abs(value) > bound:
            last = None
            continue
        y = round(4 * zero + 1 - value / bound * scale)
        if last is None or abs(y - last) > rows * 2:
            last = y
        for j in range(min(y, last), max(y, last) + 1):
            x = i if abs(y - j) <= abs(last - j) else i - 1
            dots[j // 4][x // 2] |= _DOTS[x % 2][j % 4]
        last = y
    return dots


def chart(source: str, width: int) -> tuple:
    """Render a plot on [−5, 5], or leave the caller's text fallback intact."""
    if width < 24:
        return ()
    try:
        fn = _curve(source)
    except ValueError:
        return ()
    center = min(55, (width - 8) // 2)
    values = list(_samples(fn, center))
    finite = sorted(abs(y) for y in values if y is not None)
    if not finite:
        return ()
    # A sample very near a pole should not flatten the rest of the curve.
    peak = finite[int(0.97 * len(finite))] or finite[-1] or 1
    bound = peak * 1.12
    if not math.isfinite(bound):
        bound = peak
    label = str(round(bound)) if 100 <= bound < 1000 else f"{bound:.2g}".replace("-", "−")
    pad = len(label) + 2
    room = (width - pad - 3) // 2
    if center > room:
        center = room
        values = list(_samples(fn, center))
    cols = 2 * center + 1
    rows = min(11, max(7, cols // 6)) | 1
    data = [v for v in values if v is not None]
    if not data:
        return ()
    zero = rows // 2
    if min(data) >= 0 and max(data) > 0:
        zero = rows - 1
    elif max(data) <= 0 and min(data) < 0:
        zero = 0
    dots = _trace(values, bound, cols, rows, zero)
    labels = {0: label, rows - 1: "−" + label, zero: "0"}
    out = []
    for row, line in enumerate(dots):
        if row == zero:
            axis = ["─"] * cols
            for tick in range(-5, 6) if center >= 10 else (-5, 0, 5):
                axis[center + round(center * tick / 5)] = "┼" if not tick else "┬"
        else:
            axis = [" "] * cols
            axis[center] = "↑" if row == 0 else "│"
        body = "".join(chr(0x2800 + b) if b else axis[i] for i, b in enumerate(line))
        tail = " x" if row == zero else ""
        out.append((labels.get(row, "").rjust(pad - 1) + " " + body + tail).rstrip())
    out.append(" " * (pad - 1) + "−5" + "0".rjust(center) + "5".rjust(center))
    return tuple(out)
