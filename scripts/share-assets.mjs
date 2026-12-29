// scripts/share-assets.mjs
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

async function digest(path, size) {
    const hash = createHash('sha256');
    if (size < 65536) hash.update(await readFile(path));
    else for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

// Only immutable release files can share an inode. Each publish replaces its directory.
export async function shareAssets(...roots) {
    const sizes = new Map();
    for (const root of roots)
        for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
            if (!entry.isFile()) continue;
            const path = join(entry.parentPath, entry.name);
            const { size, mode, dev, ino } = await stat(path);
            if (!size) continue;
            const key = [size, mode, dev].join('/');
            if (!sizes.has(key)) sizes.set(key, []);
            sizes.get(key).push({ path, size, ino });
        }
    let saved = 0;
    let linked = 0;
    for (const files of sizes.values()) {
        if (files.every(({ ino }) => ino === files[0].ino)) continue;
        const hashes = new Map();
        const originals = new Map();
        for (const { path, size, ino } of files) {
            if (!hashes.has(ino)) hashes.set(ino, await digest(path, size));
            const key = hashes.get(ino);
            const original = originals.get(key);
            if (!original) {
                originals.set(key, { path, ino });
                continue;
            }
            if (original.ino === ino) continue;
            const temp = join(dirname(path), randomUUID());
            try {
                await link(original.path, temp);
            } catch (error) {
                if (['ENOTSUP', 'EPERM', 'EXDEV', 'EMLINK', 'ENOSYS'].includes(error.code))
                    continue;
                throw error;
            }
            try {
                await rename(temp, path);
            } catch (error) {
                await unlink(temp);
                throw error;
            }
            linked++;
            saved += size;
        }
    }
    return { linked, saved };
}
