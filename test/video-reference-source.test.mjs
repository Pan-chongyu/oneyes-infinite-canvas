import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { readReferenceSource } from '../desktop/video-reference-source.cjs';
import { safeVideoDiagnostics, videoRequestDiagnostic } from '../desktop/video-diagnostics.mjs';

const publicMockAddress = { address: '8.8.8.8', family: 4 };
const request = (target, method = 'GET') => new Request('oneyes-canvas://app/video-reference-source?url=' + encodeURIComponent(target), {
    method, headers: { 'Cookie': 'fixture-session', Authorization: 'Bearer fixture-secret' },
});

test('only resolved public addresses are used and only anonymous media bytes are exposed', async () => {
    const target = 'https://fixture.invalid/scene.png?signature=fixture';
    let connected = false;
    const response = await readReferenceSource(request(target), async hostname => {
        assert.equal(hostname, 'fixture.invalid');
        return [publicMockAddress];
    }, (url, options, reply) => {
        connected = true;
        assert.equal(url.href, target);
        assert.equal(options.rejectUnauthorized, true);
        assert.deepEqual(Object.keys(options.headers), ['Accept', 'Accept-Encoding']);
        options.lookup('fixture.invalid', { all: true }, (error, addresses) => {
            assert.equal(error, null);
            assert.deepEqual(addresses, [publicMockAddress]);
        });
        const outgoing = new EventEmitter();
        outgoing.end = () => {
            const stream = Object.assign(Readable.from([Buffer.from('image')]), {
                statusCode: 200, headers: { 'content-type': 'image/png', 'content-length': '5', 'set-cookie': 'secret=fixture' },
            });
            reply(stream);
        };
        return outgoing;
    });
    assert.ok(connected);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('content-length'), '5');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(await response.text(), 'image');
    const unexpected = () => { assert.fail('a disallowed request must not dial'); };
    for (const target of ['file:///fixture.png', 'https://user:password@fixture.invalid/p.png', 'https://[::1]/p.png']) {
        assert.equal((await readReferenceSource(request(target), unexpected, unexpected)).status, 400);
    }
    assert.equal((await readReferenceSource(request('https://fixture.invalid/mixed'), async () => [
        publicMockAddress, { address: '192.168.1.20', family: 4 },
    ], unexpected)).status, 400);
    assert.equal((await readReferenceSource(request(target, 'POST'), unexpected, unexpected)).status, 405);
});

test('remote redirects and active documents are rejected, while missing and permission failures remain distinct', async () => {
    for (const [status, type, expected] of [[301, 'image/png', 412], [403, 'text/html', 403], [410, 'text/html', 410], [200, 'image/svg+xml', 415], [200, 'text/html', 415]]) {
        const response = await readReferenceSource(request('https://fixture.invalid/result'), async () => [publicMockAddress], (_url, _options, reply) => {
            const outgoing = new EventEmitter();
            outgoing.end = () => reply(Object.assign(Readable.from([]), { statusCode: status, headers: { 'content-type': type, location: 'https://elsewhere.invalid' } }));
            return outgoing;
        });
        assert.equal(response.status, expected);
    }
});

test('source-video metadata reads length with a pinned anonymous HEAD and no media body', async () => {
    const target = 'http://fixture.invalid/source.mov';
    const preflight = url => new Request('oneyes-canvas://app/video-reference-head?url=' + encodeURIComponent(url));
    let count = 0;
    const dial = (url, options, reply) => {
        ++count;
        assert.equal(url.href, target);
        assert.equal(options.method, 'HEAD');
        assert.deepEqual(Object.keys(options.headers), ['Accept', 'Accept-Encoding']);
        const request = new EventEmitter();
        request.end = () => reply(Object.assign(Readable.from([]), { statusCode: 200, headers: { 'content-type': 'video/quicktime', 'content-length': '5000000001' } }));
        return request;
    };
    const result = await readReferenceSource(preflight(target), async () => [publicMockAddress], dial);
    assert.equal(result.headers.get('content-length'), '5000000001');
    assert.equal(await result.text(), '');
    assert.equal((await readReferenceSource(preflight('https://[::1]/private.mov'), undefined, dial)).status, 400);
    assert.equal(count, 1);
});

test('reference rejection keeps only explicit trusted phase and validated indexes', () => {
    const requestId = '12345678-1234-1234-1234-123456789abc';
    const response = { error: { code: 'invalid_reference_format', stage: 'submit', upload_completed: true,
        message: 'private-provider https://private.invalid sk-private',
        reference_errors: [{ param: 'reference_images[1]' }, { kind: 'video', index: 2, code: 'media_too_large' },
            { param: 'reference_images[-1]' }, { kind: 'image', index: '1' }, { kind: 'URL', index: 0 }] } };
    const diag = videoRequestDiagnostic('https://oneyes.ai/v1/videos', response, { 'x-request-id': requestId }, 400);
    assert.deepEqual(diag.referenceIssues, [{ kind: 'image', index: 1, code: 'invalid_reference_format' }, { kind: 'video', index: 2, code: 'media_too_large' }]);
    assert.equal(diag.uploadCompleted, true);
    assert.equal(diag.gatewayRequestId, requestId);
    assert.doesNotMatch(JSON.stringify(safeVideoDiagnostics({ submit: diag })), /private-provider|private.invalid|sk-private/);
    const untrusted = videoRequestDiagnostic('https://fixture.invalid/v1/videos', response, { 'x-request-id': requestId }, 400);
    assert.equal(untrusted.referenceIssues, undefined);
    assert.equal(untrusted.uploadCompleted, undefined);
    const unknown = videoRequestDiagnostic('https://oneyes.ai/v1/videos', { error: { code: 'invalid_reference_format', param: 'reference_images' } }, {}, 400);
    assert.equal(unknown.referenceIssues, undefined);
    assert.equal(unknown.uploadCompleted, undefined);
});
