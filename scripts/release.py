# SPDX-License-Identifier: MPL-2.0
"""Build one complete release, or exercise the shipped executable on a native runner."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
VERSION = json.loads((ROOT / 'package.json').read_text())['version']
TAG = f'v{VERSION}'
PREFIX = f'tern-omp-client-bridge-{TAG}'
TARGETS = ('windows-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64')


def client(target):
    return f'bridge-client-{target}' + ('.exe' if target == 'windows-x64' else '')


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def build(output):
    if output.exists():
        raise SystemExit(f'Refusing to replace {output}; use a new --output directory')
    if not re.fullmatch(r'\d+\.\d+\.\d+', VERSION) or f'version = "{VERSION}"' not in (ROOT / 'plugin.toml').read_text().splitlines():
        raise SystemExit('Expected matching stable package and plugin versions')
    if os.getenv('GITHUB_REF_TYPE') == 'tag' and os.getenv('GITHUB_REF_NAME') != TAG:
        raise SystemExit('Tag does not match package version')
    subprocess.run(['bun', 'run', 'build'], cwd=ROOT, check=True)
    subprocess.run(['bun', 'run', 'build:client'], cwd=ROOT, check=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temporary:
        staging = Path(temporary)
        assets = staging / 'assets'
        assets.mkdir()
        shutil.copytree(ROOT / 'dist', staging / PREFIX)
        for fmt in ('gztar', 'zip'):
            shutil.make_archive(str(assets / PREFIX), fmt, root_dir=staging, base_dir=PREFIX)
        for target in TARGETS:
            name = client(target)
            binary = ROOT / 'dist-client' / name
            report = json.loads(binary.with_name(name + '.json').read_bytes())
            if (report['target'] != target or report['version'] != VERSION or report['executable']['file'] != name
                    or report['lock'] != digest(ROOT / 'bun.lock') or report['executable']['sha256'] != digest(binary)):
                raise SystemExit(f'Client manifest mismatch: {name}')
            shutil.copy2(binary, assets / name)
        inventory = ''.join(f'{digest(path)}  {path.name}\n' for path in sorted(assets.iterdir()))
        (assets / 'SHA256SUMS').write_text(inventory, encoding='ascii', newline='\n')
        assets.rename(output)
        print(inventory, end='')


def smoke(output, target):
    binary = output / client(target)
    checksums = (output / 'SHA256SUMS').read_text().splitlines()
    expected = f'{digest(binary)}  {binary.name}'
    if [line for line in checksums if line.endswith('  ' + binary.name)] != [expected]:
        raise SystemExit('Missing, duplicate or incorrect client checksum')
    binary.chmod(0o700)
    with tempfile.TemporaryDirectory() as private:
        def run(*args, success=True):
            result = subprocess.run([str(binary), *args], text=True, capture_output=True, cwd=private,
                                    stdin=subprocess.DEVNULL, timeout=180)
            if (result.returncode == 0) != success or (not success and 'USAGE:' not in result.stderr):
                raise SystemExit(f'Unexpected client exit {result.returncode}: {result.stderr}')
            return result.stdout.strip()

        version = run('--version')
        if version != f'bridge-client {VERSION} (protocol 3, {target.replace("windows", "win32")})':
            raise SystemExit(f'Unexpected client version: {version}')
        help_text = run('--help')
        if 'paths-approve' not in help_text or 'PUBLIC' not in help_text or 'CONNECT' not in help_text or 'Ctrl-C' not in help_text:
            raise SystemExit('Missing client usage')
        run('server', success=False)
        state = Path(private) / 'new device'
        run('CONNECT', '--state-dir', str(state), success=False)
        if state.exists():
            raise SystemExit('CONNECT silently provisioned a device')
        public = run('PUBLIC', '--state-dir', str(state))
        if not re.fullmatch(r'ssh-ed25519 [A-Za-z0-9+/]{68}', public) or (state / 'client.json').exists():
            raise SystemExit('PUBLIC must return one public key and must not connect')
        print(f'{version}: SHA-256 OK, help, no server, no implicit registration, offline PUBLIC OK')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'release')
    parser.add_argument('--smoke', choices=TARGETS)
    args = parser.parse_args()
    if args.smoke:
        smoke(args.output.resolve(), args.smoke)
    else:
        build(args.output.resolve())
