import { users } from "@atalaya/db";
import { asc } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { requireSiteAdmin } from "@/server/auth/session";
import { db } from "@/server/db";
import { mailer } from "@/server/mail";
import { CreateUserForm } from "./create-user-form";
import { UserActions } from "./user-actions";
import { viewerTimeFormat } from "@/server/time-zone";

export const metadata: Metadata = { title: "Users" };

const DATE: Intl.DateTimeFormatOptions = { dateStyle: "medium" };

export default async function UsersPage() {
  const dateFmt = await viewerTimeFormat(DATE, "en");
  const actor = await requireSiteAdmin();
  const rows = await db()
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      email: users.email,
      role: users.role,
      banned: users.banned,
      mustChangePassword: users.mustChangePassword,
      createdAt: users.createdAt,
    })
    .from(users)
    .orderBy(asc(users.createdAt));
  const mailMode = mailer().kind;

  return (
    <div className="grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-6">
      <PageHeader
        crumb={
          <>
            <Link href="/settings" className="hover:text-foreground">
              Settings
            </Link>{" "}
            / Users
          </>
        }
        title="Users"
        description="Create accounts and manage who can sign in. Site admins manage accounts only; access to edges and repeaters is granted by their owners."
      />

      <Card>
        <CardHeader>
          <CardTitle>New user</CardTitle>
          <CardDescription>
            {mailMode === "log"
              ? "Email is not configured (no POSTAL_URL), so setup links are written to the server log."
              : "Send a setup link by email, or set a temporary password to share yourself."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CreateUserForm />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>All users</CardTitle>
          <CardDescription>
            {rows.length} {rows.length === 1 ? "account" : "accounts"}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-2">
          <Table>
            <THead>
              <TR>
                <TH>User</TH>
                <TH>Email</TH>
                <TH>Role</TH>
                <TH>Status</TH>
                <TH>Created</TH>
                <TH className="text-right">
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {rows.map((u) => (
                <TR key={u.id}>
                  <TD>
                    <p className="font-semibold">{u.name}</p>
                    <p className="text-xs text-muted-foreground">@{u.username ?? "—"}</p>
                  </TD>
                  <TD className="text-muted-foreground">{u.email}</TD>
                  <TD>
                    {u.role === "site_admin" ? (
                      <Badge variant="primary">Site admin</Badge>
                    ) : (
                      <Badge>User</Badge>
                    )}
                  </TD>
                  <TD>
                    {u.banned ? (
                      <Badge variant="destructive">Disabled</Badge>
                    ) : u.mustChangePassword ? (
                      <Badge variant="warning">Must change password</Badge>
                    ) : (
                      <Badge variant="success">Active</Badge>
                    )}
                  </TD>
                  <TD className="text-muted-foreground tabular-nums">{dateFmt.format(u.createdAt)}</TD>
                  <TD className="text-right">
                    <UserActions
                      user={{ id: u.id, username: u.username ?? u.email, role: u.role, banned: !!u.banned }}
                      isSelf={u.id === actor.id}
                    />
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
