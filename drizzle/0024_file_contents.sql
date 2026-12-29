CREATE TABLE IF NOT EXISTS "file_contents" (
	"file_id" bigint PRIMARY KEY NOT NULL,
	"content" bytea NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "file_contents" ADD CONSTRAINT "file_contents_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE cascade;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
