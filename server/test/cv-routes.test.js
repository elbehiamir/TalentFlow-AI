import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createCvRouter } from '../src/cv-routes.js';
import { CvPreviewError, MAX_CV_BYTES } from '../src/cv-preview.js';

const PDF_BYTES = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');

async function startTestServer(t, preview = async () => ({
  pageCount: 1,
  characterCount: 12,
  text: 'Synthetic CV',
  requiresOcr: false,
  reviewRequired: true,
  persisted: false
}), options = {}) {
  const app = express();
  app.use((req, _res, next) => {
    const role = req.get('x-test-role');
    if (role) req.user = { id: 1, role };
    next();
  });
  app.use('/api/cv', createCvRouter({ preview, ...options }));

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));

  return `http://127.0.0.1:${server.address().port}/api/cv/preview`;
}

function makeForm({
  field = 'file',
  filename = 'resume.pdf',
  contentType = 'application/pdf',
  bytes = PDF_BYTES
} = {}) {
  const form = new FormData();
  form.append(field, new Blob([bytes], { type: contentType }), filename);
  return form;
}

async function post(url, { role = 'recruiter', form = makeForm() } = {}) {
  const headers = role ? { 'x-test-role': role } : {};
  const response = await fetch(url, { method: 'POST', headers, body: form });
  return { response, payload: await response.json() };
}

test('admin and recruiter can submit one PDF to the preview service', async t => {
  const received = [];
  const url = await startTestServer(t, async buffer => {
    received.push(buffer);
    return { pageCount: 1, text: 'Synthetic CV', persisted: false };
  });

  for (const role of ['admin', 'recruiter']) {
    const { response, payload } = await post(url, { role });
    assert.equal(response.status, 200);
    assert.equal(payload.preview.persisted, false);
  }

  assert.equal(received.length, 2);
  assert.ok(received.every(buffer => Buffer.isBuffer(buffer) && buffer.equals(PDF_BYTES)));
});

test('unauthenticated users and hiring managers cannot upload CVs', async t => {
  let previewCalls = 0;
  const url = await startTestServer(t, async () => {
    previewCalls += 1;
    return { persisted: false };
  });

  const unauthenticated = await post(url, { role: null });
  assert.equal(unauthenticated.response.status, 401);

  const readOnly = await post(url, { role: 'hiring_manager' });
  assert.equal(readOnly.response.status, 403);
  assert.equal(previewCalls, 0);
});

test('rejects a non-PDF MIME type or filename before parsing', async t => {
  let previewCalls = 0;
  const url = await startTestServer(t, async () => {
    previewCalls += 1;
    return {};
  });

  const wrongMime = await post(url, {
    form: makeForm({ contentType: 'text/plain' })
  });
  assert.equal(wrongMime.response.status, 415);

  const wrongExtension = await post(url, {
    form: makeForm({ filename: 'resume.txt' })
  });
  assert.equal(wrongExtension.response.status, 415);
  assert.equal(previewCalls, 0);
});

test('requires exactly one file in the file field', async t => {
  const url = await startTestServer(t);

  const missing = await post(url, { form: new FormData() });
  assert.equal(missing.response.status, 400);

  const wrongField = await post(url, { form: makeForm({ field: 'resume' }) });
  assert.equal(wrongField.response.status, 400);

  const multiple = new FormData();
  multiple.append('file', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'one.pdf');
  multiple.append('file', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'two.pdf');
  const duplicate = await post(url, { form: multiple });
  assert.equal(duplicate.response.status, 400);
});

test('rejects uploads larger than the configured memory limit', async t => {
  const url = await startTestServer(t);
  const oversized = Buffer.alloc(MAX_CV_BYTES + 1, 0x61);
  oversized.write('%PDF-1.4', 0, 'ascii');
  const result = await post(url, { form: makeForm({ bytes: oversized }) });
  assert.equal(result.response.status, 413);
});

test('maps preview validation errors and releases capacity after a parser failure', async t => {
  let previewCalls = 0;
  const url = await startTestServer(t, async () => {
    previewCalls += 1;
    if (previewCalls === 1) {
      throw new CvPreviewError('The PDF is not supported.', 422);
    }
    return { persisted: false };
  }, { maxConcurrentPreviews: 1 });

  const result = await post(url);
  assert.equal(result.response.status, 422);
  assert.equal(result.payload.error, 'The PDF is not supported.');

  const afterFailure = await post(url);
  assert.equal(afterFailure.response.status, 200);
  assert.equal(previewCalls, 2);
});

