import type { AppointmentStatus, EventType, Prisma, PrismaClient, Role } from '@prisma/client'
import { DateTime } from 'luxon'
import { z } from 'zod'
import { type Config, type Tx, TX_OPTIONS, advisoryLocks, createPrisma } from './config'

export interface Actor {
  id: string
  name: string
  role: Role
  agencyId: string | null
}

export interface Deps {
  prisma: PrismaClient
  config: Config
  workshop: WorkshopGateway
  notifier: Notifier
  now?: () => Date
}

export const clock = (deps: Deps): Date => (deps.now ? deps.now() : new Date())

export type ErrorCode =
  | 'VALIDATION'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'EMAIL_TAKEN'
  | 'VEHICLE_DUPLICATE'
  | 'INVALID_SLOT'
  | 'SLOT_FULL'
  | 'VEHICLE_BUSY'
  | 'INVALID_TRANSITION'
  | 'NO_CHANGE'

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export const notFound = (what = 'Recurso') => new AppError(404, 'NOT_FOUND', `${what} no encontrado`)

export interface OutgoingMessage {
  to: string
  body: string
}

export interface Notifier {
  readonly channel: string
  send(msg: OutgoingMessage): Promise<void>
}

// WhatsApp simulado, falla al azar para probar los reintentos
export class SimulatedWhatsApp implements Notifier {
  readonly channel = 'WHATSAPP_SIMULADO'
  constructor(private readonly failRate = 0) {}

  async send(msg: OutgoingMessage): Promise<void> {
    if (Math.random() < this.failRate) throw new Error('WhatsApp simulado: fallo transitorio del proveedor')
    console.log(`[whatsapp-simulado] -> ${msg.to}: ${msg.body}`)
  }
}

export interface EventInput {
  appointmentId: string
  type: EventType
  actor?: Actor | null  // null = sistema
  fromStatus?: AppointmentStatus | null
  toStatus?: AppointmentStatus | null
  fromStartsAt?: Date | null
  toStartsAt?: Date | null
  note?: string | null
}

// usar dentro de la misma transacción que el cambio
export async function recordEvent(tx: Tx, e: EventInput): Promise<void> {
  await tx.appointmentEvent.create({
    data: {
      appointmentId: e.appointmentId,
      type: e.type,
      actorId: e.actor?.id ?? null,
      actorName: e.actor?.name ?? 'Sistema',
      actorRole: (e.actor?.role ?? null) as Role | null,
      fromStatus: e.fromStatus ?? null,
      toStatus: e.toStatus ?? null,
      fromStartsAt: e.fromStartsAt ?? null,
      toStartsAt: e.toStartsAt ?? null,
      note: e.note ?? null,
    },
  })
}

export const appointmentInclude = {
  agency: { select: { id: true, name: true, address: true, timezone: true } },
  vehicle: true,
  service: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true, email: true, phone: true } },
} satisfies Prisma.AppointmentInclude

export type AppointmentRow = Prisma.AppointmentGetPayload<{ include: typeof appointmentInclude }>
export type EventRow = Prisma.AppointmentEventGetPayload<object>

export type View = 'customer' | 'advisor'

export function toEventDto(e: EventRow) {
  return {
    id: e.id,
    type: e.type,
    actorName: e.actorName,
    actorRole: e.actorRole,
    fromStatus: e.fromStatus,
    toStatus: e.toStatus,
    fromStartsAt: e.fromStartsAt,
    toStartsAt: e.toStartsAt,
    note: e.note,
    createdAt: e.createdAt,
  }
}

export function toAppointmentDto(a: AppointmentRow, view: View, events?: EventRow[]) {
  return {
    id: a.id,
    status: a.status,
    startsAt: a.startsAt,
    notes: a.notes,
    createdAt: a.createdAt,
    agency: a.agency,
    vehicle: { id: a.vehicle.id, vin: a.vehicle.vin, plates: a.vehicle.plates, make: a.vehicle.make, model: a.vehicle.model, year: a.vehicle.year },
    service: a.service,
    // el estado del taller solo lo ve el asesor
    ...(view === 'advisor'
      ? {
          customer: a.customer,
          workshop: {
            status: a.workshopStatus,
            ref: a.workshopRef,
            attempts: a.workshopAttempts,
            lastError: a.workshopLastError,
            syncedAt: a.workshopSyncedAt,
            nextAttemptAt: a.workshopNextAttemptAt,
          },
        }
      : {}),
    ...(events ? { events: events.map(toEventDto) } : {}),
  }
}

