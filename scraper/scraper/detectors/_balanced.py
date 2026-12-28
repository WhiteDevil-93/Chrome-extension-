"""Balanced-brace extraction: the JSON object starting at ``start``, nothing more.

Naive ``\\{.*\\}`` on a script tag eats the closing ``</script>`` of one blob and
the opening of the next when a page embeds two states; counting braces with
string awareness stops exactly at the object's own end.
"""

from __future__ import annotations


def _balanced(text: str, start: int) -> str:
    depth = 0
    quote: str | None = None
    escaped = False
    for index in range(start, len(text)):
        char = text[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in ('"', "'"):
            # JS hydration objects use both quote styles. A brace inside
            # either kind of string is data, not the end of the object.
            quote = char
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[start : index + 1]
    return text[start:]
