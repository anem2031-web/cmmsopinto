import { TRPCError } from "@trpc/server";
import { businessRpcAllowed, canCreateUserRole, type BusinessIdentity } from "../../../shared/business-role-policy";

export function assertBusinessRpc(user: BusinessIdentity | null | undefined, type: string, path: string, input?: unknown) {
  if (!businessRpcAllowed(user, type, path)) throw denied();
  if (user?.role === "warehouse" && path === "tickets.create") {
    const source = input as { fromIdeaId?: number; pmv2TaskItemId?: number } | undefined;
    if (source?.fromIdeaId != null || source?.pmv2TaskItemId != null) throw denied();
  }
  if (user?.role === "warehouse" && path === "users.create") {
    const value = input && typeof input === "object" ? input as Record<string, unknown> : {};
    if (!canCreateUserRole(user.role, String(value.role))) throw denied();
  }
}
const denied = () => new TRPCError({ code: "FORBIDDEN", message: "هذا الإجراء خارج صلاحيات حسابك" });
