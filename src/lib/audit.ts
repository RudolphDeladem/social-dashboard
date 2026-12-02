import { db } from "./db";

export async function audit(ctx: { user: { id: string; name: string }; workspace: { id: string } } | null, action: string, opts: { targetType?: string; targetId?: string; detail?: object; workspaceId?: string; ip?: string } = {}) {
  await db.auditLog.create({
    data: {
      workspaceId: opts.workspaceId ?? ctx?.workspace.id ?? null,
      actorId: ctx?.user.id, actorName: ctx?.user.name,
      action, targetType: opts.targetType, targetId: opts.targetId, detail: (opts.detail ?? {}) as object, ip: opts.ip,
    },
  });
}
