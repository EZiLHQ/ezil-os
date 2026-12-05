"""Offline payload fixtures and a loopback-only TLS mirror of the R2 GET route."""
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import ssl
import struct
import subprocess
import sys
import tarfile

root = Path('/tmp/app-fixtures')
root.mkdir(exist_ok=True)
os.chdir(root)


def build():
    manifests = []
    for kind in ('tarball', 'deb', 'appimage'):
        app_id = 'fixture-' + kind
        tree = root / kind
        entry = {'appimage': 'AppRun', 'tarball': 'bin/notes', 'deb': 'usr/bin/notes'}[kind]
        binary = tree / entry
        binary.parent.mkdir(parents=True)
        script = '#!/bin/sh\nid -u > "$HOME/launched"\n'
        if kind == 'deb':
            script += 'exec python3 -I -m http.server "$PORT" --bind 0.0.0.0\n'
        else:
            script += 'exec sleep 300\n'
        binary.write_text(script)
        binary.chmod(0o755)
        artifact = root / (kind + '.artifact')
        if kind == 'tarball':
            with (tree / 'large').open('wb') as f:
                f.truncate(513 * 1024 ** 2)
            with tarfile.open(artifact, 'w:gz', compresslevel=1) as ar:
                ar.add(tree, arcname='.')
        elif kind == 'deb':
            (tree / 'DEBIAN').mkdir()
            (tree / 'DEBIAN/control').write_text('Package: ezil-notes-fixture\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: Fixture <app@example.org>\nDescription: test\n')
            (tree / 'DEBIAN/postinst').write_text('#!/bin/sh\ntouch /tmp/should-not-run\n')
            (tree / 'DEBIAN/postinst').chmod(0o755)
            subprocess.run(['dpkg-deb', '--build', tree, artifact], stdout=subprocess.DEVNULL, check=True)
            control = tree / 'DEBIAN/control'
            control.write_text(control.read_text().replace('Architecture: amd64', 'Architecture: arm64'))
            foreign = root / 'foreign.deb'
            subprocess.run(['dpkg-deb', '--build', tree, foreign], stdout=subprocess.DEVNULL, check=True)
            digest = hashlib.sha256(foreign.read_bytes()).hexdigest()
            foreign.rename(root / digest)
            (root / 'foreign.digest').write_text(digest)
        else:
            subprocess.run(['mksquashfs', tree, 'squash', '-noappend', '-processors', '1'], stdout=subprocess.DEVNULL, check=True)
            header = bytearray(Path('/bin/true').read_bytes())
            header[8:11] = b'AI\x02'
            stride, count = struct.unpack_from('<HH', header, 58)
            offset = struct.unpack_from('<Q', header, 40)[0] + stride * count
            artifact.write_bytes(header[:offset] + Path('squash').read_bytes())
        sha = hashlib.sha256(artifact.read_bytes()).hexdigest()
        artifact.rename(root / sha)
        manifests.append(dict(id=app_id, name=app_id, kind=kind, version='1.0.0',
                              sourceRepository='https://example.org/apps', publisher='Fixture', license='MIT',
                              access='Writes its launch result', open={'mode': 'preview', 'port': 3002} if kind == 'deb' else {'mode': 'desktop'}, entry=entry,
                              installedSize=513 * 1024 ** 2 + 64 if kind == 'tarball' else 1024,
                              artifacts={'x86_64': {'url': f'https://example.org/1.0.0/{kind}', 'sha256': sha}}))
        shutil.rmtree(tree)
    # Corrupted bytes under a claimed hash never reach unpack.
    (root / ('f' * 64)).write_bytes(b'bad checksum')
    print(json.dumps(manifests))


def serve():
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            sha = self.path.split('/')[-1]
            if not self.headers.get('x-ezil-auth', '').startswith('v2.') or not (root / sha).is_file():
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header('Content-Length', str((root / sha).stat().st_size))
            self.end_headers()
            with (root / sha).open('rb') as f:
                shutil.copyfileobj(f, self.wfile)

    server = http.server.HTTPServer(('127.0.0.1', 18443), Handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain('tls.crt', 'tls.key')
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    Path('/tmp/fixture-ready').touch()
    server.serve_forever()


build() if sys.argv[1] == 'build' else serve()
