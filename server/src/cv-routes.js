import { Router } from 'express';
import multer from 'multer';
import { requireRoles } from './auth.js';
import { scanCvBuffer, CvMalwareScanError } from './cv-malware-scanner.js';
import {
  createCvPreview,
  CvPreviewError,
  MAX_CV_BYTES
} from './cv-preview.js';

export const MAX_CONCURRENT_CV_PREVIEWS = 2;
const CV_PREVIEW_RETRY_AFTER_SECONDS = 5;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_CV_BYTES,
    files: 1,
    fields: 0,
    parts: 1,
    headerPairs: 50
  },
  fileFilter(_req, file, callback) {
    const hasPdfName = typeof file.originalname === 'string' && /\.pdf$/i.test(file.originalname);
    if (file.mimetype !== 'application/pdf' || !hasPdfName) {
      callback(new CvPreviewError('Upload one PDF file with a .pdf extension.', 415));
      return;
    }
    callback(null, true);
  }
});

function createPreviewConcurrencyGuard(maxConcurrentPreviews) {
  if (!Number.isInteger(maxConcurrentPreviews) || maxConcurrentPreviews < 1) {
    throw new TypeError('maxConcurrentPreviews must be a positive integer.');
  }

  let activePreviews = 0;

  return function limitConcurrentPreviews(req, res, next) {
    if (activePreviews >= maxConcurrentPreviews) {
      res.set('Retry-After', String(CV_PREVIEW_RETRY_AFTER_SECONDS));
      return res.status(503).json({
        error: 'CV preview capacity is temporarily full. Try again shortly.'
      });
    }

    activePreviews += 1;
    let released = false;
    let onAborted;
    const release = () => {
      if (released) return;
      released = true;
      activePreviews -= 1;
      if (onAborted) req.off('aborted', onAborted);
    };

    // An aborted, incomplete request is still uploading and can release its slot.
    // Once the complete body has arrived, keep the slot until parsing settles:
    // disconnecting the client must not let background work bypass the cap.
    req.releaseCvPreviewSlot = release;
    onAborted = () => {
      if (!req.complete) release();
    };
    req.once('aborted', onAborted);
    next();
  };
}

function receiveSinglePdf(req, res, next) {
  upload.single('file')(req, res, error => {
    if (!error) return next();

    req.releaseCvPreviewSlot?.();

    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge
          ? 'PDF files must be 5 MB or smaller.'
          : 'Upload exactly one PDF file using the file field.'
      });
    }

    if (error instanceof CvPreviewError) {
      return res.status(error.status).json({ error: error.message });
    }

    next(error);
  });
}

export function createCvRouter({
  preview = createCvPreview,
  scan = scanCvBuffer,
  maxConcurrentPreviews = MAX_CONCURRENT_CV_PREVIEWS
} = {}) {
  const router = Router();
  const limitConcurrentPreviews = createPreviewConcurrencyGuard(maxConcurrentPreviews);

  router.post('/preview', requireRoles('admin', 'recruiter'), limitConcurrentPreviews, receiveSinglePdf, async (req, res, next) => {
    if (!req.file) {
      req.releaseCvPreviewSlot?.();
      return res.status(400).json({ error: 'Choose a PDF file to preview.' });
    }

    try {
      await scan(req.file.buffer);
      const result = await preview(req.file.buffer);
      if (!res.destroyed && !res.headersSent) {
        return res.json({ preview: result });
      }
    } catch (error) {
      if (error instanceof CvMalwareScanError) {
        return res.status(error.status).json({ error: error.message });
      }
      if (error instanceof CvPreviewError) {
        return res.status(error.status).json({ error: error.message });
      }
      return next(error);
    } finally {
      req.releaseCvPreviewSlot?.();
    }
  });

  return router;
}
