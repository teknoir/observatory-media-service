'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');

// Stub @google-cloud/storage and child_process BEFORE requiring app/routes.
const storageState = {
    contentType: 'video/mp4',
    size: 1024,
    throwMetadataError: null,
    files: [],
    throwFilesError: null,
    lastPrefix: null,
};

const spawnState = {
    calls: [],
    holdOpen: false,
    pendingProcs: [],
};

const gcsPath = require.resolve('@google-cloud/storage');
require.cache[gcsPath] = {
    id: gcsPath,
    filename: gcsPath,
    loaded: true,
    exports: {
        Storage: class FakeStorage {
            bucket() {
                return {
                    file: () => ({
                        getMetadata: async () => {
                            if (storageState.throwMetadataError) {
                                throw storageState.throwMetadataError;
                            }
                            return [{
                                contentType: storageState.contentType,
                                size: String(storageState.size),
                            }];
                        },
                        createReadStream: () => {
                            const s = new PassThrough();
                            setImmediate(() => {
                                s.end(Buffer.from('fake-media-bytes'));
                            });
                            return s;
                        },
                    }),
                    getFiles: async (opts) => {
                        storageState.lastPrefix = opts.prefix;
                        if (storageState.throwFilesError) {
                            throw storageState.throwFilesError;
                        }
                        return [storageState.files.map((name) => ({ name })), {}];
                    },
                };
            }
        },
    },
};

const cpPath = require.resolve('child_process');
const realCp = require('child_process');
require.cache[cpPath] = {
    id: cpPath,
    filename: cpPath,
    loaded: true,
    exports: {
        ...realCp,
        spawn: (cmd, args) => {
            spawnState.calls.push({ cmd, args });
            const proc = new EventEmitter();
            proc.stdin = new PassThrough();
            proc.stdout = new PassThrough();
            proc.killed = false;
            proc.kill = () => {
                proc.killed = true;
                proc.stdout.end();
                proc.emit('close', 0);
            };
            if (spawnState.holdOpen) {
                spawnState.pendingProcs.push(proc);
            } else {
                setImmediate(() => {
                    proc.stdout.end(Buffer.from('annotated-mp4'));
                    proc.emit('close', 0);
                });
            }
            return proc;
        },
    },
};

const { createApp } = require('../index');
const mp4Router = require('../api/routes/mp4.routes');

async function request(server, { method = 'GET', path, headers = {}, body = null }) {
    const addr = server.address();
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: addr.port,
                path,
                method,
                headers,
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                    });
                });
            },
        );
        req.on('error', reject);
        if (body !== null) {
            req.write(typeof body === 'string' ? body : JSON.stringify(body));
        }
        req.end();
    });
}

let server;

test.before(async () => {
    delete process.env.CORS_ALLOWED_ORIGINS;
    process.env.MAX_CONCURRENT_FFMPEG = '2';
    const app = createApp();
    server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
});

test.after(async () => {
    for (const p of spawnState.pendingProcs) {
        p.kill();
    }
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
});

test.beforeEach(() => {
    storageState.contentType = 'video/mp4';
    storageState.size = 1024;
    storageState.throwMetadataError = null;
    storageState.files = [];
    storageState.throwFilesError = null;
    storageState.lastPrefix = null;
    spawnState.calls = [];
    spawnState.holdOpen = false;
    spawnState.pendingProcs = [];
});

test('does not emit wildcard CORS headers and sets X-Content-Type-Options: nosniff', async () => {
    storageState.contentType = 'image/jpeg';
    const res = await request(server, {
        path: '/api/jpeg/media/snapshots/cam1.jpeg',
        headers: { Origin: 'https://evil.example' },
    });
    assert.equal(res.status, 206);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-powered-by'], undefined);
});

test('returns 400 cleanly without double-send crash on content-type mismatch in mp4, jpeg, and json routes', async () => {
    storageState.contentType = 'text/html';

    const mp4 = await request(server, {
        path: '/api/mp4/media/videos/clip.mp4',
        headers: { Range: 'bytes=0-' },
    });
    assert.equal(mp4.status, 400);

    const jpeg = await request(server, {
        path: '/api/jpeg/media/snapshots/shot.jpeg',
    });
    assert.equal(jpeg.status, 400);

    const json = await request(server, {
        path: '/api/json/media/annotations/a.json',
    });
    assert.equal(json.status, 400);
});

