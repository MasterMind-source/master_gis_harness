"""Public owner guard checks actual source declarations without modifying other packages."""
from pathlib import Path
import re


def test_only_new_tool_owner_and_legacy_tools_not_registered():
    root=Path(__file__).resolve().parents[1]
    index=(root/'src/index.ts').read_text()
    assert re.findall(r"name:'([^']+)'",index)==['spatial.relate']
    assert "export const name = 'gis-vector-spatial-join'" in index
    assert 'export default' not in index
    owners=[]
    for p in root.parent.rglob('src/*'):
        if p.is_file() and p.suffix in ('.ts','.js'):
            if re.search(r"name\s*:\s*['\"]spatial\.relate['\"]",p.read_text()):owners.append(p)
    assert owners==[root/'src/index.ts']
    assert 'spatial.count_intersections' not in index and 'vector.clip' not in index