test('bounds concurrent previews before buffering and releases capacity after parsing', async t => {
  let releaseFirstPreview;
  let markFirstStarted;
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const firstPreviewGate = new Promise(resolve => { releaseFirstPreview = resolve; });
  let previewCalls = 0;

  const url = await startTestServer(t, async () => {
    previewCalls += 1;
    if (previewCalls === 1) {
      markFirstStarted();
      await firstPreviewGate;
    }
    return { text: 'Synthetic CV', persisted: false };
  }, { maxConcurrentPreviews: 1 });

  const firstRequest = post(url);
  await firstStarted;

  const rejected = await post(url);
  assert.equal(rejected.response.status, 503);
  assert.equal(rejected.response.headers.get('retry-after'), '5');
  assert.match(rejected.payload.error, /capacity is temporarily full/i);
  assert.equal(previewCalls, 1, 'the rejected request must not reach the parser');

  releaseFirstPreview();
  const first = await firstRequest;
  assert.equal(first.response.status, 200);

  const afterRelease = await post(url);
  assert.equal(afterRelease.response.status, 200);
  assert.equal(previewCalls, 2, 'capacity should be available after parsing completes');
});

test('authorization failures do not consume preview capacity', async t => {
  const url = await startTestServer(t, async () => ({ persisted: false }), {
    maxConcurrentPreviews: 1
  });

  const unauthenticated = await post(url, { role: null });
  assert.equal(unauthenticated.response.status, 401);

  const authorized = await post(url);
  assert.equal(authorized.response.status, 200);
});

test('invalid multipart uploads release preview capacity', async t => {
  const url = await startTestServer(t, async () => ({ persisted: false }), {
    maxConcurrentPreviews: 1
  });

  const invalid = await post(url, {
    form: makeForm({ contentType: 'text/plain' })
  });
  assert.equal(invalid.response.status, 415);

  const valid = await post(url);
  assert.equal(valid.response.status, 200);
});


test('keeps preview capacity reserved when the client disconnects after upload', async t => {
  let releasePreview;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const gate = new Promise(resolve => { releasePreview = resolve; });
  const url = await startTestServer(t, async () => {
    markStarted();
    await gate;
    return { persisted: false };
  }, { maxConcurrentPreviews: 1 });

  const controller = new AbortController();
  const firstRequest = fetch(url, {
    method: 'POST',
    headers: { 'x-test-role': 'recruiter' },
    body: makeForm(),
    signal: controller.signal
  });
  await started;
  controller.abort();
  await assert.rejects(firstRequest, error => error.name === 'AbortError');

  const whileParsing = await post(url);
  assert.equal(whileParsing.response.status, 503,
    'a disconnected client must not release capacity while parsing is still running');

  releasePreview();
  const afterParsing = await post(url);
  assert.equal(afterParsing.response.status, 200);
});


test('runs malware scanning before PDF parsing', async t => {
  const calls = [];
  const url = await startTestServer(t, async () => {
    calls.push('parse');
    return { persisted: false };
  }, {
    scan: async buffer => {
      assert.ok(Buffer.isBuffer(buffer));
      calls.push('scan');
      return { clean: true };
    }
  });

  const result = await post(url);
  assert.equal(result.response.status, 200);
  assert.deepEqual(calls, ['scan', 'parse']);
});

test('fails closed when malware scanning is unavailable', async t => {
  let previewCalls = 0;
  const { CvMalwareScanError } = await import('../src/cv-malware-scanner.js');
  const url = await startTestServer(t, async () => {
    previewCalls += 1;
    return { persisted: false };
  }, {
    scan: async () => {
      throw new CvMalwareScanError('CV malware scanner is unavailable.', 503);
    }
  });

  const result = await post(url);
  assert.equal(result.response.status, 503);
  assert.match(result.payload.error, /scanner is unavailable/i);
  assert.equal(previewCalls, 0, 'unscanned PDFs must never reach the parser');
});

test('rejects malware-positive PDFs before parsing', async t => {
  let previewCalls = 0;
  const { CvMalwareScanError } = await import('../src/cv-malware-scanner.js');
  const url = await startTestServer(t, async () => {
    previewCalls += 1;
    return { persisted: false };
  }, {
    scan: async () => {
      throw new CvMalwareScanError('The uploaded PDF failed malware scanning.', 422);
    }
  });

  const result = await post(url);
  assert.equal(result.response.status, 422);
  assert.equal(previewCalls, 0);
});
