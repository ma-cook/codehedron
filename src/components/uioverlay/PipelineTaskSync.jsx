import { memo, useEffect, useMemo, useRef } from 'react';
import useObjectsStore from '../../stores/objectsStore';
import { getPipelineTasks } from '../../services/pipelineTaskService';
import {
  repositionIncomingTasks,
  findRepoContainer,
  assignRepoSlugToOrphanTasks,
} from '../../services/repoContainerService';

const EMPTY_OBJECTS = [];

/**
 * Headless sync between pipeline task objects and their repo containers.
 * Owns the objects-store subscription so the 2,000-line UIOverlay host never
 * re-renders on object writes (drags, edits, progressive mounts) — only this
 * tiny component does, and it renders nothing.
 *
 * In non-control-panel spaces the selector returns a stable empty array, so
 * even the derived-task memo stops running there.
 */
const PipelineTaskSync = ({ spaceType }) => {
  const isControlPanel = spaceType === 'github_control_panel';
  const allObjects = useObjectsStore((s) =>
    isControlPanel ? (s.objects || EMPTY_OBJECTS) : EMPTY_OBJECTS
  );
  const pipelineTasksRef = useRef([]);
  const pipelineTasks = useMemo(() => {
    const newTasks = getPipelineTasks(allObjects);
    const prev = pipelineTasksRef.current;
    // Stable reference: only update when task list actually changes
    if (
      newTasks.length === prev.length &&
      newTasks.every((t, i) => t.id === prev[i]?.id && t.merfolkData?.positioned === prev[i]?.merfolkData?.positioned && t.merfolkData?.repoSlug === prev[i]?.merfolkData?.repoSlug)
    ) {
      return prev;
    }
    pipelineTasksRef.current = newTasks;
    return newTasks;
  }, [allObjects]);

  // Auto-assign repoSlug to orphan tasks and reposition into containers.
  // CRITICAL: Both steps run in one synchronous pass so only ONE save
  // (with complete TextObject data) reaches Firebase.  An earlier design
  // saved partial data in step-1 and the 800ms throttle blocked the
  // full save in step-2, causing the snapshot to overwrite the store.
  useEffect(() => {
    if (!isControlPanel) return;
    if (pipelineTasks.length === 0) return;

    // Step 1: Assign repoSlug to tasks that don't have one (in-memory only)
    const hasOrphans = pipelineTasks.some((t) => !t.merfolkData?.repoSlug);
    if (hasOrphans) {
      console.log('[PipelineTaskSync] Found orphan tasks without repoSlug, assigning...');
      const assignedSlug = assignRepoSlugToOrphanTasks();
      if (!assignedSlug) return; // No container exists yet
    }

    // Step 2: Reposition tasks that have repoSlug but haven't been positioned yet.
    // After step 1, the store already has updated repoSlugs (setState is sync),
    // so repositionIncomingTasks will find them with the correct slug.
    // Read fresh slugs from the store in case step 1 just assigned them.
    const freshTasks = getPipelineTasks(useObjectsStore.getState().objects || []);
    const repoSlugs = new Set(
      freshTasks.map((t) => t.merfolkData?.repoSlug).filter(Boolean)
    );
    for (const slug of repoSlugs) {
      const hasUnpositioned = freshTasks.some(
        (t) => t.merfolkData?.repoSlug === slug && !t.merfolkData?.positioned
      );
      const container = findRepoContainer(slug);
      if (hasUnpositioned && container) {
        console.log(`[PipelineTaskSync] Repositioning tasks for ${slug}`);
        repositionIncomingTasks(slug);
      }
    }
  }, [pipelineTasks, isControlPanel]);

  return null;
};

PipelineTaskSync.displayName = 'PipelineTaskSync';

export default memo(PipelineTaskSync);
