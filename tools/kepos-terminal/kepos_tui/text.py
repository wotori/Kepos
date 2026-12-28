"""Plain terminal text, measured in character cells."""
import unicodedata


def safe(text):
    return "".join(c if c.isprintable() else " " for c in text)


def size(c):
    if ord(c) < 0x300:
        return 1
    if unicodedata.combining(c):
        return 0
    return 2 if unicodedata.east_asian_width(c) in "WF" else 1


def cells(text):
    return sum(map(size, text))


def clip(text, width):
    used = 0
    for i, char in enumerate(text):
        used += size(char)
        if used > width:
            return text[:i]
    return text


def wrap(text, width):
    """Wrap Latin/Cyrillic at spaces and long unbroken words at cell boundaries."""
    for raw in text.split("\n"):
        line = safe(raw.expandtabs(4))
        start = 0
        while len(line) - start > width // 2:
            chunk = clip(line[start:start + width + 1], width)
            if start + len(chunk) == len(line):
                break
            space = chunk.rfind(" ")
            cut = space + 1 if space > width // 2 else len(chunk)
            yield chunk[:cut].rstrip()
            start += cut
        yield line[start:]
