"""Bounded UTF-8 cartography XML and static SVG readers, before Qt processes bytes."""

import os
import re
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.parsers import expat


class Refusal(Exception):
    """Expected worker failure with a stable diagnostic code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


SLD = "http://www.opengis.net/sld"
OGC = "http://www.opengis.net/ogc"
SVG = "http://www.w3.org/2000/svg"
XLINK = "http://www.w3.org/1999/xlink"
ROOTS = {"qml": "qgis", "sld": f"{{{SLD}}}StyledLayerDescriptor", "svg": f"{{{SVG}}}svg", "qpt": "Layout"}
BLOCKED = {
    "script", "foreignobject", "iframe", "object", "embed", "applet", "animate", "animatemotion",
    "animatetransform", "animatecolor", "set", "discard", "html", "body", "form", "editforminit",
    "editforminitcode", "editforminitfilepath", "maptip", "qgisproject", "attributeactions",
}
MARKUP = re.compile(r"<(?:/?[a-z_][\w:.-]*(?=[\s/>])|[!?])", re.I)
URI = re.compile(r"(?:javascript|vbscript|file|https?|ftp|data)\s*:", re.I)
FUNCTION = re.compile(r"\b(?:url|expression)\s*\(", re.I)
FRAGMENT_URL = re.compile(r"url\(\s*#[\w.-]+\s*\)", re.I)
FRAGMENT = re.compile(r"#[\w:.-]+")


def parse_xml(content, kind):
    """Parse only data XML; allowed SLD symbol links stay relative and are never fetched."""
    require(0 < len(content) <= (12000 if kind == "svg" else 4 * 2**20), "UNSAFE_XML", "XML exceeds its byte limit.")
    def fail(*_):
        raise Refusal("UNSAFE_XML", "XML contains a forbidden declaration, reference or element.")

    def check(value):
        if MARKUP.search(value) or URI.search(re.sub(r"\s+", "", value)) or FUNCTION.search(FRAGMENT_URL.sub("", value)):
            fail()

    parser = expat.ParserCreate("UTF-8", " ")
    parser.StartDoctypeDeclHandler = fail
    parser.EntityDeclHandler = fail
    parser.ExternalEntityRefHandler = fail
    parser.ProcessingInstructionHandler = fail
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    parser.XmlDeclHandler = lambda version, encoding, _: (
        fail() if version != "1.0" or encoding and encoding.lower() != "utf-8" else None
    )
    depth = count = 0
    text = []

    def flush():
        if text:
            check("".join(text))
            text.clear()

    def start(name, attrs):
        nonlocal depth, count
        flush()
        depth += 1
        count += 1
        namespace, _, local = name.rpartition(" ")
        allowed = {"sld": {"", SLD, OGC}, "svg": {"", SVG}, "qml": {""}, "qpt": {""}}
        token = local.lower()
        if depth > 96 or count > 40000 or namespace not in allowed[kind] or token in BLOCKED:
            fail()
        if token in {"style", "image", "use", "filter"} and kind == "svg":
            fail()
        for attr, value in attrs.items():
            key = attr.rpartition(" ")[2].lower()
            if key.startswith("on") or key in {"base", "src", "srcdoc", "html", "schemalocation", "nonamespaceschemalocation"}:
                fail()
            if key == "href" and not (kind == "svg" and FRAGMENT.fullmatch(value)
                                     or kind == "sld" and token == "onlineresource"
                                     and attr == XLINK + " href" and re.fullmatch(r"symbol-[0-9]+\.svg", value)):
                fail()
            check(value)

    def end(_):
        nonlocal depth
        flush()
        depth -= 1

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = text.append
    try:
        content.decode("utf-8", "strict")
        parser.Parse(content, True)
        root = ET.fromstring(content)
    except (UnicodeError, expat.ExpatError, ET.ParseError) as error:
        raise Refusal("UNSAFE_XML", "Expected well-formed UTF-8 XML without a DTD.") from error
    require(root.tag == ROOTS[kind], "INVALID_XML", f"Unexpected {kind.upper()} document root.")
    return root


def read_xml(path, kind):
    """Read one bounded XML file before parsing."""
    limit = 12000 if kind == "svg" else 4 * 2**20
    with path.open("rb") as stream:
        return parse_xml(stream.read(limit + 1), kind)


def configure_qgis(scratch, prefix, version):
    """Create a private QGIS profile before importing Qt or QGIS."""
    variables = {
        "HOME": "home", "XDG_CONFIG_HOME": "config", "XDG_CACHE_HOME": "cache",
        "XDG_DATA_HOME": "data", "XDG_RUNTIME_DIR": "runtime", "QGIS_CUSTOM_CONFIG_PATH": "qgis",
    }
    for name, leaf in variables.items():
        path = scratch / leaf
        path.mkdir(mode=0o700)
        os.environ[name] = str(path)
    os.environ.update(QT_QPA_PLATFORM="offscreen", QT_LOGGING_RULES="*.debug=false", PROJ_NETWORK="OFF",
                      GDAL_PAM_ENABLED="NO", GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR")
    from qgis.core import Qgis, QgsApplication
    require(Qgis.QGIS_VERSION == version, "VERSION", "The PyQGIS version differs from the deployment setting.")
    QgsApplication.setPrefixPath(prefix, True)
    app = QgsApplication([], False, str(Path(os.environ["QGIS_CUSTOM_CONFIG_PATH"])))
    app.setMaxThreads(1)
    app.initQgis()
    return app
