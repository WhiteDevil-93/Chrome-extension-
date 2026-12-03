"""Balanced-brace extraction: the JSON object starting at ``start``, nothing more.

Naive ``\\{.*\\}`` on a script tag eats the closing ``</script>`` of one blob and
the opening of the next when a page embeds two states; counting braces with
string awareness stops exactly at the object's own end.
"""

from __future__ import annotations


def _balanced(text: str, start: int) -> str:
    depth = 0
    in_string = False
    escaped = False
    for index in range(start, len(text)):
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[start : index + 1]
    return text[start:]
