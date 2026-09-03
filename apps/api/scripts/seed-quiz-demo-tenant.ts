import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { inArray } from "drizzle-orm";
import { tenants } from "../src/db/schema/tenants";
import { users } from "../src/db/schema/users";
import { departments } from "../src/db/schema/departments";
import { roles, rolePermissions, userRoles } from "../src/db/schema/roles";
import { permissions } from "../src/db/schema/permissions";
import { tenantAuthMethods } from "../src/db/schema/tenant-auth-methods";
import { businessObjectives } from "../src/db/schema/business-objectives";
import { hashPassword } from "../src/platform-auth/password";

// One-off manual QA fixture for the Quiz & Assessment Module — not part of any test suite.
async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    const tenantId = randomUUID();
    const adminId = randomUUID();
    const learnerId = randomUUID();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const db = drizzle(client);

    await db.insert(tenants).values({
      id: tenantId,
      name: "Quiz Demo Co",
      subdomain: "quizdemo",
      primaryContactName: "Demo Contact",
      primaryContactEmail: "demo@quizdemo.example.com",
    });
    await db.insert(tenantAuthMethods).values({ tenantId, method: "email_password" });

    const [dept] = await db.insert(departments).values({ tenantId, name: "Learning & Development" }).returning({ id: departments.id });

    const adminPasswordHash = await hashPassword("DemoPassword123!");
    await db.insert(users).values({ id: adminId, tenantId, fullName: "Ada Admin", email: "admin@quizdemo.example.com", passwordHash: adminPasswordHash, mustChangePassword: false, departmentId: dept.id });

    const learnerPasswordHash = await hashPassword("DemoPassword123!");
    await db.insert(users).values({ id: learnerId, tenantId, fullName: "Lee Learner", email: "learner@quizdemo.example.com", passwordHash: learnerPasswordHash, mustChangePassword: false, departmentId: dept.id });

    const [adminRole] = await db.insert(roles).values({ tenantId, name: "Admin" }).returning({ id: roles.id });
    const adminPerms = await db.select({ id: permissions.id }).from(permissions).where(inArray(permissions.key, ["course.manage", "course.view", "business_objective.manage", "business_objective.view"]));
    if (adminPerms.length < 4) throw new Error("Expected permissions not found");
    await db.insert(rolePermissions).values(adminPerms.map((p) => ({ roleId: adminRole.id, permissionId: p.id })));
    await db.insert(userRoles).values({ tenantId, userId: adminId, roleId: adminRole.id });

    const [objective] = await db
      .insert(businessObjectives)
      .values({ tenantId, title: "Improve onboarding completion", ownerDepartmentId: dept.id, dueDate: "2027-01-01" })
      .returning({ id: businessObjectives.id });

    await client.query("COMMIT");
    console.log(JSON.stringify({ tenantId, subdomain: "quizdemo", admin: { email: "admin@quizdemo.example.com", password: "DemoPassword123!" }, learner: { email: "learner@quizdemo.example.com", password: "DemoPassword123!" }, objectiveId: objective.id }, null, 2));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
