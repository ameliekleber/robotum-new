// src/config/memberAccess.js
// Who sees what in /admin/members.
//
// The signed-in admin is matched to a member by email (robotum_email or
// personal_email, case-insensitive). Then:
// - on at least one project whose category is listed below (e.g. TechOps,
//   Finance & Legal, Visibility) -> full access: every team, Memberships and
//   Directory tabs.
// - otherwise (technical-only, or no member record) -> only their own team(s)
//   and people without a team, Teams tab only.
//
// Values are project_category enum values. If the "operations" value is ever
// renamed in Postgres (ALTER TYPE ... RENAME VALUE), rename it here too.
export const FULL_ACCESS_PROJECT_CATEGORIES = ["operations"];
