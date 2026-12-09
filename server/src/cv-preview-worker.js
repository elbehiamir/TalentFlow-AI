import { parentPort, workerData } from 'node:worker_threads';
import { PDFParse } from 'pdf-parse';
import { extractCvSkills } from './cv-skills.js';

const MAX_CV_PAGES = 5;
const MAX_CV_TEXT_CHARS = 60000;

function normalizeExtractedText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, ' ')
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .normalize('NFKC')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

let parser;
let response;
try {
  if (!(workerData.buffer instanceof ArrayBuffer)) {
    throw Object.assign(new Error('Invalid PDF worker payload.'), { status: 422 });
  }
  parser = new PDFParse({ data: new Uint8Array(workerData.buffer) });
  const info = await parser.getInfo();
  const pageCount = Number(info?.total);
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw Object.assign(new Error('The PDF page count could not be determined.'), { status: 422 });
  }
  if (pageCount > MAX_CV_PAGES) {
    throw Object.assign(new Error('CV previews are limited to 5 pages.'), { status: 413 });
  }
  const extracted = await parser.getText({ first: MAX_CV_PAGES });
  const text = normalizeExtractedText(extracted?.text);
  if (text.length > MAX_CV_TEXT_CHARS) {
    throw Object.assign(new Error('The extracted text is too large to preview.'), { status: 413 });
  }
  response = {
    ok: true,
    result: {
      pageCount,
      characterCount: text.length,
      text,
      requiresOcr: text.length === 0,
      skillSuggestions: extractCvSkills(text),
      reviewRequired: true,
      persisted: false
    }
  };
} catch (error) {
  response = {
    ok: false,
    error: {
      message: error?.status ? error.message : 'The PDF could not be read. Use an unencrypted, text-based PDF.',
      status: Number.isInteger(error?.status) ? error.status : 422
    }
  };
} finally {
  try { await parser?.destroy?.(); } catch { /* Worker teardown is the final isolation boundary. */ }
}
parentPort.postMessage(response);
