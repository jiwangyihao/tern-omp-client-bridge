# SPDX-License-Identifier: MPL-2.0
"""python3 tests/host-19/acceptance.py /absolute/path/to/official/omp
   [--installed-loader /path/to/index.ts --installed-state-dir /pinned/state/directory]

Requires Bun 1.4.3 and the repo's frozen dependencies. Real installer, unbound
loopback broker, compiled host, PTY and TSP frames; not a physical Tern UI.
No user config, clipboard, model prompt, tool execution, or approval response.
Installed-loader mode requires Linux bubblewrap: the real entry, fixture broker
and transfer client run in one private network namespace. Only the fixture's
server.json masks the pinned endpoint; deployed files remain read-only and unchanged.
"""
import argparse
import base64
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import time

REPO = Path(__file__).resolve().parents[2]
CLI = str(REPO / 'src/cli.ts')
PROBE = str(Path(__file__).with_name('probe.ts').resolve())
# Pinned independently against the official release checksum assets:
# https://github.com/can1357/oh-my-pi/releases/download/v19.2.1/SHA256SUMS.txt
# https://github.com/can1357/oh-my-pi/releases/download/v19.3.0/SHA256SUMS.txt
SHA256 = {
    'e8b937f9bf023baa147bdd300ad5421af0a6ef8b1f350c47a9a93d5fca94feca': ('19.2.1', 'omp-linux-x64'),
    '43943119837612b2da72250ab7efe22ff8ca239eabebd4f702f34e3a144fdd3d': ('19.2.1', 'omp-darwin-arm64'),
    '426c08121237d300912ae86359bc3d5c56feb52e0b8b2159d7ec782468faed96': ('19.3.0', 'omp-linux-x64'),
    '4272ebfb50198999c5dce3789f431d680d7be53ca782abe3d08da8e186366d83': ('19.3.0', 'omp-darwin-arm64'),
}
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfuoAAAAASUVORK5CYII=')
BLOB = hashlib.sha256(PNG).hexdigest()
START, END = b'\x1b_tsp;', b'\x1b\\'


