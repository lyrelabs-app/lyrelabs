// tests/acceptance/local-video.acceptance.mjs
// Run after populating the viewer benchmark cache and building the browser app.
// Requires native FFmpeg and FFprobe. No uploads or fixture downloads.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { openBuilderDocument } from '../../app/src/recipes/packages/lyrelabs.environment-composition/psychopy-document.js';
import { readFiles, serveFiles } from '../../scripts/docs/benchmark-files.mjs';
import { loadSource } from '../../scripts/docs/compatibility/sources.mjs';
import media from '../../scripts/docs/viewers/audio-video.json' with { type: 'json' };
import { previewProtocol, replayProtocol } from '../../scripts/test/psychopy-replay.mjs';
import { runBrowserPage } from '../helpers/browser-page.mjs';

const cache =
    process.env.LYRELABS_COMPAT_CACHE ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'lyrelabs', 'compatibility');
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const ffprobe = process.env.FFPROBE || 'ffprobe';
const width = 32,
    height = 18;

function difference(a, b) {
    return a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
}

// Pick times inside each frame's actual presentation interval. Indexing by
// nominal frame rate shifts the expected image on variable-rate recordings.
function reference(path) {
    const { frames } = JSON.parse(
        execFileSync(
            ffprobe,
            [
                '-v',
                'error',
                '-show_entries',
                'frame=media_type,best_effort_timestamp_time',
                '-of',
                'json',
                path,
            ],
            { timeout: 15000 },
        ),
    );
    const times = frames
        .filter((f) => f.media_type === 'video')
        .map((f) => Number(f.best_effort_timestamp_time));
    if (times.length < 8 || times[0] !== 0) return;
    const audio = frames.some((f) => f.media_type === 'audio');
    const indices = [0.18, 0.79].map((f) => Math.floor(f * times.length));
    const select = indices.map((i) => `eq(n,${i})`).join('+');
    const filter = `select='${select}',scale=${width}:${height}:flags=area`;
    const decode = (...options) =>
        execFileSync(ffmpeg, ['-v', 'error', '-i', path, ...options, '-'], { timeout: 15000 });
    const raw = decode(
        '-vf',
        filter,
        '-fps_mode',
        'passthrough',
        '-frames:v',
        '2',
        '-threads',
        '1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
    );
    const size = width * height * 3;
    assert.equal(raw.length, size * 2, 'Missing reference frames');
    const samples = indices.map((i, n) => ({
        ms: (times[i] + times[i + 1]) * 500,
        rgb: [...raw.subarray(size * n, size * (n + 1))],
    }));
    // Static or nearly identical pictures cannot expose a stale frame.
    if (difference(samples[0].rgb, samples[1].rgb) < 5) return;
    let level;
    if (audio) {
        const pcm = decode('-map', '0:a:0', '-ar', '8000', '-f', 'f32le');
        const values = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
        level = Math.sqrt(values.reduce((sum, x) => sum + x * x, 0) / values.length);
    }
    return { audio, samples, level };
}

const modules = new Map();
const cases = [];
// Use the same public inputs as the viewer suite. Cover sound and video-only
// recordings for both fallback codecs, plus a browser-native WebM control.
const wanted = new Set(['hevc:true', 'hevc:false', 'theora:true', 'theora:false', 'vp9:false']);
for (const {
    files: [file],
    codec,
    format,
    expected,
} of media) {
    if (!wanted.has(`${codec}:true`) && !wanted.has(`${codec}:false`)) continue;
    const { width: w, height: h, durationMs } = expected;
    if (durationMs < 950 || durationMs > 6500 || w * h > 500000) continue;
    if (!existsSync(join(cache, file.sha256))) continue;
    const source = await loadSource(file, { cache, offline: true });
    const ref = reference(join(cache, file.sha256));
    if (!ref || !wanted.delete(`${codec}:${ref.audio}`)) continue;
    const mime = { OGV: 'video/ogg', MP4: 'video/mp4', WEBM: 'video/webm', MOV: 'video/quicktime' }[
        format
    ];
    assert.ok(mime);
    cases.push({ input: await serveFiles(modules, [source]), codec, mime, expected, ...ref });
}
assert.equal(wanted.size, 0, `Missing moving clips for ${[...wanted].join(', ')}`);

