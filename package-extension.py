# Crea dist/connected-reading-<versión>.zip con lo que se distribuye: la carpeta extension/ sin la página de diagnóstico.
import json, pathlib, zipfile

root = pathlib.Path(__file__).parent / 'extension'
version = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))['version']
target = root.parent / 'dist' / f'connected-reading-{version}.zip'
target.parent.mkdir(exist_ok=True)
with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as package:
    for path in sorted(root.rglob('*')):
        if path.is_file() and not path.name.startswith('spike'):
            package.write(path, path.relative_to(root).as_posix())
print(target, f'{target.stat().st_size} bytes')
