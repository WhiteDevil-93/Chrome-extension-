"""DIG: what the page implies but does not print — pages, scrolls, links, indexes.

Where FIND reads one document, DIG walks the shape around it: the pagination
grammar the gallery obeys (or the ``rel="next"`` chain it states outright), the
infinite scroll's idle point, the related-links graph pruned to the host and
depth-capped, and the cheap oracles (sitemap, RSS, wayback) that list what the
site forgot it published. Everything here is metered page-by-page and halts on
repetition, not on hope.
"""

from ._fetch import PageResponse, page_fetch, page_get
from .link_graph import LinkGraph
from .pagination_solver import PaginationSolver, infer_grammar
from .scroll_driver import ScrollDriver
from .sitemap_and_archive import OracleHit, SitemapAndArchive

__all__ = [
    "LinkGraph",
    "OracleHit",
    "PageResponse",
    "PaginationSolver",
    "ScrollDriver",
    "SitemapAndArchive",
    "infer_grammar",
    "page_fetch",
    "page_get",
]