export interface ScheduleRow {
  weekday: number  // ISO, 1 = lunes
  opensAt: string  // HH:mm, zona de la agencia
  closesAt: string
  capacity: number
}

export interface AgencyConfig {
  id: string
  timezone: string
  slotMinutes: number
  schedules: ScheduleRow[]
}

export interface Slot {
  startsAt: Date
  endsAt: Date
  localDate: string  // zona de la agencia
  localTime: string
  capacity: number
}

const parseHM = (hm: string): [number, number] => {
  const [h, m] = hm.split(':').map(Number)
  return [h, m]
}

export function slotsForDate(agency: AgencyConfig, localDate: string): Slot[] {
  const day = DateTime.fromISO(localDate, { zone: agency.timezone })
  if (!day.isValid) return []
  const schedule = agency.schedules.find((s) => s.weekday === day.weekday)
  if (!schedule) return []

  const [oh, om] = parseHM(schedule.opensAt)
  const [ch, cm] = parseHM(schedule.closesAt)
  const close = day.set({ hour: ch, minute: cm, second: 0, millisecond: 0 })
  const slots: Slot[] = []
  let cursor = day.set({ hour: oh, minute: om, second: 0, millisecond: 0 })
  while (cursor.plus({ minutes: agency.slotMinutes }) <= close) {
    const end = cursor.plus({ minutes: agency.slotMinutes })
    slots.push({
      startsAt: cursor.toUTC().toJSDate(),
      endsAt: end.toUTC().toJSDate(),
      localDate,
      localTime: cursor.toFormat('HH:mm'),
      capacity: schedule.capacity,
    })
    cursor = end
  }
  return slots
}

export function findSlot(agency: AgencyConfig, startsAt: Date): Slot | null {
  const local = DateTime.fromJSDate(startsAt, { zone: agency.timezone })
  const date = local.toISODate()
  if (!date) return null
  return slotsForDate(agency, date).find((s) => s.startsAt.getTime() === startsAt.getTime()) ?? null
}

// [inicio, fin) en UTC
export function dayRangeUtc(timezone: string, localDate: string): { from: Date; to: Date } | null {
  const start = DateTime.fromISO(localDate, { zone: timezone }).startOf('day')
  if (!start.isValid) return null
  return { from: start.toUTC().toJSDate(), to: start.plus({ days: 1 }).toUTC().toJSDate() }
}

export function todayLocal(timezone: string, now = new Date()): string {
  return DateTime.fromJSDate(now, { zone: timezone }).toISODate()!
}

export interface WorkshopOrderPayload {
  appointmentId: string
  status: 'ACTIVE' | 'CANCELLED'
  startsAt: string
  agency: { id: string; name: string }
  vehicle: { vin: string | null; plates: string | null; make: string; model: string; year: number | null }
  service: string
  customer: { name: string; phone: string | null }
}

// la API del taller es idempotente por ref (id de la cita)
export interface WorkshopGateway {
  upsertOrder(ref: string, payload: WorkshopOrderPayload): Promise<{ orderRef: string }>
}

export class WorkshopError extends Error {
  constructor(
    message: string,
    // true si vale la pena reintentar (timeout, red, 5xx, 429)
    public readonly retriable: boolean,
  ) {
    super(message)
  }
}

const workshopResponse = z.object({ orderRef: z.string().trim().min(1).max(100) })

export class HttpWorkshopGateway implements WorkshopGateway {
  constructor(private readonly config: Pick<Config, 'workshopUrl' | 'workshopTimeoutMs'>) {}

