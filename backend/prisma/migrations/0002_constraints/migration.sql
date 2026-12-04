-- Restricciones que Prisma no puede expresar en schema.prisma.
-- OJO: si alguna vez usas `prisma migrate dev`, revisa que no intente borrarlas.

-- Un vehículo se identifica por VIN o por placas (al menos uno).
ALTER TABLE "Vehicle" ADD CONSTRAINT "Vehicle_identification_chk"
  CHECK ("vin" IS NOT NULL OR "plates" IS NOT NULL);

-- Horarios coherentes.
ALTER TABLE "AgencySchedule" ADD CONSTRAINT "AgencySchedule_capacity_chk" CHECK ("capacity" > 0);
ALTER TABLE "AgencySchedule" ADD CONSTRAINT "AgencySchedule_weekday_chk" CHECK ("weekday" BETWEEN 1 AND 7);
ALTER TABLE "Agency" ADD CONSTRAINT "Agency_slot_chk" CHECK ("slotMinutes" > 0);

-- Consultas calientes de la sobreventa y de la agenda: citas activas por agencia y franja.
CREATE INDEX "Appointment_active_slot_idx" ON "Appointment"("agencyId", "startsAt")
  WHERE "status" IN ('PENDING', 'CONFIRMED');