class NativePane:
    """Observe the live focused editor, its decorations, and the destination in host frames."""
    def __init__(self, fd, root):
        self.fd, self.root = fd, root
        self.buffer = self.tail = b''
        self.chunks, self.nodes, self.blobs = {}, {}, {}
        self.focus = None

    def send(self, verb, data):
        os.write(self.fd, START + verb + b';' + json.dumps(data, separators=(',', ':')).encode() + END)

    def add(self, sf, parent, node):
        key = (sf, node['id'])
        self.nodes[key] = (parent, node['k'], node.get('p', {}))
        for child in node.get('c', []):
            self.add(sf, key, child)

    def remove(self, key):
        self.nodes.pop(key, None)
        for child in [child for child, node in self.nodes.items() if node[0] == key]:
            self.remove(child)

    def frame(self, msg):
        sf = msg['sf']
        for op, *args in msg['ops']:
            key = (sf, args[0]) if args else None
            if op == 'add':
                self.add(sf, (sf, args[1]), args[3])
            elif op == 'del':
                self.remove(key)
            elif op == 'focus':
                self.focus = key
            elif key in self.nodes:
                parent, kind, props = self.nodes[key]
                if op == 'move':
                    self.nodes[key] = ((sf, args[1]), kind, props)
                if op == 'set':
                    props.update(args[1])
                elif op == 'text':
                    props['text'] = (props.get('text', '') if args[1] == 'append' else '') + args[2]
                elif op == 'splice':
                    _, at, count, text = args
                    old = props['text']
                    props['text'] = old[:at] + text + old[at + count:]
        self.send(b'e', {'ev': 'ack', 'sf': sf, 's': msg['s']})

    def message(self, message):
        verb, body = message.split(b';', 1)
        params = {}
        while match := re.match(rb'^(\w+)=([^;]*);', body):
            params[match[1]] = match[2]
            body = body[match.end():]
        if b'c' in params:
            head, parts = self.chunks.setdefault(params[b'c'], (params, []))
            parts.append(body)
            if params.get(b'm') == b'1':
                return
            del self.chunks[params[b'c']]
            params, body = head, b''.join(parts)
        if verb == b'q':
            query = json.loads(body)
            if query['q'] == 'hello':
                self.send(b'r', {'r': 'hello', 'v': 1, 'term': 'bridge-acceptance', 'cols': 120,
                                 'kinds': ['col', 'row', 'editor', 'text', 'image', 'card', 'rows'],
                                 'features': ['blobs'], 'credits': 4, 'apc': 1024 * 1024})
            elif query['q'] == 'blobs':
                self.send(b'r', {'r': 'blobs', 'have': []})
        elif verb == b'f':
            self.frame(json.loads(body))
        elif verb == b'b':
            self.blobs[params[b'id'].decode()] = base64.b64decode(body, validate=True)

    def wait(self, label, condition, timeout=40):
        end = time.monotonic() + timeout
        while True:
            if (self.root / 'unexpected-submit').exists():
                raise AssertionError('bridge submitted input without a user gesture')
            result = self.root / 'activation.json'
            if result.exists():
                report = json.loads(result.read_text())
                if 'error' in report:
                    raise AssertionError(report['error'])
            if condition():
                return
            if time.monotonic() >= end:
                raise TimeoutError(f'{label}: editor={self.editor!r}; terminal tail={self.tail[-1500:]!r}')
            if not select.select([self.fd], [], [], 0.15)[0]:
                continue
            try:
                data = os.read(self.fd, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b''
            if not data:
                raise RuntimeError(f'OMP exited waiting for {label}: {self.tail[-1500:]!r}')
            self.tail = (self.tail + data)[-4000:]
            self.buffer += data
            while True:
                start = self.buffer.find(START)
                if start < 0:
                    self.buffer = self.buffer[-len(START):]
                    break
                self.buffer = self.buffer[start:]
                stop = self.buffer.find(END, len(START))
                if stop < 0:
                    break
                self.message(self.buffer[len(START):stop])
                self.buffer = self.buffer[stop + len(END):]

    @property
    def editor(self):
        node = self.nodes.get(self.focus)
        return node[2] if node and node[1] == 'editor' else {}

    def locator(self):
        return next((p['href'] for _, _, p in self.nodes.values()
                     if p.get('role') == 'omp.client-bridge.destination' and p.get('hidden') is True
                     and re.fullmatch(r'omp-bridge-target://[\w-]+', p.get('href', ''))), None)

    def paste(self, text):
        os.write(self.fd, b'\x1b[200~' + text.encode() + b'\x1b[201~')

    def edit(self, start, stop, text):
        sf, field = self.focus
        self.send(b'e', {'ev': 'edit', 'sf': sf, 'id': field, 'from': start, 'to': stop,
                         'text': text, 'cursor': start + len(text), 'len': len(self.editor['text'])})


def exercise(root, env):
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 38, 120, 0, 0))

        def controlling_tty():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        args = ['omp', '--offline', '--model', 'openai/gpt-4o-mini', '--no-session', '--no-title',
                '--no-spotlight', '--no-prewalk', '--no-judge', '--no-lsp', '--no-skills', '--no-rules',
                '--no-context-files', '--no-extensions', '-e', PROBE]
        child = subprocess.Popen(args, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, preexec_fn=controlling_tty)
        try:
            os.close(slave)
            slave = -1
            pane = NativePane(master, root)
            pane.wait('real session activation and visible native draft locator',
                      lambda: (root / 'activation.json').exists() and pane.locator() and pane.editor)
            destination = pane.locator()
            report = json.loads((root / 'activation.json').read_text())
            admin_checked = sys.platform == 'linux' and 'BRIDGE_ACCEPTANCE_LOADER' not in env
            if admin_checked:
                # A real compiled host and an empty administrator HOME, without a
                # Tern viewer, paired client, or fabricated pane in this PTY.
                def admin(*args):
                    result = subprocess.run([env['BRIDGE_ACCEPTANCE_BUN'], CLI, 'binding', *args, '--json'],
                                            cwd=root, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                                            text=True, check=True, timeout=8)
                    return json.loads(result.stdout)
                session_id = report['sessionId']
                assert admin('sessions') == [{'sessionId': session_id, 'panes': []}]
                status = admin('status', '--session', session_id)
                assert status['source'] == 'server-admin' and status['binding']['sessionId'] == session_id
                assert status['binding']['clientIds'] == [] and status['binding']['revision'] == 0
                assert admin('list') == []
            image = root / 'attached.png'
            image.write_bytes(PNG)
            draft = 'before SELECT after'
            pane.paste(draft)
            pane.wait('ordinary paste', lambda: pane.editor.get('text') == draft)
            pane.edit(7, 13, str(image))
            # A TSP edit is an authoritative literal replacement, not a paste
            # event, in both hosts. Do not attach twice or eat the selection.
            literal = f'before {image} after'
            pane.wait('literal selected-text edit', lambda: pane.editor.get('text') == literal)
            if any(d.get('blob') for d in pane.editor.get('decor') or []):
                raise AssertionError('literal edit incorrectly attached an image')

            def attached(count):
                return (sum(d.get('blob') == BLOB for d in pane.editor.get('decor') or []) == count
                        and pane.blobs.get(BLOB) == PNG)

            pane.paste(str(image))
            pane.wait('native path paste with actual image bytes', lambda: attached(1))
            first = pane.editor['text']
            if not first.startswith(f'before {image}') or not first.endswith(' after'):
                raise AssertionError(f'image paste lost existing draft: {first!r}')
            ordinary = root / 'ordinary.txt'
            ordinary.write_bytes(b'Private synthetic transfer fixture.\n')
            sender = subprocess.Popen(['bun', str(Path(PROBE).with_name('transfer.ts')), destination.split('://', 1)[1]],
                                      cwd=root, env=env)
            try:
                def delivered():
                    if sender.poll() not in (None, 0):
                        raise AssertionError(f'fixture client exited {sender.returncode}')
                    return attached(2) and (root / 'transfer-finished').exists()
                pane.wait('directed image + ordinary file with receipt and both native image chips', delivered)
                sender.wait(timeout=8)
                if sender.returncode:
                    raise AssertionError(f'fixture client exited {sender.returncode}')
            finally:
                if sender.poll() is None:
                    sender.kill()
                    sender.wait()
            text = pane.editor['text']
            staged, = (root / 'bridge/imports').glob('*/*-ordinary.txt')
            if (staged.read_bytes() != ordinary.read_bytes() or str(staged) not in text
                    or 'Temporary receiving inbox' not in text or f'before {image}' not in text or ' after' not in text):
                raise AssertionError('ordinary file bytes/path/reminder or existing draft missing after mixed upload')
            if pane.locator() != destination:
                raise AssertionError('unsent draft destination unexpectedly rotated')
            mode = f"installed loader {env['BRIDGE_ACCEPTANCE_LOADER']}" if 'BRIDGE_ACCEPTANCE_LOADER' in env else 'fresh install'
            print(f"OMP {report['hostVersion']} ({mode}; {env['BRIDGE_ACCEPTANCE_ASSET']}; sha256 {env['BRIDGE_ACCEPTANCE_SHA256']}): {report}; "
                  'native locator, ordinary paste, literal selection edit, PNG path paste and directed mixed transfer; two unsent attachments'
                  + ('; bare server CLI discovered the actual OMP session and its unbound state' if admin_checked else ''))
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=6)
                except subprocess.TimeoutExpired:
                    child.kill()
            child.wait()
    finally:
        os.close(master)
        if slave >= 0:
            os.close(slave)