  async upsertOrder(ref: string, payload: WorkshopOrderPayload): Promise<{ orderRef: string }> {
    let res: Response
    try {
      res = await fetch(`${this.config.workshopUrl}/orders/${encodeURIComponent(ref)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.workshopTimeoutMs),
      })
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new WorkshopError(timeout ? `Timeout (${this.config.workshopTimeoutMs} ms) esperando al taller` : `Sin conexión con el taller`, true)
    }
    if (!res.ok) {
      const retriable = res.status >= 500 || res.status === 429 || res.status === 408
      throw new WorkshopError(`El taller respondió HTTP ${res.status}`, retriable)
    }
    // respuesta externa, se valida
    const parsed = workshopResponse.safeParse(await res.json().catch(() => null))
    if (!parsed.success) throw new WorkshopError('Respuesta inválida del taller', true)
    return { orderRef: parsed.data.orderRef }
  }
}

// outbox sobre la misma fila, va en la transacción del cambio
export async function markWorkshopPending(tx: Tx, appointmentId: string, now: Date) {
  await tx.appointment.update({
    where: { id: appointmentId },
    data: {
      workshopStatus: 'PENDING',
      workshopAttempts: 0,
      workshopNextAttemptAt: now,
      workshopLastError: null,
      syncVersion: { increment: 1 },
    },
  })
}

const workshopBackoffMs = (config: Config, attempts: number) => {
  const base = Math.min(config.workshopBackoffBaseMs * 2 ** (attempts - 1), 5 * 60_000)
  return Math.round(base * (0.8 + Math.random() * 0.4))  // jitter ±20%
}

export interface WorkshopBatchResult {
  claimed: number
  synced: number
  retried: number
  failed: number
  superseded: number
}

// lo corre el worker, nunca una petición HTTP
export async function processWorkshopSync(deps: Deps, limit = 10): Promise<WorkshopBatchResult> {
  const { prisma, config, workshop } = deps
  const now = clock(deps)
  const lease = new Date(now.getTime() + config.claimLeaseMs)
  const result: WorkshopBatchResult = { claimed: 0, synced: 0, retried: 0, failed: 0, superseded: 0 }

  const claimed = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "Appointment" SET "workshopNextAttemptAt" = ${lease.toISOString()}::timestamptz
    WHERE "id" IN (
      SELECT "id" FROM "Appointment"
      WHERE "workshopStatus" = 'PENDING' AND "workshopNextAttemptAt" <= ${now.toISOString()}::timestamptz
      ORDER BY "workshopNextAttemptAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id"`
  result.claimed = claimed.length

  await Promise.all(
    claimed.map(async ({ id }) => {
      const appt = await prisma.appointment.findUnique({
        where: { id },
        include: { agency: true, vehicle: true, service: true, customer: true },
      })
      if (!appt || appt.workshopStatus !== 'PENDING') return
      const version = appt.syncVersion

      const payload: WorkshopOrderPayload = {
        appointmentId: appt.id,
        status: appt.status === 'CANCELLED' ? 'CANCELLED' : 'ACTIVE',
        startsAt: appt.startsAt.toISOString(),
        agency: { id: appt.agency.id, name: appt.agency.name },
        vehicle: {
          vin: appt.vehicle.vin,
          plates: appt.vehicle.plates,
          make: appt.vehicle.make,
          model: appt.vehicle.model,
          year: appt.vehicle.year,
        },
        service: appt.service.name,
        customer: { name: appt.customer.name, phone: appt.customer.phone },
      }

      try {
        const { orderRef } = await workshop.upsertOrder(appt.id, payload)
        // solo SYNCED si nadie cambió la cita mientras tanto
        const done = await prisma.appointment.updateMany({
          where: { id, syncVersion: version, workshopStatus: 'PENDING' },
          data: {
            workshopStatus: 'SYNCED',
            workshopRef: orderRef,
            workshopSyncedAt: now,
            workshopNextAttemptAt: null,
            workshopLastError: null,
            workshopAttempts: appt.workshopAttempts + 1,
          },
        })
        if (done.count === 1) {
          await prisma.$transaction(async (tx: Prisma.TransactionClient) =>
            recordEvent(tx, { appointmentId: id, type: 'WORKSHOP_SYNCED', note: `Orden ${orderRef} (${payload.status})` }),
          )
          result.synced++
        } else {
          result.superseded++
        }
      } catch (err) {
        const attempts = appt.workshopAttempts + 1
        const retriable = err instanceof WorkshopError ? err.retriable : true
        const message = err instanceof Error ? err.message : String(err)
        const terminal = !retriable || attempts >= config.workshopMaxAttempts
        const updated = await prisma.appointment.updateMany({
          where: { id, syncVersion: version, workshopStatus: 'PENDING' },
          data: terminal
            ? { workshopStatus: 'FAILED', workshopAttempts: attempts, workshopLastError: message, workshopNextAttemptAt: null }
            : {
                workshopAttempts: attempts,
                workshopLastError: message,
                workshopNextAttemptAt: new Date(now.getTime() + workshopBackoffMs(config, attempts)),
              },
        })
        if (updated.count !== 1) {
          result.superseded++
        } else if (terminal) {
          await prisma.$transaction(async (tx: Prisma.TransactionClient) =>
            recordEvent(tx, {
              appointmentId: id,
              type: 'WORKSHOP_FAILED',
              note: `Sin sincronizar con el taller tras ${attempts} intento(s): ${message}`,
            }),
          )
          result.failed++
        } else {
          result.retried++
        }
      }
    }),
  )
  return result
}

// si ya pasó la hora del recordatorio sale en el siguiente ciclo
export async function scheduleReminder(tx: Tx, appt: { id: string; startsAt: Date }, now: Date, config: Config) {
  const due = new Date(appt.startsAt.getTime() - config.reminderLeadMinutes * 60_000)
  await tx.reminder.create({
    data: { appointmentId: appt.id, forStartsAt: appt.startsAt, nextAttemptAt: due > now ? due : now },
  })
}

export async function cancelPendingReminders(tx: Tx, appointmentId: string) {
  await tx.reminder.updateMany({ where: { appointmentId, status: 'PENDING' }, data: { status: 'CANCELLED' } })
}

const reminderBackoffMs = (attempts: number) => Math.min(30_000 * 2 ** (attempts - 1), 15 * 60_000)

export interface BatchResult {
  claimed: number
  sent: number
  retried: number
  failed: number
  cancelled: number
}

// SKIP LOCKED + nextAttemptAt como lease: varios workers sin duplicar envíos, y si uno muere el lease vence
export async function processReminders(deps: Deps, limit = 20): Promise<BatchResult> {
  const { prisma, config, notifier } = deps
  const now = clock(deps)
  const lease = new Date(now.getTime() + config.claimLeaseMs)
  const result: BatchResult = { claimed: 0, sent: 0, retried: 0, failed: 0, cancelled: 0 }

  const claimed = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "Reminder" SET "nextAttemptAt" = ${lease.toISOString()}::timestamptz
    WHERE "id" IN (
      SELECT "id" FROM "Reminder"
      WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now.toISOString()}::timestamptz
      ORDER BY "nextAttemptAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id"`
  result.claimed = claimed.length

  for (const { id } of claimed) {
    const reminder = await prisma.reminder.findUnique({
      where: { id },
      include: { appointment: { include: { customer: true, agency: true, service: true, vehicle: true } } },
    })
    if (!reminder || reminder.status !== 'PENDING') continue
    const appt = reminder.appointment

    // por si acaso; cancelar y reprogramar ya los cancelan
    const stale =
      appt.status === 'CANCELLED' || appt.startsAt.getTime() !== reminder.forStartsAt.getTime() || appt.startsAt <= now
    if (stale) {
      await prisma.reminder.update({ where: { id }, data: { status: 'CANCELLED', lastError: 'Cita cancelada, movida o ya vencida' } })
      result.cancelled++
      continue
    }

    const when = DateTime.fromJSDate(appt.startsAt, { zone: appt.agency.timezone }).setLocale('es-MX')
    const to = appt.customer.phone ?? appt.customer.email
    const body =
      `Hola ${appt.customer.name}, te recordamos tu cita de "${appt.service.name}" ` +
      `para tu ${appt.vehicle.make} ${appt.vehicle.model} en ${appt.agency.name}: ` +
      `${when.toFormat("cccc d 'de' LLLL 'a las' HH:mm")}.`

    try {
      await notifier.send({ to, body })
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.reminder.update({
          where: { id },
          data: { status: 'SENT', sentAt: now, attempts: { increment: 1 }, lastError: null },
        })
        await tx.notificationLog.create({
          data: { reminderId: id, appointmentId: appt.id, channel: notifier.channel, recipient: to, body },
        })
      })
      result.sent++
    } catch (err) {
      const attempts = reminder.attempts + 1
      const message = err instanceof Error ? err.message : String(err)
      if (attempts >= config.reminderMaxAttempts) {
        await prisma.reminder.update({ where: { id }, data: { status: 'FAILED', attempts, lastError: message } })
        result.failed++
      } else {
        await prisma.reminder.update({
          where: { id },
          data: { attempts, lastError: message, nextAttemptAt: new Date(now.getTime() + reminderBackoffMs(attempts)) },
        })
        result.retried++
      }
    }
  }
  return result
}

export const ACTIVE: AppointmentStatus[] = ['PENDING', 'CONFIRMED']

const slotKey = (agencyId: string, startsAt: Date) => `slot:${agencyId}:${startsAt.toISOString()}`
const vehicleKey = (vehicleId: string) => `vehicle:${vehicleId}`

export function isBookableTime(startsAt: Date, now: Date, config: Pick<Config, 'minBookingLeadMinutes' | 'maxBookingDays'>) {
  const min = now.getTime() + config.minBookingLeadMinutes * 60_000
  const max = now.getTime() + config.maxBookingDays * 24 * 3600_000
  return startsAt.getTime() >= min && startsAt.getTime() <= max
}

async function loadAgency(tx: Tx, agencyId: string): Promise<AgencyConfig> {
  const agency = await tx.agency.findUnique({ where: { id: agencyId }, include: { schedules: true } })
  if (!agency) throw notFound('Agencia')
  return agency
}

function resolveSlot(agency: AgencyConfig, startsAt: Date, now: Date, config: Config): Slot {
  const slot = findSlot(agency, startsAt)
  if (!slot) throw new AppError(422, 'INVALID_SLOT', 'La hora elegida no es una franja válida de la agencia')
  if (!isBookableTime(slot.startsAt, now, config)) {
    throw new AppError(422, 'INVALID_SLOT', 'La franja está fuera del periodo en que se puede agendar')
  }
  return slot
}

// llamar con el candado de la franja tomado
async function assertCapacity(tx: Tx, agencyId: string, slot: Slot, excludeId?: string) {
  const booked = await tx.appointment.count({
    where: { agencyId, startsAt: slot.startsAt, status: { in: ACTIVE }, ...(excludeId ? { id: { not: excludeId } } : {}) },
  })
  if (booked >= slot.capacity) throw new AppError(409, 'SLOT_FULL', 'La franja ya no tiene lugares disponibles')
}

// evita citas duplicadas del mismo vehículo (doble clic)
async function assertVehicleFree(tx: Tx, vehicleId: string, now: Date, excludeId?: string) {
  const other = await tx.appointment.count({
    where: { vehicleId, status: { in: ACTIVE }, startsAt: { gte: now }, ...(excludeId ? { id: { not: excludeId } } : {}) },
  })
  if (other > 0) throw new AppError(409, 'VEHICLE_BUSY', 'Este vehículo ya tiene una cita activa. Cancélala o reprográmala antes de agendar otra')
}

export function scopeFor(actor: Actor): Prisma.AppointmentWhereInput {
  if (actor.role === 'ADVISOR') {
    if (!actor.agencyId) throw new AppError(403, 'FORBIDDEN', 'El asesor no tiene agencia asignada')
    return { agencyId: actor.agencyId }
  }
  return { customerId: actor.id }
}

async function lockScoped(tx: Tx, id: string, actor: Actor) {
  await tx.$queryRaw`SELECT "id" FROM "Appointment" WHERE "id" = ${id} FOR UPDATE`
  const appt = await tx.appointment.findFirst({ where: { id, ...scopeFor(actor) } })
  if (!appt) throw notFound('Cita')  // 404 y no 403 para no revelar que existe
  return appt
}

export interface CreateInput {
  agencyId: string
  vehicleId: string
  serviceId: string
  startsAt: Date
  notes?: string | null
}

export async function createAppointment(deps: Deps, actor: Actor, input: CreateInput): Promise<string> {
  const now = clock(deps)
  return deps.prisma.$transaction(async (tx) => {
    const agency = await loadAgency(tx, input.agencyId)
    const slot = resolveSlot(agency, input.startsAt, now, deps.config)

    const vehicle = await tx.vehicle.findFirst({ where: { id: input.vehicleId, ownerId: actor.id } })
    if (!vehicle) throw notFound('Vehículo')
    const service = await tx.service.findFirst({ where: { id: input.serviceId, active: true } })
    if (!service) throw notFound('Servicio')

    // candado por franja: el segundo espera al COMMIT del primero y ya cuenta su cita
    await advisoryLocks(tx, [slotKey(agency.id, slot.startsAt), vehicleKey(vehicle.id)])
    await assertCapacity(tx, agency.id, slot)
    await assertVehicleFree(tx, vehicle.id, now)

    const appt = await tx.appointment.create({
      data: {
        agencyId: agency.id,
        customerId: actor.id,
        vehicleId: vehicle.id,
        serviceId: service.id,
        startsAt: slot.startsAt,
        notes: input.notes ?? null,
      },
    })
    await recordEvent(tx, { appointmentId: appt.id, type: 'CREATED', actor, toStatus: 'PENDING', toStartsAt: appt.startsAt })
    await scheduleReminder(tx, appt, now, deps.config)
    return appt.id
  }, TX_OPTIONS)
}

export async function confirmAppointment(deps: Deps, actor: Actor, id: string): Promise<void> {
  const now = clock(deps)
  await deps.prisma.$transaction(async (tx) => {
    const appt = await lockScoped(tx, id, actor)
    if (appt.status !== 'PENDING') throw new AppError(409, 'INVALID_TRANSITION', 'Solo se pueden confirmar citas pendientes')
    await tx.appointment.update({ where: { id }, data: { status: 'CONFIRMED' } })
    await markWorkshopPending(tx, id, now)
    await recordEvent(tx, { appointmentId: id, type: 'CONFIRMED', actor, fromStatus: 'PENDING', toStatus: 'CONFIRMED' })
  }, TX_OPTIONS)
}

export async function rescheduleAppointment(deps: Deps, actor: Actor, id: string, newStartsAt: Date, note?: string | null): Promise<void> {
  const now = clock(deps)
  await deps.prisma.$transaction(async (tx) => {
    const appt = await lockScoped(tx, id, actor)
    if (!ACTIVE.includes(appt.status)) throw new AppError(409, 'INVALID_TRANSITION', 'Solo se pueden reprogramar citas activas')

    const agency = await loadAgency(tx, appt.agencyId)
    const slot = resolveSlot(agency, newStartsAt, now, deps.config)
    if (slot.startsAt.getTime() === appt.startsAt.getTime()) {
      throw new AppError(409, 'NO_CHANGE', 'La cita ya está en esa franja')
    }

    await advisoryLocks(tx, [slotKey(agency.id, slot.startsAt)])
    await assertCapacity(tx, agency.id, slot, id)

    await tx.appointment.update({ where: { id }, data: { startsAt: slot.startsAt } })
    if (appt.status === 'CONFIRMED') await markWorkshopPending(tx, id, now)
    await cancelPendingReminders(tx, id)
    await scheduleReminder(tx, { id, startsAt: slot.startsAt }, now, deps.config)
    await recordEvent(tx, {
      appointmentId: id,
      type: 'RESCHEDULED',
      actor,
      fromStartsAt: appt.startsAt,
      toStartsAt: slot.startsAt,
      fromStatus: appt.status,
      toStatus: appt.status,
      note,
    })
  }, TX_OPTIONS)
}

export async function cancelAppointment(deps: Deps, actor: Actor, id: string, reason?: string | null): Promise<void> {
  const now = clock(deps)
  await deps.prisma.$transaction(async (tx) => {
    const appt = await lockScoped(tx, id, actor)
    if (!ACTIVE.includes(appt.status)) throw new AppError(409, 'INVALID_TRANSITION', 'La cita ya estaba cancelada')
    await tx.appointment.update({ where: { id }, data: { status: 'CANCELLED' } })
    if (appt.status === 'CONFIRMED') {
      await markWorkshopPending(tx, id, now)  // el taller ya tenía la orden
    } else {
      await tx.appointment.update({ where: { id }, data: { workshopStatus: 'NOT_REQUIRED', workshopNextAttemptAt: null } })
    }
    await cancelPendingReminders(tx, id)
    await recordEvent(tx, { appointmentId: id, type: 'CANCELLED', actor, fromStatus: appt.status, toStatus: 'CANCELLED', note: reason })
  }, TX_OPTIONS)
}

export async function retryWorkshopSync(deps: Deps, actor: Actor, id: string): Promise<void> {
  const now = clock(deps)
  await deps.prisma.$transaction(async (tx) => {
    const appt = await lockScoped(tx, id, actor)
    if (appt.workshopStatus !== 'FAILED') throw new AppError(409, 'INVALID_TRANSITION', 'Solo se reintentan sincronizaciones fallidas')
    await markWorkshopPending(tx, id, now)
  }, TX_OPTIONS)
}

export function buildDeps(config: Config, prisma?: PrismaClient): Deps {
  return {
    prisma: prisma ?? createPrisma(config.databaseUrl, { forceUtcOption: config.dbForceUtcOption, sslCa: config.dbSslCa ?? undefined }),
    config,
    workshop: new HttpWorkshopGateway(config),
    notifier: new SimulatedWhatsApp(config.reminderFailRate),
  }
}
