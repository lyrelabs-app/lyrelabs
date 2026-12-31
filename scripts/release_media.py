"""Publish and restore the generated inputs for versioned app and guide builds."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile
from collections import defaultdict

ROOT = Path(__file__).resolve().parents[2]
DOCS = 'lyrelabs.github.io'
REPOSITORY = 'lyrelabs-app/lyrelabs'
TAG = os.environ.get('LYRELABS_MEDIA_TAG') or 'v' + json.loads((ROOT / 'lyrelabs/package.json').read_text())['version']
# Keep uploads resumable on connections with a limited upstream rate.
PART_SIZE = 384 * 1024 ** 2
ASSET = re.compile(r'([a-z][\w-]*)-(guides|projects)-(patch-)?(\d{3})\.zip')


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 ** 2), b''):
            result.update(block)
    return 'sha256:' + result.hexdigest()


def folders(app, kind):
    if kind == 'projects':
        return [Path(app, '.lyrelabs/captures/projects')]
    prefix = Path() if app == 'lyrelabs' else Path('apps', app)
    return [Path(DOCS, base) / prefix / name
            for base, names in [('static/media', ['screenshots', 'walkthroughs']),
                                ('.capture-profiles', ['screenshots', 'variants'])]
            for name in names]


def allowed(path, app, kind):
    for folder in folders(app, kind):
        if folder not in path.parents:
            continue
        tail = path.relative_to(folder).as_posix()
        if kind == 'projects':
            return re.fullmatch(r'([\w-]+)/\1\.zip(?:\.publication\.json)?', tail)
        suffix = r'\.(?:webm|png)\.capture\.json' if '.capture-profiles' in folder.parts else r'\.(?:png|webm)'
        return re.fullmatch(r'(?:[\w.-]+/)*[\w.-]+' + suffix, tail)
    return False


def parts(root, app, kind, limit=PART_SIZE):
    batch, size = [], 0
    for folder in folders(app, kind):
        for source in sorted((root / folder).rglob('*')):
            path = source.relative_to(root)
            if source.is_symlink() or source.resolve() != source:
                raise ValueError(f'Unexpected link {source}')
            if source.is_dir():
                continue
            if not allowed(path, app, kind) or not source.is_file():
                raise ValueError(f'Unexpected file {source}')
            length = source.stat().st_size
            if batch and size + length > limit:
                yield batch
                batch, size = [], 0
            batch.append(path)
            size += length
    if batch:
        yield batch


def pack(root, archive, paths):
    with zipfile.ZipFile(archive, 'w') as output:
        for path in paths:
            # Stable timestamps allow an interrupted draft upload to resume.
            entry = zipfile.ZipInfo(path.as_posix())
            entry.external_attr = 0o100644 << 16
            with (root / path).open('rb') as source, output.open(entry, 'w') as dest:
                shutil.copyfileobj(source, dest, 1024 ** 2)
    if archive.stat().st_size >= 2 * 1024 ** 3:
        raise ValueError(f'{archive.name} exceeds the GitHub release asset limit')


def restore(root, archive, app, kind, newer=()):
    members = set()
    with zipfile.ZipFile(archive) as bundle:
        for item in bundle.infolist():
            path = Path(item.filename)
            target = root / path
            if (path.is_absolute() or '..' in path.parts or target.resolve() != target
                    or item.compress_type != zipfile.ZIP_STORED or not allowed(path, app, kind)):
                raise ValueError(f'Unexpected release member {path}')
            if path in members:
                raise ValueError(f'Duplicate release member {path}')
            members.add(path)
            if path in newer:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=target.parent) as temp:
                staged = Path(temp) / 'file'
                with bundle.open(item) as source, staged.open('wb') as dest:
                    shutil.copyfileobj(source, dest, 1024 ** 2)
                if target.exists():
                    if digest(target) != digest(staged):
                        raise ValueError(f'Local capture differs from release: {target}')
                else:
                    os.replace(staged, target)
    return members


def gh(*args):
    return subprocess.check_output(['gh', *args], cwd=ROOT / 'lyrelabs', text=True)


def release_assets(api):
    rows = gh('api', api + '/assets?per_page=100', '--paginate', '--jq',
              '.[] | [.name, .digest] | @tsv')
    return dict(line.split('\t', 1) for line in rows.splitlines())


def publish(apps, temp, api):
    existing = release_assets(api) if api else {}
    expected = {}
    for app in apps:
        for kind in ('guides', 'projects'):
            for number, batch in enumerate(parts(ROOT, app, kind), 1):
                name = f'{app}-{kind}-{number:03}.zip'
                archive = temp / name
                pack(ROOT, archive, batch)
                expected[name] = digest(archive)
                print(name, len(batch), 'files', archive.stat().st_size, 'bytes', flush=True)
                if name in existing:
                    if existing[name] != expected[name]:
                        raise ValueError(f'Draft already contains a different {name}')
                elif api:
                    gh('release', 'upload', TAG, str(archive), '--repo', REPOSITORY)
                archive.unlink()
    if not expected:
        raise ValueError('No generated media found')
    if api:
        actual = release_assets(api)
        base = {name: checksum for name, checksum in actual.items()
                if ASSET.fullmatch(name) and '-patch-' not in name}
        if base != expected:
            raise ValueError('Release assets differ from the local capture set')


def publish_changes(apps, temp, api, files):
    """Append selected files without replacing any existing release asset."""
    groups = defaultdict(set)
    for filename in files:
        source = Path(os.path.abspath(filename))
        path = source.relative_to(ROOT)
        if not source.is_file() or source.resolve() != source:
            raise ValueError(f'Expected a captured file: {source}')
        matches = [(app, kind) for app in apps for kind in ('guides', 'projects')
                   if allowed(path, app, kind)]
        if len(matches) != 1:
            raise ValueError(f'Unexpected capture path {path}')
        app, kind = matches[0]
        batch = groups[app, kind]
        batch.add(path)
        if kind == 'projects':
            archive = path.with_suffix('').with_suffix('') if path.suffix == '.json' else path
            batch.update((archive, archive.with_suffix('.zip.publication.json')))
    existing = release_assets(api) if api else {}
    for (app, kind), paths in sorted(groups.items()):
        prefix = f'{app}-{kind}-'
        if api and prefix + '001.zip' not in existing:
            raise ValueError(f'Missing base release for {app} {kind}')
        previous = max((name for name in existing
                        if name.startswith(prefix + 'patch-') and ASSET.fullmatch(name)), default='')
        number = int(ASSET.fullmatch(previous)[4]) + 1 if previous else 1
        if number > 999:
            raise ValueError('Start a new base release before adding more patches')
        name = f'{prefix}patch-{number:03}.zip'
        archive = temp / name
        for path in paths:
            if (ROOT / path).resolve() != ROOT / path:
                raise ValueError(f'Unexpected link {path}')
        pack(ROOT, archive, sorted(paths))
        checksum = digest(archive)
        if previous and existing[previous] == checksum:
            print(previous, 'unchanged')
            continue
        print(name, len(paths), 'files', archive.stat().st_size, 'bytes', flush=True)
        if api:
            gh('release', 'upload', TAG, str(archive), '--repo', REPOSITORY)
            if release_assets(api).get(name) != checksum:
                raise ValueError(f'Checksum mismatch for {name}')
        archive.unlink()


def download(apps, temp, api):
    assets = release_assets(api)
    found = set()
    # Load newer captures first. Skip only superseded archive members, never
    # overwrite a file that differs from the user's local capture.
    newer = defaultdict(set)
    for name, checksum in sorted(assets.items(), reverse=True):
        match = ASSET.fullmatch(name)
        if not match or match[1] not in apps:
            continue
        app, kind, patch, _ = match.groups()
        print('Restoring', name, flush=True)
        gh('release', 'download', TAG, '--repo', REPOSITORY, '--pattern', name, '--dir', str(temp))
        archive = temp / name
        if digest(archive) != checksum:
            raise ValueError(f'Checksum mismatch for {name}')
        members = restore(ROOT, archive, app, kind, newer[app, kind])
        if patch:
            newer[app, kind].update(members)
        else:
            found.add(app)
        archive.unlink()
    if apps - found:
        raise ValueError('Missing release media for ' + ', '.join(sorted(apps - found)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('publish', 'restore'))
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--app', action='append')
    parser.add_argument('--patch', nargs='+', metavar='FILE',
                        help='Upload only the listed captures to an existing media release')
    args = parser.parse_args()
    if args.patch and args.command != 'publish':
        parser.error('Use --patch with publish')
    apps = set(subprocess.check_output(['node', 'scripts/apps.mjs', 'capture:all', '--list-apps'],
                                       cwd=ROOT / 'lyrelabs', text=True).splitlines())
    if args.app and (args.command != 'restore' or set(args.app) - apps):
        parser.error('Use --app with a known application when restoring media')
    with tempfile.TemporaryDirectory(prefix='lyrelabs-release-') as directory:
        temp = Path(directory)
        if args.dry_run:
            if args.command != 'publish':
                parser.error('Use --dry-run with publish')
            if args.patch:
                return publish_changes(apps, temp, None, args.patch)
            return publish(sorted(apps), temp, None)
        info = json.loads(gh('release', 'view', TAG, '--repo', REPOSITORY,
                             '--json', 'apiUrl,isDraft'))
        if args.command == 'restore':
            return download(set(args.app or apps), temp, info['apiUrl'])
        if args.patch:
            return publish_changes(apps, temp, info['apiUrl'], args.patch)
        if not info['isDraft']:
            raise ValueError('Upload media to a draft release before publishing it')
        publish(sorted(apps), temp, info['apiUrl'])


if __name__ == '__main__':
    main()
