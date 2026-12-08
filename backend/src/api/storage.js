import { Router } from 'express';
import { Storage } from '@google-cloud/storage';
import pool from '../db.js';

export const router = Router();

const bucketName = process.env.GCS_BUCKET;
const storage = bucketName ? new Storage() : null;

// Normalize a stored artifact reference to its GCS path. Rows hold either a
// bare path ("uploads/<uid>/<file>"), an origin-absolute path
// ("/api/storage/uploads/...") or a full URL; the path comes from the
// space row in the DB, never from the request, so no traversal risk.
function artifactGcsPath(stored) {
  if (!stored || typeof stored !== 'string') return null;
  const stripped = stored
    .replace(/^https?:\/\/[^/]+\/api\/storage\//i, '')
    .replace(/^\/api\/storage\//i, '')
    .replace(/^\//, '');
  if (!stripped.startsWith('uploads/')) return null;
  return stripped;
}

function streamStoragePath(path, res) {
  if (!storage) return res.status(501).json({ error: 'Storage not configured' });
  storage.bucket(bucketName).file(path)
    .exists()
    .then(([exists]) => {
      if (!exists) return res.status(404).json({ error: 'File not found' });
      if (path.endsWith('-repo-contents.json.gz')) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Cache-Control', 'no-cache');
      }
      const stream = storage.bucket(bucketName).file(path).createReadStream();
      stream.on('error', (streamErr) => {
        console.error('File stream error:', streamErr);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to read file' });
        else res.destroy(streamErr);
      });
      stream.pipe(res);
    })
    .catch((err) => {
      console.error('File read error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to read file' });
      else res.destroy(err);
    });
}

/**
 * Space-scoped artifact endpoint factory: streams the file recorded in one
 * of the space row's storage columns. Mounted in index.js with
 * optionalAuth + requireSpaceReadAccess, so anonymous visitors can fetch
 * the diagram markdown / repo-contents of OPEN spaces (the raw
 * /api/storage route stays hard-authenticated), while private spaces keep
 * 401-ing for anyone without read access.
 */
export function makeSpaceArtifactHandler(column) {
  return async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT ${column} AS stored FROM spaces WHERE id = $1`,
        [req.params.spaceId]
      );
      const stored = rows[0]?.stored;
      const path = artifactGcsPath(stored);
      if (!path) {
        return res.status(404).json({ error: 'No stored artifact for this space' });
      }
      streamStoragePath(path, res);
    } catch (err) {
      console.error('Space artifact read error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to read artifact' });
    }
  };
}

router.get('/:path(*)', async (req, res) => {
  const { path } = req.params;
  if (!storage) return res.status(501).json({ error: 'Storage not configured' });
  streamStoragePath(path, res);
});

router.post('/upload', async (req, res) => {
  const userId = req.user.sub;
  if (!storage) return res.status(501).json({ error: 'Storage not configured' });
  const { fileName } = req.body;
  if (!fileName) return res.status(400).json({ error: 'fileName is required' });
  const destPath = `uploads/${userId}/${Date.now()}_${fileName}`;
  res.json({ path: destPath });
});

router.put('/proxy-upload', async (req, res) => {
  const userId = req.user.sub;
  if (!storage) return res.status(501).json({ error: 'Storage not configured' });

  const destPath = req.headers['x-file-path'];
  if (!destPath) return res.status(400).json({ error: 'X-File-Path header is required' });
  if (!destPath.startsWith(`uploads/${userId}/`)) {
    return res.status(403).json({ error: 'Path must start with your user ID prefix' });
  }

  try {
    const file = storage.bucket(bucketName).file(destPath);
    const stream = file.createWriteStream({
      resumable: false,
      metadata: {
        contentType: req.headers['x-content-type'] || 'application/octet-stream',
      },
    });

    await new Promise((resolve, reject) => {
      req.on('error', reject);
      req.pipe(stream);
      stream.on('finish', resolve);
      stream.on('error', reject);
    });

    res.json({ path: destPath });
  } catch (err) {
    console.error('Proxy upload error:', err);
    res.status(500).json({ error: 'Failed to upload file' });
  }
});
