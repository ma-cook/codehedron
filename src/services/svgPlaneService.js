// ---------------------------------------------------------------------------
// svgPlaneService — save flow for SVG space drawings.
//
// Turns the SvgDrawOverlay2D canvas (svgDrawStore elements + in-progress
// draft) into a persisted scene object:
//   1. serialize the drawing to a standalone SVG document (svgBuilder)
//   2. upload it through the backend storage API (storageService)
//   3. create an `svg_plane` object via objectsStore, positioned on the
//      shared grid anchored in front of the camera (svgPlaneLayoutService)
//
// Grid anchoring: the FIRST plane of a space is placed in front of the
// camera and its position is persisted on the object as `svgGridOrigin`.
// Every later save reads that origin back from the existing planes and lays
// out the next free slot (8 per row, wrapping to a row underneath), so the
// grid stays coherent across sessions without recomputing the anchor.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import useSvgDrawStore from '../stores/svgDrawStore';
import useObjectsStore from '../stores/objectsStore';
import usePlaneStore from '../stores/planeStore';
import useAuthStore from '../stores/authStore';
import useSpaceManagerStore from '../stores/spaceManagerStore';
import { promptDialog } from '../stores/dialogStore';
import { buildSvgDocument } from './svgBuilder';
import { uploadSvgToStorage } from './storageService';
import { saveObjectToCell } from './spatialObjectsService';
import {
  SVG_PLANE_OBJECT_TYPE,
  nextSvgPlaneIndex,
  svgPlanePosition,
} from './svgPlaneLayoutService';

// Distance in front of the camera for the first plane — matches the default
// object distance in objectsStore.handleCreateObject.
const SAVE_DISTANCE = 75;
// Fallback anchor when no camera is reachable (mirrors objectsStore).
const FALLBACK_ORIGIN = [0, 0, -75];

// Resolve the camera the same way objectsStore does (orbit controls global;
// the DOM overlay has no R3F cameraRef). Returns [x, y, z].
function positionInFrontOfCamera() {
  const camera = window.orbitControls?.object;
  if (!camera) return FALLBACK_ORIGIN;
  const cameraPos = new THREE.Vector3();
  camera.getWorldPosition(cameraPos);
  const direction = new THREE.Vector3(0, 0, -1);
  direction.applyQuaternion(camera.quaternion);
  return [
    cameraPos.x + direction.x * SAVE_DISTANCE,
    cameraPos.y + direction.y * SAVE_DISTANCE,
    cameraPos.z + direction.z * SAVE_DISTANCE,
  ];
}

// Recover the grid anchor persisted on previously saved planes (the lowest
// index wins). Returns null when the space has no planes yet.
function resolveGridOrigin(objects) {
  let origin = null;
  let bestIndex = Infinity;
  (Array.isArray(objects) ? objects : []).forEach((obj) => {
    if (obj?.type !== SVG_PLANE_OBJECT_TYPE) return;
    const idx = Number(obj.svgGridIndex);
    const order = Number.isFinite(idx) && idx >= 0 ? idx : Infinity;
    if (Array.isArray(obj.svgGridOrigin) && order < bestIndex) {
      origin = obj.svgGridOrigin;
      bestIndex = order;
    }
  });
  return origin;
}

/**
 * Save the current drawing as an SVG plane object.
 *
 * @param {object} [options]
 * @param {string} [options.fileName] Optional storage file name (defaults to
 *   a generated uuid .svg inside uploadSvgToStorage).
 * @returns {Promise<{id: string, svgUrl: string, index: number,
 *   position: number[], elementCount: number}>}
 * @throws Error with a user-facing message when the drawing is empty, the
 *   user/space context is missing, the upload fails, or the object cannot be
 *   created. Callers surface the message (e.g. via notify).
 */
