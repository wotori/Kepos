"""Keyboard navigation and a read-only map of one conversation snapshot."""
import curses

from . import preview
from .library import tree_nodes


def move(key, index, length, page):
    if key == curses.KEY_HOME:
        return 0
    if key == curses.KEY_END:
        return max(0, length - 1)
    delta = {curses.KEY_UP: -1, "k": -1, curses.KEY_DOWN: 1, "j": 1,
             curses.KEY_PPAGE: -page, curses.KEY_NPAGE: page}.get(key, 0)
    return max(0, min(length - 1, index + delta))


class TreeMap:
    """Fold by branch ID. Always follow the actual source turn, even across folders."""

    def __init__(self, chat, graph, branch, at, folded):
        self.chat, self.graph, self.branch = chat, graph, branch
        self.folded = folded
        self.nodes = {node.key: node for node in tree_nodes(graph)}
        self.stars = [node.key for node in self.nodes.values() if node.insights]
        self.overview = self.detail = False
        self.before_overview = None
        self.page, self.limit, self.offset = 1, 0, 0
        self._cache = None
        # The selected turn in the inherited part of a chat belongs to its ancestor.
        start = next((key for key in self.nodes if at and key[1] == at), (branch, None))
        self.start = start if start in self.nodes else ("root", None)
        self.reveal(self.start)

    @property
    def node(self):
        return self.rows[self.index]

    def ancestors(self, key):
        while key is not None:
            yield key
            key = self.nodes[key].parent

    def reveal(self, key):
        """Keep folds outside the path and never hide the requested row."""
        for ancestor in self.ancestors(self.nodes[key].parent):
            if ancestor[1] is None:
                self.folded.discard(ancestor[0])
        self.rows = tree_nodes(self.graph, self.folded, self.overview)
        self.index = next(i for i, row in enumerate(self.rows) if row.key == key)
        self.offset = 0

    def details(self, width):
        node = self.node
        cache = node.key, width
        if cache != self._cache:
            origin = self.nodes[node.parent].number if node.is_branch and node.parent else 0
            self._lines = preview.lines(self.graph, *node.key, width, origin)
            self._cache = cache
        self.limit = max(0, len(self._lines) - self.page)
        self.offset = min(self.offset, self.limit)
        return self._lines[self.offset:self.offset + self.page]

    def handle(self, key):
        """Return False to dismiss. Enter is handled by the owner of the chat."""
        node = self.node
        if key == "\t" or (key == "\x1b" and self.detail):
            self.detail = not self.detail
            self.offset = 0
        elif key in ("b", "q", "\x1b"):
            return False
        elif self.detail and key in (curses.KEY_LEFT, curses.KEY_RIGHT):
            self.index = move("j" if key == curses.KEY_RIGHT else "k", self.index, len(self.rows), self.page)
            self.offset = 0
        elif self.detail:
            self.offset = move(key, self.offset, self.limit + 1, self.page)
        elif key == " " and self.graph["branches"]:
            self.overview = not self.overview
            target = node.key
            if self.overview:
                self.before_overview = node
                if not node.is_branch and not node.children:
                    target = node.parent
            elif (self.before_overview.parent == target and not self.before_overview.is_branch
                  and not self.before_overview.children and target[0] not in self.folded):
                target = self.before_overview.key
            self.reveal(target)
        elif key == "*" and self.stars:
            # Search the complete map, not just the visible rows.
            keys = list(self.nodes)
            after = keys[keys.index(node.key) + 1:]
            target = next((k for k in after if self.nodes[k].insights), self.stars[0])
            self.overview = False
            self.reveal(target)
        elif key == "g":
            self.overview = False
            self.reveal(self.start)
        elif key == curses.KEY_LEFT:
            if node.is_branch and node.children and node.key[0] not in self.folded:
                self.folded.add(node.key[0])
                self.reveal(node.key)
            elif node.parent:
                self.reveal(node.parent)
        elif key == curses.KEY_RIGHT:
            if node.children:
                if node.is_branch and node.key[0] in self.folded:
                    self.folded.remove(node.key[0])
                    self.reveal(node.key)
                else:
                    self.index += 1
        else:
            self.index = move(key, self.index, len(self.rows), self.page)
        return True
