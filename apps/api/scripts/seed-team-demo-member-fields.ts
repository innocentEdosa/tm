import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { formDefinitions, formFields } from "../src/db/schema/custom-fields";
import { getFormFields } from "../src/custom-fields/field-key-uniqueness";

// One-off manual QA fixture — adds the Contact/Social Media custom fields the fullscreen User
// Profile page reads (Phone Number/Address/LinkedIn/Twitter/Instagram), on the "member" form, for
// the teamdemo tenant (see memory reference_teamdemo_tenant.md). Idempotent: re-running skips any
// field key that already exists for this tenant.
const FIELDS_TO_SEED = [
  { label: "Phone Number", fieldKey: "phone_number" },
  { label: "Address", fieldKey: "address" },
  { label: "LinkedIn", fieldKey: "linkedin" },
  { label: "Twitter", fieldKey: "twitter" },
  { label: "Instagram", fieldKey: "instagram" },
] as const;

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    const [tenant] = await client.query("SELECT id FROM tenants WHERE subdomain = $1", ["teamdemo"]).then((r) => r.rows);
    if (!tenant) {
      throw new Error('teamdemo tenant not found — create it first (see reference_teamdemo_tenant.md).');
    }
    const tenantId: string = tenant.id;

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const db = drizzle(client);

    const [definition] = await db.select({ id: formDefinitions.id }).from(formDefinitions).where(eq(formDefinitions.key, "member"));
    if (!definition) {
      throw new Error('"member" form definition not found — expected to be platform-seeded.');
    }

    const created: string[] = [];
    const skipped: string[] = [];
    for (const field of FIELDS_TO_SEED) {
      const existingFields = await getFormFields(db, "member");
      const collision = existingFields.some((f) => f.fieldKey === field.fieldKey);
      if (collision) {
        skipped.push(field.fieldKey);
        continue;
      }
      const nextDisplayOrder = existingFields.reduce((max, f) => Math.max(max, f.displayOrder), -1) + 1;
      await db.insert(formFields).values({
        formDefinitionId: definition.id,
        tenantId,
        fieldKey: field.fieldKey,
        label: field.label,
        fieldType: "text",
        isRequired: false,
        displayOrder: nextDisplayOrder,
        createdBy: "tenant_admin",
      });
      created.push(field.fieldKey);
    }

    await client.query("COMMIT");
    console.log(JSON.stringify({ tenantId, created, skipped }, null, 2));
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
