import { PDFParse } from 'pdf-parse';
import { extractCvSkills } from './cv-skills.js';

export const MAX_CV_BYTES = 5 * 1024 * 1024;
export const MAX_CV_PAGES = 5;
export const MAX_CV_TEXT_CHARS = 60000;
export const CV_PARSE_TIMEOUT_MS = 12000;

const EOF_MARKER = Buffer.from('%%EOF', 'ascii');
const ACTIVE_PDF_FEATURES = /\/(?:JavaScript|JS|Launch|EmbeddedFiles?|RichMedia|OpenAction|AA|XFA)\b/i;

export class CvPreviewError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = 'CvPreviewError';
    this.status = status;
  }
}

export function validatePdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new CvPreviewError('The uploaded file is not a valid PDF.', 415);
  }
  if (buffer.length > MAX_CV_BYTES) {
    throw new CvPreviewError('PDF files must be 5 MB or smaller.', 413);
  }
  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new CvPreviewError('The file content does not have a PDF signature.', 415);
  }

  const eofIndex = buffer.lastIndexOf(EOF_MARKER);
  if (eofIndex < 0 || buffer.length - eofIndex > 2048) {
    throw new CvPreviewError('The PDF is incomplete or has an invalid ending.', 422);
  }

  const source = buffer.toString('latin1');
  if (/\/Encrypt\b/i.test(source)) {
    throw new CvPreviewError('Password-protected PDFs are not supported.', 422);
  }
  if (ACTIVE_PDF_FEATURES.test(source)) {
    throw new CvPreviewError('This PDF contains unsupported active content or embedded files.', 422);
  }

  return true;
}

function normalizeExtractedText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, ' ')
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .normalize('NFKC')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function createCvPreview(buffer, {
  Parser = null,
  timeoutMs = CV_PARSE_TIMEOUT_MS
} = {}) {
  validatePdfBuffer(buffer);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('timeoutMs must be a positive integer.');
  }

  // Production parsing runs in a disposable worker. A timeout terminates the
  // worker itself, rather than merely racing a Promise while parsing continues.
  if (Parser === null) {
    const { Worker } = await import('node:worker_threads');
    // Transfer a bounded copy instead of base64-encoding the upload. This avoids
    // the extra ~33% payload expansion and structured-clone duplication.
    const transferableBuffer = Uint8Array.from(buffer);
    const worker = new Worker(new URL('./cv-preview-worker.js', import.meta.url), {
      workerData: { buffer: transferableBuffer.buffer },
      transferList: [transferableBuffer.buffer],
      // Bound each disposable parser's V8 heap independently. This is a
      // per-worker ceiling, not a substitute for container/process limits.
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4
      }
    });

    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = async (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try { await worker.terminate(); } catch { /* Worker may already have exited. */ }
        if (error) reject(error);
        else resolve(result);
      };
      const timeout = setTimeout(() => {
        const error = new CvPreviewError('PDF processing took too long. Try a simpler PDF.', 408);
        void finish(error);
      }, timeoutMs);

      worker.once('message', message => {
        if (message?.ok && message.result) {
          void finish(null, message.result);
        } else {
          const status = Number.isInteger(message?.error?.status) ? message.error.status : 422;
          void finish(new CvPreviewError(
            message?.error?.message || 'The PDF could not be read. Use an unencrypted, text-based PDF.',
            status
          ));
        }
      });
      worker.once('error', () => {
        void finish(new CvPreviewError('The PDF could not be read. Use an unencrypted, text-based PDF.', 422));
      });
      worker.once('exit', code => {
        if (!settled && code !== 0) {
          void finish(new CvPreviewError('The PDF processing worker stopped unexpectedly.', 422));
        } else if (!settled) {
          void finish(new CvPreviewError('The PDF processing worker returned no result.', 422));
        }
      });
    });
  }

  // Parser injection is retained for deterministic unit tests. This path is
  // not used for production uploads.
  let parser;
  let timeout;
  try {
    parser = new Parser({ data: new Uint8Array(buffer) });
    const parseTask = (async () => {
      const info = await parser.getInfo();
      const pageCount = Number(info?.total);
      if (!Number.isInteger(pageCount) || pageCount < 1) {
        throw new CvPreviewError('The PDF page count could not be determined.', 422);
      }
      if (pageCount > MAX_CV_PAGES) {
        throw new CvPreviewError('CV previews are limited to 5 pages.', 413);
      }
      const result = await parser.getText({ first: MAX_CV_PAGES });
      const text = normalizeExtractedText(result?.text);
      if (text.length > MAX_CV_TEXT_CHARS) {
        throw new CvPreviewError('The extracted text is too large to preview.', 413);
      }
      return {
        pageCount,
        characterCount: text.length,
        text,
        requiresOcr: text.length === 0,
        skillSuggestions: extractCvSkills(text),
        reviewRequired: true,
        persisted: false
      };
    })();
    const timeoutTask = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(
        new CvPreviewError('PDF processing took too long. Try a simpler PDF.', 408)
      ), timeoutMs);
    });
    return await Promise.race([parseTask, timeoutTask]);
  } catch (error) {
    if (error instanceof CvPreviewError) throw error;
    throw new CvPreviewError('The PDF could not be read. Use an unencrypted, text-based PDF.', 422);
  } finally {
    if (timeout) clearTimeout(timeout);
    try { await parser?.destroy?.(); } catch { /* Keep parser internals private. */ }
  }
}
