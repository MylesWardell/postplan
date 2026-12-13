import initial from "../../store-drizzle/drizzle/0000_same_vulcan.sql?raw";
import publication from "../../store-drizzle/drizzle/0001_publication_state.sql?raw";
import indexes from "../../store-drizzle/drizzle/0002_publication_indexes.sql?raw";

export const fixtureMigrations = [initial, publication, indexes]
  .flatMap((sql) => sql.split("--> statement-breakpoint"))
  .filter((statement) => statement.trim());
