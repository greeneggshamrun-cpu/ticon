export async function enforceDataRetention(db: D1Database): Promise<{ deletedTasks: number }> {
  const usersResult = await db
    .prepare("SELECT id, retention_days FROM users WHERE retention_days IS NOT NULL AND retention_days > 0")
    .all<{ id: string; retention_days: number }>();

  let deletedTasks = 0;
  for (const user of usersResult.results) {
    const res = await db
      .prepare(
        `DELETE FROM tasks
         WHERE user_id = ?
           AND status IN ('completed', 'failed')
           AND completed_at IS NOT NULL
           AND datetime(completed_at) < datetime('now', '-' || ? || ' days')`
      )
      .bind(user.id, user.retention_days)
      .run();
    deletedTasks += res.meta.changes ?? 0;
  }

  await db
    .prepare("DELETE FROM sessions WHERE datetime(expires_at) < datetime('now')")
    .run();

  return { deletedTasks };
}
