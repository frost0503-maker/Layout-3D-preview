"""Membuat models/models.json dari isi folder models/.
File langsung di models/ = satu layout (varian _low/_med/_high digabung).
Subfolder di models/ = satu layout (mis. gltf + bin + tekstur)."""
import json, re
from pathlib import Path

ROOT = Path("models")
MODEL = {".glb", ".gltf", ".obj", ".fbx", ".stl", ".ply", ".dae", ".3mf", ".zip", ".gz"}
LOD = re.compile(r"[_-](low|med|mid|medium|high)$", re.I)

def base_name(p):
    name = p.name[:-3] if p.suffix.lower() == ".gz" else p.name
    return LOD.sub("", Path(name).stem)

layouts = {}
for item in sorted(ROOT.iterdir()):
    if item.name.startswith("."):
        continue
    if item.is_dir():
        files = [f for f in sorted(item.rglob("*")) if f.is_file() and not f.name.startswith(".")]
        if any(f.suffix.lower() in MODEL for f in files):
            layouts.setdefault(item.name, []).extend(files)
    elif item.suffix.lower() in MODEL:
        layouts.setdefault(base_name(item), []).append(item)
    elif item.suffix.lower() in {".mtl", ".bin"}:
        print(f"Catatan: taruh {item.name} dalam subfolder bersama modelnya.")

data = [{"name": n, "files": [f.relative_to(ROOT).as_posix() for f in fs]} for n, fs in layouts.items()]
(ROOT / "models.json").write_text(json.dumps({"layouts": data}, indent=2), encoding="utf-8")
print(f"{len(data)} layout ditemukan.")
