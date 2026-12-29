import tempfile
import unittest
import zipfile
from pathlib import Path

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


if __name__ == '__main__':
    unittest.main()
