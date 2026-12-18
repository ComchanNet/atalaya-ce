import type { ResourceType } from "@atalaya/auth-policy";
import { removeGrantAction } from "@/app/(app)/sharing/actions";
import { ActionButton } from "@/components/action-button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { Ctx } from "@/server/services/edges";
import { listGrants } from "@/server/services/sharing";
import { GrantRoleSelect } from "./grant-role-select";
import { ShareForm } from "./share-form";

const who = (u: { username: string | null; email: string }) => (u.username ? `@${u.username}` : u.email);

/** Who has access to a property or repeater, and the controls to change it. Owners and Admins only. */
export async function SharingPanel({
  ctx,
  resource,
  description,
}: {
  ctx: Ctx;
  resource: { type: ResourceType; id: string };
  description: string;
}) {
  const { owner, grants } = await listGrants(ctx, resource);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-[17px]">Sharing</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <ul className="divide-y divide-border-soft rounded-xl border border-border">
          <li className="flex flex-wrap items-center gap-3 px-4 py-3">
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">
                {owner.name}
                {owner.id === ctx.userId ? (
                  <span className="font-normal text-muted-foreground"> (you)</span>
                ) : null}
              </span>
              <span className="block text-xs text-muted-foreground">{who(owner)}</span>
            </span>
            <Badge variant="primary" dot={false}>
              Owner
            </Badge>
          </li>
          {grants.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">
                  {g.name}
                  {g.userId === ctx.userId ? (
                    <span className="font-normal text-muted-foreground"> (you)</span>
                  ) : null}
                </span>
                <span className="block text-xs text-muted-foreground">{who(g)}</span>
              </span>
              {g.userId === ctx.userId ? (
                <Badge dot={false}>{g.role[0]!.toUpperCase() + g.role.slice(1)}</Badge>
              ) : (
                <GrantRoleSelect grantId={g.id} role={g.role} name={g.name} />
              )}
              <ActionButton
                action={removeGrantAction}
                fields={{ grantId: g.id }}
                variant="ghost"
                confirm={g.userId === ctx.userId ? "Remove your own access?" : `Remove ${g.name}'s access?`}
              >
                {g.userId === ctx.userId ? "Leave" : "Remove"}
              </ActionButton>
            </li>
          ))}
        </ul>
        {grants.length === 0 ? (
          <p className="-mt-2 text-[13px] text-muted-foreground">Not shared with anyone yet.</p>
        ) : null}
        <ShareForm resourceType={resource.type} resourceId={resource.id} />
        <p className="text-xs text-muted-foreground">
          People need an Atalaya account first; a site admin creates them. The owner always keeps full access.
        </p>
      </CardContent>
    </Card>
  );
}