async function playback(cases, width, height, readFiles, difference) {
    const { decodeAudio } = await import('/src/media/transforms.js');
    const { waitForDecodedMedia } = await import('/src/media/decoded-media.js');
    const { VideoSource } = await import('/src/media/video-source.js');
    const { MediaDecoderPool } = await import('/src/viewers/media-decoders.js');
    function check(condition, message) {
        if (!condition) throw Error(message);
    }
    async function cancel(start) {
        const controller = new AbortController();
        const pending = start(controller.signal);
        controller.abort();
        try {
            await pending;
        } catch (error) {
            if (error.name === 'AbortError') return;
            throw error;
        }
        throw Error('Cancelled operation succeeded');
    }
    async function compare(source, sample, other, expected) {
        const canvas = await source.frame(sample.ms);
        check(
            canvas.width === expected.width && canvas.height === expected.height,
            'Wrong display size',
        );
        check(Math.abs(source.video.currentTime * 1000 - sample.ms) <= 1, 'Seek position differs');
        const ctx = new OffscreenCanvas(width, height).getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(canvas, 0, 0, width, height);
        const data = ctx.getImageData(0, 0, width, height).data;
        const rgb = data.filter((_, i) => i % 4 !== 3);
        const error = difference(rgb, sample.rgb);
        const stale = difference(rgb, other.rgb);
        // Allow chroma resampling and lossy encoding, but require each image
        // to be closer to its own reference than to the other seek position.
        check(
            error <= 12 && error < stale,
            `Frame at ${sample.ms} ms differs by ${error} (other frame ${stale})`,
        );
    }
    // A viewport relies on the pool's lazy metadata/error listeners. The
    // analysis path above forces preparation, so exercise both entry points.
    async function watchPreview(lease) {
        let timer;
        try {
            await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(Error('Preview did not recover')), 30000);
                lease.watchMedia(resolve, () => reject(Error('Failed to open local preview')));
                lease.media.preload = 'auto';
            });
        } finally {
            clearTimeout(timer);
        }
    }
    async function checkAudio(url, name, level) {
        const blob = await (await fetch(url)).blob();
        const buffer = await decodeAudio(
            { blob, name, mime: blob.type },
            8000,
            AbortSignal.timeout(10000),
        );
        let energy = 0;
        for (let i = 0; i < buffer.numberOfChannels; i++) {
            energy += buffer.getChannelData(i).reduce((sum, x) => sum + x * x, 0);
        }
        const rms = Math.sqrt(energy / (buffer.length * buffer.numberOfChannels));
        // Compare energy after resampling and lossy conversion, including near-silent tracks.
        check(
            Math.abs(rms - level) <= level * 0.25 + 1e-7,
            `Decoded audio RMS ${rms} differs from ${level}`,
        );
    }
    for (const { input, codec, mime, expected, audio, samples, level } of cases) {
        const [file] = await readFiles(input);
        const blob = file.slice(0, file.size, mime);
        const source = new VideoSource(blob);
        const original = source.url;
        const pool = new MediaDecoderPool(1);
        const asset = { blob, name: file.name, mime };
        try {
            await cancel((signal) => source.open(0, signal));
            const duration = await source.open(0);
            check(Math.abs(duration - expected.durationMs) <= 50, 'Unexpected duration');
            check(source.video.muted, 'Analysis video must open muted');
            if (codec === 'vp9') check(source.url === original, 'Native WebM was converted');
            if (codec === 'theora' && !source.video.canPlayType('video/ogg; codecs="theora"'))
                check(source.url !== original, 'Missing local fallback');
            await cancel((signal) => source.frame(duration / 2, signal));
            await compare(source, samples[1], samples[0], expected);
            await compare(source, samples[0], samples[1], expected);

            const lease = pool.acquire(asset);
            const video = lease.media;
            try {
                if (source.url !== original) await watchPreview(lease);
                else await lease.prepareMedia(AbortSignal.timeout(30000));
                if (audio) await checkAudio(lease.url, file.name, level);
                video.muted = false;
                await video.play();
                const stream = video.captureStream();
                try {
                    check(
                        stream.getAudioTracks().length === Number(audio),
                        'Unexpected audio tracks',
                    );
                    check(stream.getVideoTracks().length === 1, 'Missing video track');
                    const before = video.currentTime;
                    video.muted = true;
                    await waitForDecodedMedia(
                        video,
                        ['timeupdate'],
                        () => video.currentTime > before,
                        () => {},
                        { timeoutMs: 5000 },
                    );
                    check(
                        video.muted && video.currentTime > before && !video.paused,
                        'Muted playback stalled',
                    );
                } finally {
                    for (const track of stream.getTracks()) track.stop();
                }
            } finally {
                lease.release();
            }
            check(video.paused, 'Released player is still playing');
            const reused = pool.acquire(asset);
            try {
                check(reused.media === video, 'Idle decoder not reused');
                await reused.prepareMedia(AbortSignal.timeout(5000));
                check(video.videoWidth === expected.width, 'Lost preview after reacquisition');
            } finally {
                reused.release();
            }
        } catch (error) {
            throw Error(`${file.name} ${error.stack || error}`);
        } finally {
            source.dispose();
            pool.clear();
        }
        check(!source.video.hasAttribute('src'), 'Disposed decoder retained its URL');
    }
}

