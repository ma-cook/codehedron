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
      const plans = planResult.rows.map((plan) => ({
        ...plan,
        tasks: tasksByPlan.get(plan.id) || [],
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
}
