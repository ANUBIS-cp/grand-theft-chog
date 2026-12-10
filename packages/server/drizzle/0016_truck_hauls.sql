CREATE TABLE "truck_hauls" (
	"slot" integer NOT NULL,
	"chog_id" integer NOT NULL,
	"trip" integer NOT NULL,
	"gang" text NOT NULL,
	"bags" integer NOT NULL,
	"cash" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "truck_hauls_slot_chog_id_trip_pk" PRIMARY KEY("slot","chog_id","trip")
);