modules.set('/test-cases', JSON.stringify(cases));
await runBrowserPage(
    `<!doctype html><script type="module">
const send=body=>fetch('/result',{method:'POST',body});
try {
    await (${playback})(await (await fetch('/test-cases')).json(),${width},${height},${readFiles},${difference});
    await send('OK');
} catch(error){await send(error.stack || String(error));}
</script>`,
    {
        modules,
        autoplay: true,
        timeout: 120000,
        assets: ['/vendor/ffmpeg/ffmpeg-core.js', '/vendor/ffmpeg/ffmpeg-core.wasm'],
    },
);
console.log(`Local video playback verified for ${cases.length} public clips.`);

// Use the same input clips as the decoder checks. The one-routine test
// isolates the movie end event and stays outside the public Builder survey.
let protocols = 0;
for (const fixture of media.filter((x) => ['hevc', 'theora'].includes(x.codec))) {
    const input = await loadSource(fixture.files[0], { offline: true });
    const xml = `<PsychoPy2experiment>
<Settings><Param name="Units" val="height"/><Param name="color" val="cyan"/></Settings>
<Routines><Routine name="show"><MovieComponent name="clip">
<Param name="movie" val="${input.name.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')}"/>
<Param name="size" val="(0.7,0.5)"/>
<Param name="forceEndRoutine" val="True"/>
</MovieComponent></Routine></Routines>
<Flow><Routine name="show"/></Flow>
</PsychoPy2experiment>`;
    const doc = await openBuilderDocument([new File([xml], 'study.psyexp'), input], 'movie', 60);
    assert.equal(doc.kind, 'protocol', doc.reason);
    const p = await previewProtocol(doc.project);
    const result = await replayProtocol(p);
    const ms = result.elapsedMs;

    assert.ok(
        Math.abs(ms - fixture.expected.durationMs) <= 50,
        `${input.name}: Flow ended at ${ms} ms, expected ${fixture.expected.durationMs} ms`,
    );
    protocols++;
}
assert.ok(protocols);
console.log(`Builder playback timing verified for ${protocols} public clips.`);