test('sanitizes GCS errors instead of leaking internal error details', async () => {
    storageState.throwMetadataError = new Error('gs://secret-bucket/internal-token failed');

    const mp4 = await request(server, {
        path: '/api/mp4/media/videos/missing.mp4',
        headers: { Range: 'bytes=0-' },
    });
    assert.equal(mp4.status, 404);
    assert.equal(mp4.body, 'File not found');
    assert.ok(!mp4.body.includes('secret-bucket'));

    const jpeg = await request(server, {
        path: '/api/jpeg/media/snapshots/missing.jpeg',
    });
    assert.equal(jpeg.status, 404);
    assert.equal(jpeg.body, 'File not found');

    const json = await request(server, {
        path: '/api/json/media/annotations/missing.json',
    });
    assert.equal(json.status, 404);
    assert.equal(json.body, 'File not found');

    storageState.throwFilesError = new Error('secret bucket stack');
    const files = await request(server, {
        method: 'POST',
        path: '/api/files/media/videos',
        headers: { 'Content-Type': 'application/json' },
        body: { start: '2026', end: '2027', limit: 10 },
    });
    assert.equal(files.status, 500);
    assert.equal(files.body, 'Error retrieving files');
    assert.ok(!files.body.includes('secret bucket'));
});

test('restricts POST /api/files/* to the allowed Observatory media prefix and rejects traversal/empty prefix', async () => {
    for (const badPath of [
        '/api/files/',
        '/api/files/cloudstorage',
        '/api/files/media/../secrets',
        '/api/files/media-evil/foo',
    ]) {
        const res = await request(server, {
            method: 'POST',
            path: badPath,
            headers: { 'Content-Type': 'application/json' },
            body: { start: '', end: '~', limit: 10 },
        });
        assert.equal(res.status, 400, `expected 400 for ${badPath}, got ${res.status}`);
    }

    storageState.files = ['media/videos/2026-01.mp4'];
    const ok = await request(server, {
        method: 'POST',
        path: '/api/files/media/videos',
        headers: { 'Content-Type': 'application/json' },
        body: { start: '2026', end: '2027', limit: 10 },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body).files, ['media/videos/2026-01.mp4']);
    assert.equal(storageState.lastPrefix, 'media/videos/202');
});

test('annotated mp4 rejects FFmpeg injection in location/camera and sets expansion=none', async () => {
    const ts = encodeURIComponent('2026-12-23T12:00:00.000Z');
    for (const payload of [
        "%{eif\\:1+1}",
        "cam':fontcolor=red:x=0",
        "cam;rm -rf /",
        "<b>html</b>",
    ]) {
        const res = await request(server, {
            path: `/api/annotated/mp4/media/videos/clip.mp4?timestamp=${ts}&location=${encodeURIComponent(payload)}`,
        });
        assert.equal(res.status, 400, `expected 400 for payload ${payload}, got ${res.status}`);
        assert.equal(spawnState.calls.length, 0);
    }

    const ok = await request(server, {
        path: `/api/annotated/mp4/media/videos/clip.mp4?timestamp=${ts}&location=${encodeURIComponent('Lab A - 1.2')}&camera=${encodeURIComponent('kitti_stereo-01')}`,
    });
    assert.equal(ok.status, 200);
    assert.equal(spawnState.calls.length, 1);
    const vfIdx = spawnState.calls[0].args.indexOf('-vf');
    const vf = spawnState.calls[0].args[vfIdx + 1];
    assert.ok(vf.includes("drawtext=expansion=none:text='Lab A - 1.2'"), vf);
    assert.ok(vf.includes("drawtext=expansion=none:text='kitti_stereo-01'"), vf);
    assert.equal(mp4Router.getActiveFfmpegJobs(), 0);
});

test('annotated mp4 enforces MAX_CONCURRENT_FFMPEG and returns 503 when busy', async () => {
    spawnState.holdOpen = true;
    const ts = encodeURIComponent('2026-12-23T12:00:00.000Z');
    const path = `/api/annotated/mp4/media/videos/clip.mp4?timestamp=${ts}&camera=cam1`;

    // Start 2 in-flight ffmpeg jobs (MAX_CONCURRENT_FFMPEG=2)
    const p1 = request(server, { path });
    const p2 = request(server, { path });

    // Wait until both ffmpeg processes are spawned
    for (let i = 0; i < 50 && spawnState.pendingProcs.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(spawnState.pendingProcs.length, 2);

    // 3rd concurrent request must be rejected with 503 without spawning ffmpeg
    const p3 = await request(server, { path });
    assert.equal(p3.status, 503);
    assert.equal(spawnState.calls.length, 2);

    // Finish the 2 in-flight jobs and verify slots are released back to 0
    for (const proc of spawnState.pendingProcs) {
        proc.stdout.end(Buffer.from('done'));
        proc.emit('close', 0);
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    for (let i = 0; i < 20 && mp4Router.getActiveFfmpegJobs() > 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(mp4Router.getActiveFfmpegJobs(), 0);
});
