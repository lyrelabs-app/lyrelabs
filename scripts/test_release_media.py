import hashlib
import tempfile
import unittest
import zipfile
from pathlib import Path

from unittest.mock import patch

import release_media as media
from release_media import digest, pack, parts, restore


class ReleaseMediaTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.archive = self.root / 'part.zip'
        self.output = self.root / 'checkout'
        self.path = Path('lyrelabs.github.io/static/media/apps/texlyre/screenshots/variants/dark/en/paper.png')
        source = self.root / self.path
        source.parent.mkdir(parents=True)
        source.write_bytes(b'paper')
        source.with_name('preview.png').write_bytes(b'preview')

    def test_roundtrip(self):
        batches = list(parts(self.root, 'texlyre', 'guides', limit=8))
        self.assertEqual(len(batches), 2)
        self.assertFalse(list(parts(self.root, 'lyrelabs', 'guides')))
        pack(self.root, self.archive, batches[0])
        original = digest(self.archive)
        pack(self.root, self.archive, batches[0])
        self.assertEqual(digest(self.archive), original)
        restore(self.output, self.archive, 'texlyre', 'guides')
        target = self.output / self.path
        self.assertEqual(target.read_bytes(), b'paper')
        target.write_bytes(b'edited')
        with self.assertRaises(ValueError):
            restore(self.output, self.archive, 'texlyre', 'guides')
        self.assertEqual(target.read_bytes(), b'edited')

    def test_scope(self):
        for path in ['../README.md', self.path.as_posix(), '/tmp/anything', 'lyrelabs/package.json']:
            with zipfile.ZipFile(self.archive, 'w') as bundle:
                bundle.writestr(path, b'x')
            with self.assertRaises(ValueError):
                restore(self.output, self.archive, 'lyrelabs', 'guides')

    def test_project(self):
        project = Path('texlyre/.lyrelabs/captures/projects/article/article.zip')
        target = self.root / project
        target.parent.mkdir(parents=True)
        target.write_bytes(b'example')
        target.with_suffix('.zip.publication.json').write_bytes(b'{}')
        batch, = parts(self.root, 'texlyre', 'projects')
        self.assertEqual(len(batch), 2)
        pack(self.root, self.archive, batch)
        restore(self.output, self.archive, 'texlyre', 'projects')
        self.assertEqual((self.output / project).read_bytes(), b'example')


class MediaPatchTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.target = self.root / 'restore'
        self.assets = {}
        self.temp = self.root / 'archives'
        self.temp.mkdir()
        self.screenshot = media.folders('simlyre', 'guides')[0] / 'example.png'
        self.other = self.screenshot.with_name('unchanged.png')
        for path in (self.screenshot, self.other):
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_bytes(b'original')
        self.base = self.root / 'simlyre-guides-001.zip'
        media.pack(self.root, self.base, [self.screenshot, self.other])
        self.assets[self.base.name] = self.base.read_bytes()

        def github(*args):
            if args[1] == 'upload':
                path = Path(args[3])
                self.assertNotIn(path.name, self.assets)
                self.assets[path.name] = path.read_bytes()
            else:
                self.assertEqual(args[1], 'download')
                name = args[args.index('--pattern') + 1]
                (self.temp / name).write_bytes(self.assets[name])

        def assets(api):
            return {key: 'sha256:' + hashlib.sha256(data).hexdigest()
                    for key, data in self.assets.items()}

        for mock in [patch.object(media, 'ROOT', self.root), patch.object(media, 'gh', github),
                     patch.object(media, 'release_assets', assets)]:
            mock.start()
            self.addCleanup(mock.stop)

    def test_latest_capture_wins_and_retry_is_idempotent(self):
        path = self.root / self.screenshot
        for content in [b'update', b'update', b'final']:
            path.write_bytes(content)
            media.publish_changes({'simlyre'}, self.temp, 'release', [path])
        self.assertEqual(len(self.assets), 3)
        with patch.object(media, 'ROOT', self.target):
            media.download({'simlyre'}, self.temp, 'release')
            self.assertEqual((self.target / self.screenshot).read_bytes(), b'final')
            self.assertEqual((self.target / self.other).read_bytes(), b'original')
            (self.target / self.screenshot).write_bytes(b'local')
            with self.assertRaisesRegex(ValueError, 'Local capture differs'):
                media.download({'simlyre'}, self.temp, 'release')
            self.assertEqual((self.target / self.screenshot).read_bytes(), b'local')

    def test_project_and_publication_stay_together(self):
        project = media.folders('simlyre', 'projects')[0] / 'example/example.zip'
        publication = project.with_suffix('.zip.publication.json')
        self.assets['simlyre-projects-001.zip'] = b'base'
        for path in [project, publication]:
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_bytes(b'capture')
        for path in [project, publication]:
            media.publish_changes({'simlyre'}, self.temp, 'release', [self.root / path])
        archive = self.root / 'simlyre-projects-patch-001.zip'
        archive.write_bytes(self.assets[archive.name])
        with zipfile.ZipFile(archive) as bundle:
            self.assertEqual(bundle.namelist(), [str(project), str(publication)])

    def test_reject_unrelated_files_and_missing_base(self):
        for path in (self.base, self.root / self.screenshot):
            self.assets.clear()
            with self.assertRaises(ValueError):
                media.publish_changes({'simlyre'}, self.temp, 'release', [path])


if __name__ == '__main__':
    unittest.main()
