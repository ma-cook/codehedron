import { api } from '../api-client';
import { normalizeConnectionRow } from './connectionsService';

// homeSpaceService — client-side data loading for the pre-login 3D landing
// backdrop. All endpoints are anonymous-readable because the Home space is
// forced public server-side.

// Frontend-only fields packed into objects.metadata by the persistence layer
// (mirrors the flatten list used by spatialObjectsService/spatialPartitioning).
const METADATA_FLATTEN_KEYS = [
  'merfolkData',
  'faceColors',
  'faceTexts',
  'faceTextStyles',
  'textStyle',
  'headerStyle',
  'size',
  'lineColor',
  'lineThickness',
  'borderColor',
  'borderStyle',
  'svgUrl',
  'svgCanvasSize',
  'svgDrawData',
  'svgElementCount',
  'svgGridIndex',
  'svgGridOrigin',
  'svgShowHeader',
  'svgHeaderText',
];

// Connections service batches 12 cell ids per request — same cadence here.
const CELLS_PER_REQUEST = 12;

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

/**
 * Resolve the space showcased on the pre-login landing page.
 * Returns { id, ownerId, name, slug } or null (none assigned / deleted).
 */
export async function fetchHomeSpace() {
  try {
    const res = await api.get('/api/home-space');
    const data = await res.json();
    return data?.home || null;
  } catch {
    return null;
  }
}

/**
 * Fetch every object + connection of a space via uncapped per-cell batch
 * queries (the unfiltered GETs truncate at 500 rows). Mirrors the anonymous
 * viewer pattern used by App.jsx: the space's owner id is published on
 * `window.currentSpaceOwner` so downstream services can resolve access.
 */
export async function fetchHomeSpaceContent(spaceId, ownerId) {
  if (ownerId) {
    window.currentSpaceOwner = ownerId;
  }

  const cellRows = await api.get(`/api/spaces/${spaceId}/cells`).then((r) => r.json());
  const cellIds = (Array.isArray(cellRows) ? cellRows : [])
    .map((c) => c?.id)
    .filter(Boolean);

  if (cellIds.length === 0) {
    return { objects: [], connections: [] };
  }

  const objectChunks = chunk(cellIds, CELLS_PER_REQUEST);
  const objects = [];
  for (const chunkIds of objectChunks) {
    try {
      const res = await api.get(`/api/spaces/${spaceId}/objects`, {
        params: { cell_id: chunkIds },
      });
      const rows = await res.json();
      if (Array.isArray(rows)) objects.push(...rows);
    } catch (err) {
      console.warn('[homeSpace] object chunk fetch failed:', err?.message);
    }
  }

  const connections = [];
  const connectionChunks = chunk(cellIds, CELLS_PER_REQUEST);
  for (const chunkIds of connectionChunks) {
    try {
      const res = await api.get(`/api/spaces/${spaceId}/connections`, {
        params: { cell_id: chunkIds },
      });
      const rows = await res.json();
      if (Array.isArray(rows)) connections.push(...rows);
    } catch (err) {
      console.warn('[homeSpace] connection chunk fetch failed:', err?.message);
    }
  }

  // Normalize: flatten metadata.* to top level (same as the live poller) so
  // ObjectsRenderer sees merfolkData/faceColors/textStyle etc.
  for (const obj of objects) {
    if (obj.metadata) {
      const meta =
        typeof obj.metadata === 'string' ? JSON.parse(obj.metadata) : obj.metadata;
      for (const key of METADATA_FLATTEN_KEYS) {
        if (meta[key] !== undefined && obj[key] === undefined) {
          obj[key] = meta[key];
        }
      }
    }
  }

  // Defensive normalization for connection rows (start/end objectId backfill),
  // identical to the live connection poll path.
  const normalizedConnections = connections
    .map((conn) => normalizeConnectionRow(conn))
    .filter((conn) => conn?.start?.objectId && conn?.end?.objectId);

  return { objects, connections: normalizedConnections };
}
