"""Check UTF-8 GIS XML from stdin with Expat and a conservative active-content policy."""

import re
import sys
from xml.parsers import expat

BLOCKED_ELEMENTS = {
    "script", "foreignobject", "iframe", "object", "embed", "applet", "style",
    "animate", "animatecolor", "animatemotion", "animatetransform", "set", "discard",
    "link", "html", "body", "form", "editforminit", "editforminitcode", "editforminitfilepath",
    "maptip", "attributeeditorhtmlelement", "composerhtml",
}
LINK_ATTRIBUTES = {"href", "src", "srcset", "poster", "action", "formaction", "base"}
CSS_ATTRIBUTES = {
    "style", "fill", "stroke", "filter", "mask", "clip-path", "cursor", "color-profile",
    "marker", "marker-start", "marker-mid", "marker-end",
}
FRAGMENT = r"#[a-zA-Z0-9_.:-]+"
LOCAL_URL = re.compile(r"""url\(\s*(?:"FRAGMENT"|'FRAGMENT'|FRAGMENT)\s*\)""".replace("FRAGMENT", FRAGMENT), re.I)
URL_FUNCTION = re.compile(r"\b(?:url|expression)\s*\(", re.I)
DANGEROUS_SCHEME = re.compile(r"javascript:|vbscript:|data:text/html", re.I)
EMBEDDED_MARKUP = re.compile(r"</?[A-Za-z_][\w:.-]*(?=[\s/>])|<!--|<\?")
HTML_NAMESPACE = "http://www.w3.org/1999/xhtml"
SVG_NAMESPACE = "http://www.w3.org/2000/svg"


class Refusal(Exception):
    """Active XML content or a construct outside the accepted XML subset."""


def forbid(feature):
    raise Refusal(f"{feature} is forbidden.")


def check_value(value, css=False):
    if DANGEROUS_SCHEME.search(re.sub(r"[\s\x00-\x20]", "", value)):
        forbid("An active URI")
    if EMBEDDED_MARKUP.search(value):
        forbid("Embedded markup")
    if css and any(token in value for token in ("\\", "/*", "@")):
        forbid("CSS escapes, comments or at-rules")
    if URL_FUNCTION.search(LOCAL_URL.sub("", value)):
        forbid("A CSS expression or non-fragment URL")


def main():
    parser = expat.ParserCreate("UTF-8", " ")
    elements = []
    text = []

    def flush_text():
        if text:
            css = bool(elements and elements[-1] in {"cssparameter", "svgparameter"})
            check_value("".join(text), css)
            text.clear()

    def start(name, attributes):
        flush_text()
        namespace, _, local = name.rpartition(" ")
        local = local.lower()
        if not elements and sys.argv[1] == ".svg" and (local != "svg" or namespace not in ("", SVG_NAMESPACE)):
            forbid("A non-SVG document root")
        elements.append(local)
        if len(elements) > 128:
            forbid("XML nesting deeper than 128 elements")
        if local in BLOCKED_ELEMENTS or namespace == HTML_NAMESPACE:
            forbid(f"Element {local[:96]}")
        for name, value in attributes.items():
            local = name.rpartition(" ")[2].lower()
            if local.startswith("on"):
                forbid(f"Event attribute {local[:96]}")
            if local in {"html", "srcdoc"}:
                forbid("An embedded HTML attribute")
            if local in LINK_ATTRIBUTES and not re.fullmatch(FRAGMENT, value):
                forbid("A non-fragment XML link")
            check_value(value, local in CSS_ATTRIBUTES)

    def end(_name):
        flush_text()
        elements.pop()

    def declaration(version, encoding, _standalone):
        if version != "1.0" or (encoding is not None and encoding.lower() != "utf-8"):
            forbid("An XML declaration outside UTF-8 XML 1.0")

    parser.XmlDeclHandler = declaration
    parser.StartDoctypeDeclHandler = lambda *_: forbid("A document type declaration")
    parser.EntityDeclHandler = lambda *_: forbid("An entity declaration")
    parser.ExternalEntityRefHandler = lambda *_: forbid("An external entity")
    parser.ProcessingInstructionHandler = lambda *_: forbid("A processing instruction")
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = text.append
    try:
        parser.ParseFile(sys.stdin.buffer)
    except Refusal as error:
        print(f"{error} Line {parser.CurrentLineNumber}, column {parser.CurrentColumnNumber + 1}.")
        return 2
    except expat.ExpatError as error:
        print(f"Malformed XML ({error}).")
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
