import pool from '../db.js';

export function registerPlanHandlers(io, socket) {
  // Client emits this after a REST call to broadcast the change to other users
  socket.on('plan:task:created', ({ task, planId, spaceId }) => {
    if (!spaceId || !task) return;
    socket.to(`space:${spaceId}`).emit('plan:task:created', { task, planId, spaceId });
  });

  socket.on('plan:task:updated', ({ task, planId, spaceId }) => {
    if (!spaceId || !task) return;
    socket.to(`space:${spaceId}`).emit('plan:task:updated', { task, planId, spaceId });
  });

  socket.on('plan:task:deleted', ({ taskId, planId, spaceId }) => {
    if (!spaceId || !taskId) return;
    socket.to(`space:${spaceId}`).emit('plan:task:deleted', { taskId, planId, spaceId });
  });

  // Fetch plan history on connect / space join
  socket.on('plan:sync', async ({ spaceId }) => {
    if (!spaceId) return;
    try {
      const planResult = await pool.query(
        `SELECT * FROM plans WHERE space_id = $1 ORDER BY created_at ASC`,
        [spaceId]
      );
      if (planResult.rows.length === 0) {
        socket.emit('plan:sync', { plans: [] });
        return;
      }
      const tasksResult = await pool.query(
        `SELECT * FROM plan_tasks WHERE space_id = $1
         ORDER BY sort_order ASC, created_at ASC`,
        [spaceId]
      );
      const tasksByPlan = new Map();
      for (const task of tasksResult.rows) {
        if (!tasksByPlan.has(task.plan_id)) tasksByPlan.set(task.plan_id, []);
        tasksByPlan.get(task.plan_id).push(task);
      }
      const assignmentsResult = await pool.query(
        `SELECT * FROM plan_assignments WHERE space_id = $1 ORDER BY assigned_at ASC`,
        [spaceId]
      );
      const assignmentsByPlan = new Map();
      for (const assignment of assignmentsResult.rows) {
        if (!assignmentsByPlan.has(assignment.plan_id)) assignmentsByPlan.set(assignment.plan_id, []);
        assignmentsByPlan.get(assignment.plan_id).push(assignment);
      }
      const activityResult = await pool.query(
        `SELECT * FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY plan_id ORDER BY created_at DESC) AS rn
           FROM plan_activity WHERE space_id = $1
         ) ranked WHERE rn <= 50 ORDER BY plan_id, created_at DESC`,
        [spaceId]
      );
      const activityByPlan = new Map();
      for (const entry of activityResult.rows) {
        if (!activityByPlan.has(entry.plan_id)) activityByPlan.set(entry.plan_id, []);
        activityByPlan.get(entry.plan_id).push(entry);
      }
      const plans = planResult.rows.map((plan) => ({
        ...plan,
        tasks: tasksByPlan.get(plan.id) || [],
        assignments: assignmentsByPlan.get(plan.id) || [],
        activity: activityByPlan.get(plan.id) || [],
      }));
      socket.emit('plan:sync', { plans });
    } catch (err) {
      console.error('Plan sync error:', err);
    }
  });

  // Plan metadata (e.g. renamed title) broadcast to the rest of the space
  socket.on('plan:updated', ({ plan, spaceId }) => {
    if (!spaceId || !plan) return;
    socket.to(`space:${spaceId}`).emit('plan:updated', { plan, spaceId });
  });

  // LLM assignment to a plan (window binding made user-visible cross-browser)
  socket.on('plan:assignment', ({ assignment, spaceId }) => {
    if (!spaceId || !assignment) return;
    socket.to(`space:${spaceId}`).emit('plan:assignment', { assignment, spaceId });
  });

  // Assignment removal (window re-bound to another plan)
  socket.on('plan:assignment:removed', ({ planId, userId, providerId, model, spaceId }) => {
    if (!spaceId || !planId) return;
    socket.to(`space:${spaceId}`).emit('plan:assignment:removed', { planId, userId, providerId, model, spaceId });
  });

  // Activity feed entry (prompt, task claim, file edit, …)
  socket.on('plan:activity', ({ activity, spaceId }) => {
    if (!spaceId || !activity) return;
    socket.to(`space:${spaceId}`).emit('plan:activity', { activity, spaceId });
  });

  // A plan was deleted — other clients drop it and clean local bindings
  socket.on('plan:deleted', ({ planId, spaceId }) => {
    if (!spaceId || !planId) return;
    socket.to(`space:${spaceId}`).emit('plan:deleted', { planId, spaceId });
  });

  // An LLM edited/wrote a repo file — lets other browsers' running LLMs know
  // their cached copy of the file may be stale (regions = changed-line hints).
  socket.on('file:changed', ({ spaceId, filePath, planId, userName, providerId, model, at, originWindowId, regions }) => {
    if (!spaceId || !filePath) return;
    socket.to(`space:${spaceId}`).emit('file:changed', { spaceId, filePath, planId, userName, providerId, model, at, originWindowId, regions });
  });

  // A PR merged — other browsers refresh their file state for the changed
  // paths so running harnesses see the new content without a rescan.
  socket.on('repo:files-changed', ({ spaceId, sha, files }) => {
    if (!spaceId || !Array.isArray(files)) return;
    socket.to(`space:${spaceId}`).emit('repo:files-changed', { spaceId, sha, files });
  });
}
