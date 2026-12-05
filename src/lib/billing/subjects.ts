import { mysqlTable, varchar } from "drizzle-orm/mysql-core";

export const billingSubjects = mysqlTable("billing_subjects", {
  businessUserId: varchar("business_user_id", { length: 191 }).primaryKey(),
});