export async function saveSvgPlane({ fileName } = {}) {
  const { elements, draft, canvasSize } = useSvgDrawStore.getState();
  const committed = draft ? [...elements, draft] : elements;
  if (!committed.length) {
    throw new Error('Nothing to save — the drawing is empty.');
  }

  // Snapshot through the canonical serializer so the saved file is exactly
  // what the overlay's live preview showed.
  const svg = buildSvgDocument(committed, canvasSize);

  const user = useAuthStore.getState().user;
  const spaceId =
    useSpaceManagerStore.getState().currentSpaceId || window.currentSpaceId;
  if (!user || !spaceId) {
    throw new Error('Open a space (and sign in) before saving a drawing.');
  }

  // Upload first: if storage fails, no half-saved object is created.
  const svgUrl = await uploadSvgToStorage(svg, user.uid, spaceId, fileName);

  // Grid slot + anchor (first plane anchors in front of the camera; later
  // planes reuse the persisted origin so the grid never drifts).
  const objects = useObjectsStore.getState().objects || [];
  const index = nextSvgPlaneIndex(objects);
  const origin = resolveGridOrigin(objects) || positionInFrontOfCamera();
  const position = svgPlanePosition(index, origin);

  const storeCreate = useObjectsStore.getState().handleCreateObject;
  const id = storeCreate(SVG_PLANE_OBJECT_TYPE, position, user, spaceId, null, {
    svgUrl,
    svgGridIndex: index,
    svgGridOrigin: origin,
    svgCanvasSize: {
      width: canvasSize.width,
      height: canvasSize.height,
    },
    svgElementCount: committed.length,
  });
  if (!id) {
    throw new Error('Could not create the SVG plane object.');
  }

  return { id, svgUrl, index, position, elementCount: committed.length };
}

/**
 * Save the current drawing onto an existing regular `plane` object.
 *
 * The SVG is uploaded like saveSvgPlane, but instead of creating a new
 * svg_plane object the drawing is attached to the plane (`svgUrl`,
 * `svgCanvasSize`, `svgDrawData`). When the plane has no header text, the user
 * is prompted for a name; that name becomes the plane's header.
 *
 * @param {string} planeId - id of the target `plane` object.
 * @param {object} [options]
 * @param {string} [options.fileName] Optional storage file name.
 * @returns {Promise<{svgUrl: string, headerText: string, elementCount: number}|null>}
 *   null when the user cancels the name prompt.
 * @throws Error with a user-facing message when the drawing is empty, the
 *   user/space/plane is missing, or the upload fails.
 */
export async function saveSvgToPlane(planeId, { fileName } = {}) {
  const { elements, draft, canvasSize } = useSvgDrawStore.getState();
  const committed = draft ? [...elements, draft] : elements;
  if (!committed.length) {
    throw new Error('Nothing to save — the drawing is empty.');
  }

  const user = useAuthStore.getState().user;
  const spaceId =
    useSpaceManagerStore.getState().currentSpaceId || window.currentSpaceId;
  if (!user || !spaceId) {
    throw new Error('Open a space (and sign in) before saving a drawing.');
  }

  const objectsStore = useObjectsStore.getState();
  const plane = (objectsStore.objects || []).find((obj) => obj.id === planeId);
  if (!plane) {
    throw new Error('The target plane no longer exists.');
  }
  if (plane.type !== 'plane') {
    throw new Error('Drawings can only be saved onto a plane.');
  }

  let headerText = String(
    plane.headerText || usePlaneStore.getState().getPlane(planeId)?.headerText || ''
  ).trim();
  if (!headerText) {
    const name = await promptDialog({
      title: 'Name your drawing',
      message: 'This name becomes the header of the plane.',
      label: 'Drawing name',
      placeholder: 'Untitled drawing',
      confirmLabel: 'Save drawing',
    });
    if (name == null) return null;
    headerText = name.trim();
    if (!headerText) return null;
  }

  // Snapshot the elements so the persisted object never holds references into
  // the drawing store (which is reset when the editor closes).
  const drawData = {
    elements: JSON.parse(JSON.stringify(committed)),
    canvasSize: { width: canvasSize.width, height: canvasSize.height },
  };

  const svg = buildSvgDocument(committed, canvasSize, { title: headerText });
  const svgUrl = await uploadSvgToStorage(svg, user.uid, spaceId, fileName);

  const updated = {
    ...plane,
    svgUrl,
    svgCanvasSize: drawData.canvasSize,
    svgElementCount: drawData.elements.length,
    svgDrawData: drawData,
    headerText,
    imageUrl: null,
  };

  objectsStore.setObjects(
    (objectsStore.objects || []).map((obj) =>
      obj.id === planeId ? updated : obj
    )
  );
  usePlaneStore.getState().updatePlane(planeId, {
    headerText,
    // The SVG replaces any uploaded image on the plane surface.
    imageUrl: null,
  });

  const spaceOwnerId = window.currentSpaceOwner || user.uid;
  await saveObjectToCell(spaceOwnerId, spaceId, updated, { force: true });

  return {
    svgUrl,
    headerText,
    elementCount: drawData.elements.length,
  };
}
