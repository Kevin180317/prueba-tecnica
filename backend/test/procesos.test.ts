import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  cancelAppointment,
  createAppointment,
  rescheduleAppointment,
  processReminders,
  confirmAppointment,
  HttpWorkshopGateway,
  WorkshopError,
  processWorkshopSync,
} from '../src/domain'
import {
  advisorKit,
  auth,
  createAgency,
  createService,
  customerKit,
  makeCtx,
  resetDb,
  slotAt,
  type Ctx,
  startTestServer,
} from './helpers'
import { buildWorkshopSim } from '../src/api'

describe('recordatorios', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx() // recordatorio 24 h antes, hasta 5 intentos
  })
  afterAll(() => ctx.close())
  beforeEach(async () => {
    await resetDb(ctx.prisma)
    ctx.notifier.sent = []
    ctx.notifier.failTimes = 0
    ctx.clock.reset()
  })

  const HOUR = 3600_000

  async function setup() {
    const agency = await createAgency(ctx.prisma, { capacity: 5 })
    const service = await createService(ctx.prisma, 'Cambio de aceite')
    const advisor = await advisorKit(ctx, agency.id)
    const customer = await customerKit(ctx)
    const startsAt = await slotAt(ctx.prisma, agency.id, 5, '10:00')
    const id = await createAppointment(ctx.deps, customer.actor, { agencyId: agency.id, vehicleId: customer.vehicle.id, serviceId: service.id, startsAt })
    return { agency, advisor, customer, startsAt, id }
  }

  describe('recordatorios (cola simulada)', () => {
    it('se programa 24 h antes de la cita y no sale antes de tiempo', async () => {
      const s = await setup()
      const r = await ctx.prisma.reminder.findFirstOrThrow({ where: { appointmentId: s.id } })
      expect(r.status).toBe('PENDING')
      expect(r.nextAttemptAt.getTime()).toBe(s.startsAt.getTime() - 24 * HOUR)

      expect((await processReminders(ctx.deps)).claimed).toBe(0)
      expect(ctx.notifier.sent).toHaveLength(0)
    })

    it('al llegar la hora se "envía" una sola vez y queda registrado en la bitácora', async () => {
      const s = await setup()
      ctx.clock.set(new Date(s.startsAt.getTime() - 23 * HOUR))

      expect(await processReminders(ctx.deps)).toMatchObject({ claimed: 1, sent: 1 })
      expect(ctx.notifier.sent).toHaveLength(1)
      expect(ctx.notifier.sent[0].to).toBe('+52 664 000 0000')
      expect(ctx.notifier.sent[0].body).toContain('Cambio de aceite')

      const logs = await ctx.prisma.notificationLog.findMany({ where: { appointmentId: s.id } })
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatchObject({ channel: 'FAKE', recipient: '+52 664 000 0000' })
      expect((await ctx.prisma.reminder.findFirstOrThrow({ where: { appointmentId: s.id } })).status).toBe('SENT')

      expect((await processReminders(ctx.deps)).claimed).toBe(0) // ya no vuelve a salir

      // el asesor de la agencia ve lo enviado; el cliente no ve la cola interna
      const advisor = await advisorKit(ctx, s.agency.id)
      const asAdvisor = await ctx.app.inject({ method: 'GET', url: `/api/advisor/appointments/${s.id}`, headers: auth(advisor.token) })
      expect(asAdvisor.json().notifications).toHaveLength(1)
      expect(asAdvisor.json().reminders[0]).toMatchObject({ status: 'SENT' })
      const asCustomer = await ctx.app.inject({ method: 'GET', url: `/api/appointments/${s.id}`, headers: auth(s.customer.token) })
      expect(asCustomer.json()).not.toHaveProperty('notifications')
    })

    it('varios workers en paralelo no envían el mismo recordatorio dos veces', async () => {
      const s = await setup()
      ctx.clock.set(new Date(s.startsAt.getTime() - 23 * HOUR))
      const runs = await Promise.all(Array.from({ length: 5 }, () => processReminders(ctx.deps)))
      expect(runs.reduce((n, r) => n + r.sent, 0)).toBe(1)
      expect(ctx.notifier.sent).toHaveLength(1)
      expect(await ctx.prisma.notificationLog.count({ where: { appointmentId: s.id } })).toBe(1)
    })

    it('si la cita ya está dentro de la ventana al agendarse, el recordatorio sale en el siguiente ciclo', async () => {
      const wide = await makeCtx({ REMINDER_LEAD_MINUTES: String(10 * 24 * 60) }) // 10 días de antelación
      try {
        const agency = await createAgency(wide.prisma)
        const service = await createService(wide.prisma)
        const c = await customerKit(wide)
        await createAppointment(wide.deps, c.actor, {
          agencyId: agency.id,
          vehicleId: c.vehicle.id,
          serviceId: service.id,
          startsAt: await slotAt(wide.prisma, agency.id, 3),
        })
        expect(await processReminders(wide.deps)).toMatchObject({ sent: 1 })
      } finally {
        await wide.close()
      }
    })

    it('reprogramar reemplaza el recordatorio: el viejo se cancela y el nuevo sale según la hora nueva', async () => {
      const s = await setup()
      const newSlot = await slotAt(ctx.prisma, s.agency.id, 8, '12:00')
      await rescheduleAppointment(ctx.deps, s.advisor.actor, s.id, newSlot)

      const all = await ctx.prisma.reminder.findMany({ where: { appointmentId: s.id }, orderBy: { createdAt: 'asc' } })
      expect(all.map((r) => r.status)).toEqual(['CANCELLED', 'PENDING'])
      expect(all[1].forStartsAt.getTime()).toBe(newSlot.getTime())

      ctx.clock.set(new Date(s.startsAt.getTime() - 23 * HOUR)) // la hora del recordatorio viejo
      expect((await processReminders(ctx.deps)).claimed).toBe(0)
      ctx.clock.set(new Date(newSlot.getTime() - 23 * HOUR))
      expect(await processReminders(ctx.deps)).toMatchObject({ sent: 1 })
    })

    it('una cita cancelada no recibe recordatorio', async () => {
      const s = await setup()
      await cancelAppointment(ctx.deps, s.advisor.actor, s.id, 'no asistirá')
      expect(await ctx.prisma.reminder.count({ where: { appointmentId: s.id, status: 'PENDING' } })).toBe(0)
      ctx.clock.set(new Date(s.startsAt.getTime() - 23 * HOUR))
      expect((await processReminders(ctx.deps)).sent).toBe(0)
      expect(ctx.notifier.sent).toHaveLength(0)
    })

    it('si el proveedor falla reintenta con backoff y no se pierde; al agotar intentos queda FAILED', async () => {
      const s = await setup()
      const t = s.startsAt.getTime() - 23 * HOUR
      ctx.clock.set(new Date(t))
      ctx.notifier.failTimes = 2

      expect(await processReminders(ctx.deps)).toMatchObject({ retried: 1 })
      expect((await processReminders(ctx.deps)).claimed).toBe(0) // espera el backoff
      ctx.clock.set(new Date(t + 5 * 60_000))
      expect(await processReminders(ctx.deps)).toMatchObject({ retried: 1 })
      ctx.clock.set(new Date(t + 30 * 60_000))
      expect(await processReminders(ctx.deps)).toMatchObject({ sent: 1 })
      expect(ctx.notifier.sent).toHaveLength(1)

      // ahora uno que nunca se puede enviar
      await resetDb(ctx.prisma)
      const s2 = await setup()
      ctx.notifier.failTimes = 99
      for (let i = 0; i < 6; i++) {
        ctx.clock.set(new Date(s2.startsAt.getTime() - 23 * HOUR + i * 30 * 60_000))
        await processReminders(ctx.deps)
      }
      expect(await ctx.prisma.reminder.findFirstOrThrow({ where: { appointmentId: s2.id } })).toMatchObject({ status: 'FAILED', attempts: 5 })
    })
  })
})