def validate_installed_loader(loader, state_dir):
    # Accept the installer's literal state-dir contract, never rewrite its source
    # or infer mounts from unrelated paths. Network isolation is required even
    # for an unpinned entry, whose default state uses our private environment.
    source = loader.read_text()
    if not source.startswith('// Installed by tern-omp-bridge install-omp; SPDX-License-Identifier: MPL-2.0\n'):
        raise ValueError('installed-loader mode requires the real install-omp generated entry')
    pins = re.findall(r'\bstateDir\s*:\s*("(?:[^"\\]|\\.)*")', source)
    if len(re.findall(r'\bstateDir\b', source)) != len(pins):
        raise ValueError('installed loader has a nonliteral stateDir; refusing to guess an endpoint mount')
    if pins:
        if state_dir is None or any(Path(json.loads(pin)).resolve() != state_dir for pin in pins):
            raise ValueError('installed loader pins a state directory; supply its exact --installed-state-dir')
        endpoint = state_dir / 'server.json'
        if endpoint.is_symlink() or not endpoint.is_file():
            raise ValueError('installed state must contain a regular, non-symlink server.json for the private mount')
    elif state_dir is not None:
        raise ValueError('--installed-state-dir does not match a literal stateDir in this installed loader')


def run_fixture(root, env, installed_state_dir=None):
    broker = subprocess.Popen([env['BRIDGE_ACCEPTANCE_BUN'], CLI, 'server', '--state-dir', str(root / 'bridge')],
                              cwd=root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        if not select.select([broker.stdout], [], [], 20)[0] or json.loads(broker.stdout.readline())['kind'] != 'broker-ready':
            raise RuntimeError('isolated broker did not become ready')
        if installed_state_dir is not None:
            # The broker publishes its endpoint by rename. Fill the already-mounted
            # fixture inode through its private path, never the deployment path.
            mask = root / 'pinned-server.json'
            if not mask.samefile(installed_state_dir / 'server.json'):
                raise RuntimeError('deployed endpoint is not masked; refusing to activate')
            mask.write_bytes((root / 'bridge/server.json').read_bytes())
        exercise(root, env)
    finally:
        broker.stdin.close()  # Native bridge service shutdown contract.
        try:
            broker.wait(timeout=8)
        except subprocess.TimeoutExpired:
            broker.kill()
            broker.wait()
        broker.stdout.close()


def main(binary, installed_loader, installed_state_dir):
    with binary.open('rb') as stream:
        sha = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            sha.update(chunk)
    digest = sha.hexdigest()
    release = SHA256.get(digest)
    if release is None:
        raise ValueError('expected a checksum-pinned official 19.2.1/19.3.0 omp-linux-x64 or omp-darwin-arm64; refusing to launch')
    version, asset = release
    if installed_loader is not None:
        validate_installed_loader(installed_loader, installed_state_dir)
    bun = shutil.which('bun')
    if not bun:
        raise ValueError('Bun 1.4.3 required on PATH')
    with tempfile.TemporaryDirectory(prefix='bridge-host19-') as temp:
        root = Path(temp).resolve()
        for subdir in ('bin', 'agent', 'tmp', 'home'):
            (root / subdir).mkdir(mode=0o700)
        (root / 'bin/omp').symlink_to(binary)
        (root / 'bin/bun').symlink_to(Path(bun).resolve())
        # Whitelist, don't inherit user credentials, plugin discovery, relay or signing configuration.
        env = {'HOME': str(root / 'home'), 'USERPROFILE': str(root / 'home'), 'PATH': f'{root}/bin:{os.defpath}',
               'TMPDIR': str(root / 'tmp'), 'PI_CODING_AGENT_DIR': str(root / 'agent'), 'TERM': 'xterm-256color',
               'TERM_PROGRAM': 'tern', 'LANG': 'en_US.UTF-8', 'OMP_SKIP_SETUP': '1', 'OTEL_SDK_DISABLED': 'true',
               'TERN_OMP_BRIDGE_HOME': str(root / 'bridge'), 'BRIDGE_ACCEPTANCE_ROOT': str(root),
               'BRIDGE_ACCEPTANCE_VERSION': version, 'BRIDGE_ACCEPTANCE_SHA256': digest,
               'BRIDGE_ACCEPTANCE_ASSET': asset, 'BRIDGE_ACCEPTANCE_BUN': str(root / 'bin/bun'),
               'OPENAI_API_KEY': 'synthetic-not-used', 'SSH_TTY': '/dev/fixture-no-local-clipboard',
               'HTTP_PROXY': 'http://127.0.0.1:1', 'HTTPS_PROXY': 'http://127.0.0.1:1', 'NO_PROXY': 'localhost,127.0.0.1'}
        (root / 'agent/config.yml').write_text('bash:\n  patterns:\n    - match: "bridge-policy-probe *"\n      approval: deny\n'
                                                'tools:\n  approvalMode: always-ask-cached\n'
                                                'composer:\n  predictions: false\nimages:\n  autoResize: false\n')
        (root / 'agent/models.yml').write_text('providers:\n  openai:\n    baseUrl: http://127.0.0.1:1/v1\n')
        if installed_loader is not None:
            bwrap = shutil.which('bwrap') if sys.platform == 'linux' else None
            if bwrap is None:
                raise ValueError('installed-loader mode requires Linux bubblewrap; refusing an unisolated launch')
            env['BRIDGE_ACCEPTANCE_LOADER'] = str(installed_loader)
            env['BRIDGE_ACCEPTANCE_PARENT_NETNS'] = os.readlink('/proc/self/ns/net')
            # One namespace for all three processes. Do not require a nested
            # mount namespace after bubblewrap has dropped its privileges.
            command = [bwrap, '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
                       '--ro-bind', '/', '/', '--bind', str(root), str(root), '--proc', '/proc', '--dev', '/dev']
            if installed_state_dir is not None:
                mask = root / 'pinned-server.json'
                mask.touch(mode=0o600, exist_ok=False)
                command += ['--ro-bind', str(mask), str(installed_state_dir / 'server.json')]
            command += ['--chdir', str(root), '--die-with-parent', '--', sys.executable, str(Path(__file__).resolve()),
                        str(binary), '--installed-loader', str(installed_loader), '--_isolated']
            if installed_state_dir is not None:
                command += ['--installed-state-dir', str(installed_state_dir)]
            subprocess.run(command, cwd=root, env=env, stdin=subprocess.DEVNULL, check=True, timeout=120)
            return
        subprocess.run([bun, CLI, 'install-omp', '--target', str(root / 'agent'), '--state-dir', str(root / 'bridge')],
                       env=env, cwd=root, stdin=subprocess.DEVNULL, check=True, timeout=60)
        run_fixture(root, env)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('--installed-loader', type=Path)
    parser.add_argument('--installed-state-dir', type=Path, help='exact literal stateDir pinned by the installed loader; only server.json is masked')
    parser.add_argument('--_isolated', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    loader = args.installed_loader.resolve(strict=True) if args.installed_loader else None
    state_dir = args.installed_state_dir.resolve(strict=True) if args.installed_state_dir else None
    if state_dir is not None and loader is None:
        parser.error('--installed-state-dir requires --installed-loader')
    if args._isolated:
        env = dict(os.environ)
        root = Path(env['BRIDGE_ACCEPTANCE_ROOT']).resolve(strict=True)
        parent_netns = env.get('BRIDGE_ACCEPTANCE_PARENT_NETNS')
        if (loader is None or root != Path.cwd() or not parent_netns
                or parent_netns == os.readlink('/proc/self/ns/net')
                or env.get('BRIDGE_ACCEPTANCE_LOADER') != str(loader)
                or env.get('BRIDGE_ACCEPTANCE_SHA256') not in SHA256):
            raise ValueError('installed acceptance is not in its private network namespace; refusing to activate')
        validate_installed_loader(loader, state_dir)
        run_fixture(root, env, state_dir)
    else:
        main(binary, loader, state_dir)
