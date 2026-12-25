import type { TaskDTO } from "./types";

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export function escapeCsvCell(raw: string): string {
  const safe = FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function serializeTasksToCsv(tasks: TaskDTO[]): string {
  const headers = [
    "id",
    "title",
    "target",
    "mode",
    "status",
    "priority",
    "tags",
    "created_at",
    "completed_at",
    "findings_summary",
  ];

  const rows = [headers.join(",")];
  for (const task of tasks) {
    const tagList = task.tags.map((t) => t.name).join(";");
    const cells = [
      task.id,
      task.title,
      task.target,
      task.mode,
      task.status,
      task.priority,
      tagList,
      task.created_at,
      task.completed_at ?? "",
      task.findings_summary,
    ].map((value) => escapeCsvCell(String(value)));
    rows.push(cells.join(","));
  }

  return rows.join("\r\n") + "\r\n";
}