describe('taller', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx({ WORKSHOP_MAX_ATTEMPTS: '3' })
  })
  afterAll(() => ctx.close())
  beforeEach(async () => {
    await resetDb(ctx.prisma)
    ctx.workshop.orders.clear()
    ctx.workshop.calls = 0
    ctx.workshop.failures = []
    ctx.workshop.down = false
    ctx.workshop.onCall = undefined
    ctx.clock.reset()
  })

  async function setup(capacity = 5) {
    const agency = await createAgency(ctx.prisma, { capacity })
    const service = await createService(ctx.prisma)
    const advisor = await advisorKit(ctx, agency.id)
    const book = async (daysAhead = 3, time = '10:00') => {
      const c = await customerKit(ctx)
      const id = await createAppointment(ctx.deps, c.actor, {
        agencyId: agency.id,
        vehicleId: c.vehicle.id,
        serviceId: service.id,
        startsAt: await slotAt(ctx.prisma, agency.id, daysAhead, time),
      })
      return id
    }
    const row = (id: string) => ctx.prisma.appointment.findUniqueOrThrow({ where: { id } })
    const minutes = (m: number) => ctx.clock.set(new Date(Date.now() + m * 60_000))
    return { agency, advisor, book, row, minutes }
  }

  describe('tolerancia a un taller lento o caído', () => {
    it('confirmar responde de inmediato aunque el taller esté caído; la sincronización queda pendiente', async () => {
      const s = await setup()
      ctx.workshop.down = true
      const id = await s.book()

      const t0 = Date.now()
      const res = await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/confirm`, headers: auth(s.advisor.token) })
      expect(res.statusCode).toBe(200)
      expect(Date.now() - t0).toBeLessThan(2000)
      expect(res.json()).toMatchObject({ status: 'CONFIRMED', workshop: { status: 'PENDING' } })
      expect(ctx.workshop.calls).toBe(0) // la petición HTTP jamás habla con el taller
    })

    it('reintenta con backoff (no martilla al taller) y se sincroniza cuando se recupera', async () => {
      const s = await setup()
      const id = await s.book()
      await confirmAppointment(ctx.deps, s.advisor.actor, id)
      ctx.workshop.failures = ['down', 'down']

      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ claimed: 1, retried: 1, synced: 0 })
      const after1 = await s.row(id)
      expect(after1).toMatchObject({ workshopStatus: 'PENDING', workshopAttempts: 1 })
      expect(after1.workshopLastError).toMatch(/503/)
      expect(after1.workshopNextAttemptAt!.getTime()).toBeGreaterThan(Date.now()) // espera antes de reintentar

      expect((await processWorkshopSync(ctx.deps)).claimed).toBe(0) // todavía no toca
      expect(ctx.workshop.calls).toBe(1)

      s.minutes(10)
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ retried: 1 })
      s.minutes(20)
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ synced: 1 })

      expect(await s.row(id)).toMatchObject({ workshopStatus: 'SYNCED', workshopAttempts: 3, workshopLastError: null })
      expect(ctx.workshop.orders.get(id)).toMatchObject({ status: 'ACTIVE', appointmentId: id })
      const events = await ctx.prisma.appointmentEvent.findMany({ where: { appointmentId: id }, orderBy: { createdAt: 'asc' } })
      expect(events.map((e) => e.type)).toEqual(['CREATED', 'CONFIRMED', 'WORKSHOP_SYNCED'])
    })

    it('tras agotar los intentos queda FAILED y visible; el asesor puede reintentar a mano', async () => {
      const s = await setup()
      const id = await s.book()
      await confirmAppointment(ctx.deps, s.advisor.actor, id)
      ctx.workshop.down = true

      for (let i = 1; i <= 3; i++) {
        s.minutes(i * 30)
        await processWorkshopSync(ctx.deps)
      }
      expect(await s.row(id)).toMatchObject({ workshopStatus: 'FAILED', workshopAttempts: 3 })
      expect(await ctx.prisma.appointmentEvent.count({ where: { appointmentId: id, type: 'WORKSHOP_FAILED' } })).toBe(1)
      // la cita en sí sigue confirmada: la falla del taller nunca la tumba
      expect((await s.row(id)).status).toBe('CONFIRMED')
      // FAILED ya no se reintenta solo
      s.minutes(500)
      expect((await processWorkshopSync(ctx.deps)).claimed).toBe(0)

      ctx.workshop.down = false
      const retry = await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/workshop/retry`, headers: auth(s.advisor.token) })
      expect(retry.json().workshop.status).toBe('PENDING')
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ synced: 1 })
      expect((await s.row(id)).workshopStatus).toBe('SYNCED')
      // reintentar algo que no está fallido no tiene sentido
      const again = await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/workshop/retry`, headers: auth(s.advisor.token) })
      expect(again.statusCode).toBe(409)
    })

    it('un error 4xx del taller no se reintenta (no tiene arreglo reintentando)', async () => {
      const s = await setup()
      const id = await s.book()
      await confirmAppointment(ctx.deps, s.advisor.actor, id)
      ctx.workshop.failures = ['client_error']
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ failed: 1 })
      expect(await s.row(id)).toMatchObject({ workshopStatus: 'FAILED', workshopAttempts: 1 })
    })

    it('si el taller aplicó la orden pero la respuesta se perdió (timeout), el reintento no duplica la orden', async () => {
      const s = await setup()
      const id = await s.book()
      await confirmAppointment(ctx.deps, s.advisor.actor, id)
      ctx.workshop.failures = ['timeout_but_applied']

      await processWorkshopSync(ctx.deps)
      expect(ctx.workshop.orders.size).toBe(1) // ya existía aunque nosotros no lo supimos
      s.minutes(10)
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ synced: 1 })
      expect(ctx.workshop.orders.size).toBe(1) // misma referencia (id de la cita): idempotente
      expect(ctx.workshop.calls).toBe(2)
    })

    it('si la cita cambia mientras se habla con el taller, no se marca sincronizada con datos viejos', async () => {
      const s = await setup()
      const id = await s.book(3, '10:00')
      await confirmAppointment(ctx.deps, s.advisor.actor, id)
      const newSlot = await slotAt(ctx.prisma, s.agency.id, 4, '13:00')
      ctx.workshop.onCall = async () => {
        ctx.workshop.onCall = undefined
        await rescheduleAppointment(ctx.deps, s.advisor.actor, id, newSlot) // el asesor reprograma "en vuelo"
      }

      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ superseded: 1, synced: 0 })
      expect((await s.row(id)).workshopStatus).toBe('PENDING') // sigue pendiente con la versión nueva
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ synced: 1 })
      expect(ctx.workshop.orders.get(id)!.startsAt).toBe(newSlot.toISOString()) // el taller quedó con la hora nueva
    })

    it('cancelar una cita confirmada se propaga al taller; cancelar una pendiente no lo toca', async () => {
      const s = await setup()
      const confirmed = await s.book(3, '09:00')
      const pending = await s.book(3, '11:00')
      await confirmAppointment(ctx.deps, s.advisor.actor, confirmed)
      await processWorkshopSync(ctx.deps)
      expect(ctx.workshop.orders.get(confirmed)!.status).toBe('ACTIVE')

      await cancelAppointment(ctx.deps, s.advisor.actor, confirmed, 'x')
      await cancelAppointment(ctx.deps, s.advisor.actor, pending, 'y')
      expect(await processWorkshopSync(ctx.deps)).toMatchObject({ claimed: 1, synced: 1 })
      expect(ctx.workshop.orders.get(confirmed)!.status).toBe('CANCELLED')
      expect(ctx.workshop.orders.has(pending)).toBe(false)
      expect((await s.row(pending)).workshopStatus).toBe('NOT_REQUIRED')
    })

    it('dos workers corriendo a la vez no envían la misma cita dos veces', async () => {
      const s = await setup(10)
      const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => s.book(3, `${8 + i}:00`.padStart(5, '0'))))
      for (const id of ids) await confirmAppointment(ctx.deps, s.advisor.actor, id)

      const [a, b] = await Promise.all([processWorkshopSync(ctx.deps, 10), processWorkshopSync(ctx.deps, 10)])
      expect(a.claimed + b.claimed).toBe(6)
      expect(ctx.workshop.calls).toBe(6)
      expect(a.synced + b.synced).toBe(6)
    })
  })

  describe('cliente HTTP del taller contra el simulador real', () => {
    const payload = {
      appointmentId: 'abc12345-xxxx',
      status: 'ACTIVE' as const,
      startsAt: new Date().toISOString(),
      agency: { id: 'a', name: 'A' },
      vehicle: { vin: null, plates: 'ABC123', make: 'VW', model: 'Jetta', year: 2020 },
      service: 'Aceite',
      customer: { name: 'X', phone: null },
    }

    it('corta por timeout cuando el taller tarda de más, y el reintento no duplica la orden', async () => {
      const sim = await startTestServer(buildWorkshopSim({ failRate: 0, slowRate: 1, slowMs: 1500, baseLatencyMs: 0 }))
      const url = sim.url
      try {
        const gw = new HttpWorkshopGateway({ workshopUrl: url, workshopTimeoutMs: 200 })
        const t0 = Date.now()
        const err = await gw.upsertOrder(payload.appointmentId, payload).catch((e) => e)
        expect(Date.now() - t0).toBeLessThan(1000) // no esperó los 1500 ms
        expect(err).toBeInstanceOf(WorkshopError)
        expect(err).toMatchObject({ retriable: true })
        expect(err.message).toMatch(/Timeout/)

        await sim.inject({ method: 'POST', url: '/chaos', payload: { slowRate: 0 } })
        const ok = await new HttpWorkshopGateway({ workshopUrl: url, workshopTimeoutMs: 2000 }).upsertOrder(payload.appointmentId, payload)
        expect(ok.orderRef).toBe('OT-ABC12345')
        const orders = (await sim.inject({ method: 'GET', url: '/orders' })).json()
        expect(orders).toHaveLength(1) // una sola orden aunque llegó dos veces
        expect(orders[0].version).toBe(2)
      } finally {
        await sim.close()
      }
    })

    it('clasifica 503 como reintentable y la ausencia de servicio como "sin conexión"', async () => {
      const sim = await startTestServer(buildWorkshopSim({ failRate: 1, slowRate: 0, baseLatencyMs: 0 }))
      const url = sim.url
      const gw = new HttpWorkshopGateway({ workshopUrl: url, workshopTimeoutMs: 500 })
      await expect(gw.upsertOrder('r', payload)).rejects.toMatchObject({ retriable: true, message: expect.stringContaining('503') })
      await sim.close()
      await expect(gw.upsertOrder('r', payload)).rejects.toMatchObject({ retriable: true, message: expect.stringContaining('conexión') })
    })
  })
})
