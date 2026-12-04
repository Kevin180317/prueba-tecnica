import { describe, expect, it, afterAll, beforeAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  dayRangeUtc,
  findSlot,
  slotsForDate,
  type AgencyConfig,
  createAppointment,
  rescheduleAppointment,
  AppError,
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
} from './helpers'

describe('franjas', () => {
  const weekdays = (cap: number, opens = '09:00', closes = '18:00') =>
    [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: opens, closesAt: closes, capacity: cap }))

  const tijuana: AgencyConfig = { id: 'a', timezone: 'America/Tijuana', slotMinutes: 60, schedules: weekdays(2) }
  const gdl: AgencyConfig = { id: 'b', timezone: 'America/Mexico_City', slotMinutes: 30, schedules: weekdays(3, '08:00', '17:00') }

  describe('franjas por agencia', () => {
    it('genera franjas con la capacidad del día y respeta la zona horaria de la agencia', () => {
      const slots = slotsForDate(tijuana, '2026-12-07') // lunes
      expect(slots).toHaveLength(9) // 09-10 ... 17-18
      expect(slots[0].localTime).toBe('09:00')
      expect(slots[0].capacity).toBe(2)
      expect(slots[0].startsAt.toISOString()).toBe('2026-12-07T17:00:00.000Z') // UTC-8 en invierno
      expect(slots.at(-1)!.localTime).toBe('17:00')
    })

    it('cada agencia tiene su propia duración de franja', () => {
      expect(slotsForDate(gdl, '2026-12-07')).toHaveLength(18) // 09 h en bloques de 30 min
    })

    it('no hay franjas en días sin horario', () => {
      expect(slotsForDate(tijuana, '2026-12-06')).toEqual([]) // domingo
    })

    it('un día con cambio de horario sigue dando franjas locales correctas (DST de Tijuana, 8-mar-2026)', () => {
      const sundayIsClosed = { ...tijuana, schedules: [{ weekday: 7, opensAt: '09:00', closesAt: '12:00', capacity: 1 }] }
      const slots = slotsForDate(sundayIsClosed, '2026-03-08')
      expect(slots.map((s) => s.localTime)).toEqual(['09:00', '10:00', '11:00'])
      expect(slots[0].startsAt.toISOString()).toBe('2026-03-08T16:00:00.000Z') // ya en UTC-7
    })

    it('solo reconoce horas que coinciden exactamente con una franja', () => {
      const valid = new Date('2026-12-07T18:00:00.000Z') // 10:00 en Tijuana
      expect(findSlot(tijuana, valid)?.localTime).toBe('10:00')
      expect(findSlot(tijuana, new Date('2026-12-07T18:30:00.000Z'))).toBeNull() // desalineada
      expect(findSlot(tijuana, new Date('2026-12-07T05:00:00.000Z'))).toBeNull() // 21:00 del domingo
    })

    it('el rango de un día se calcula en la zona de la agencia', () => {
      const r = dayRangeUtc('America/Tijuana', '2026-12-07')!
      expect(r.from.toISOString()).toBe('2026-12-07T08:00:00.000Z')
      expect(r.to.toISOString()).toBe('2026-12-08T08:00:00.000Z')
    })
  })
})

describe('sobreventa', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx()
  })
  afterAll(() => ctx.close())
  beforeEach(() => resetDb(ctx.prisma))

  const activeCount = (agencyId: string, startsAt: Date) =>
    ctx.prisma.appointment.count({ where: { agencyId, startsAt, status: { in: ['PENDING', 'CONFIRMED'] } } })

  describe('no sobreventa', () => {
    it('con 20 clientes reservando a la vez una franja de capacidad 2, exactamente 2 lo logran (vía HTTP)', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 2 })
      const service = await createService(ctx.prisma)
      const startsAt = await slotAt(ctx.prisma, agency.id)
      const customers = await Promise.all(Array.from({ length: 20 }, () => customerKit(ctx)))

      const responses = await Promise.all(
        customers.map((c) =>
          ctx.app.inject({
            method: 'POST',
            url: '/api/appointments',
            headers: auth(c.token),
            payload: { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt: startsAt.toISOString() },
          }),
        ),
      )

      const ok = responses.filter((r) => r.statusCode === 201)
      const full = responses.filter((r) => r.statusCode === 409)
      expect(ok).toHaveLength(2)
      expect(full).toHaveLength(18)
      expect(new Set(full.map((r) => r.json().error))).toEqual(new Set(['SLOT_FULL']))
      expect(await activeCount(agency.id, startsAt)).toBe(2) // y la base lo confirma
    })

    it('con capacidad 1 y 40 intentos simultáneos solo uno gana (vía servicio)', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 1 })
      const service = await createService(ctx.prisma)
      const startsAt = await slotAt(ctx.prisma, agency.id)
      const customers = await Promise.all(Array.from({ length: 40 }, () => customerKit(ctx)))

      const results = await Promise.allSettled(
        customers.map((c) => createAppointment(ctx.deps, c.actor, { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt })),
      )

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      for (const r of results.filter((r) => r.status === 'rejected')) {
        expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'SLOT_FULL' })
      }
      expect(await activeCount(agency.id, startsAt)).toBe(1)
    })

    it('franjas distintas no se estorban: cada una se llena hasta su capacidad', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 2 })
      const service = await createService(ctx.prisma)
      const slots = [await slotAt(ctx.prisma, agency.id, 3, '09:00'), await slotAt(ctx.prisma, agency.id, 3, '10:00')]
      const customers = await Promise.all(Array.from({ length: 12 }, () => customerKit(ctx)))

      await Promise.allSettled(
        customers.map((c, i) =>
          createAppointment(ctx.deps, c.actor, { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt: slots[i % 2] }),
        ),
      )
      expect(await activeCount(agency.id, slots[0])).toBe(2)
      expect(await activeCount(agency.id, slots[1])).toBe(2)
    })

    it('la capacidad es por agencia: la misma hora en otra agencia tiene sus propios lugares', async () => {
      const a = await createAgency(ctx.prisma, { capacity: 1 })
      const b = await createAgency(ctx.prisma, { capacity: 1 })
      const service = await createService(ctx.prisma)
      const [c1, c2] = await Promise.all([customerKit(ctx), customerKit(ctx)])
      const startsAt = await slotAt(ctx.prisma, a.id) // ambas agencias comparten zona horaria en la prueba
      await createAppointment(ctx.deps, c1.actor, { agencyId: a.id, vehicleId: c1.vehicle.id, serviceId: service.id, startsAt })
      await expect(
        createAppointment(ctx.deps, c2.actor, { agencyId: b.id, vehicleId: c2.vehicle.id, serviceId: service.id, startsAt }),
      ).resolves.toBeTruthy()
    })

    it('cancelar libera el lugar', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 1 })
      const service = await createService(ctx.prisma)
      const advisor = await advisorKit(ctx, agency.id)
      const [c1, c2] = await Promise.all([customerKit(ctx), customerKit(ctx)])
      const startsAt = await slotAt(ctx.prisma, agency.id)

      const id = await createAppointment(ctx.deps, c1.actor, { agencyId: agency.id, vehicleId: c1.vehicle.id, serviceId: service.id, startsAt })
      const input = { agencyId: agency.id, vehicleId: c2.vehicle.id, serviceId: service.id, startsAt }
      await expect(createAppointment(ctx.deps, c2.actor, input)).rejects.toMatchObject({ code: 'SLOT_FULL' })

      const res = await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/cancel`, headers: auth(advisor.token), payload: {} })
      expect(res.statusCode).toBe(200)
      await expect(createAppointment(ctx.deps, c2.actor, input)).resolves.toBeTruthy()
    })

    it('un doble clic del mismo cliente (misma petición 6 veces a la vez) crea una sola cita', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 5 })
      const service = await createService(ctx.prisma)
      const c = await customerKit(ctx)
      const startsAt = await slotAt(ctx.prisma, agency.id)

      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () => createAppointment(ctx.deps, c.actor, { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt })),
      )
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(await ctx.prisma.appointment.count({ where: { vehicleId: c.vehicle.id } })).toBe(1)
      for (const r of results.filter((r) => r.status === 'rejected')) {
        expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'VEHICLE_BUSY' })
      }
    })

    describe('reprogramación', () => {
      it('dos citas que se reprograman a la vez a una franja con un solo lugar: solo una entra', async () => {
        const agency = await createAgency(ctx.prisma, { capacity: 1 })
        const service = await createService(ctx.prisma)
        const advisor = await advisorKit(ctx, agency.id)
        const [c1, c2] = await Promise.all([customerKit(ctx), customerKit(ctx)])
        const [s1, s2, target] = [
          await slotAt(ctx.prisma, agency.id, 3, '09:00'),
          await slotAt(ctx.prisma, agency.id, 3, '11:00'),
          await slotAt(ctx.prisma, agency.id, 4, '10:00'),
        ]
        const a1 = await createAppointment(ctx.deps, c1.actor, { agencyId: agency.id, vehicleId: c1.vehicle.id, serviceId: service.id, startsAt: s1 })
        const a2 = await createAppointment(ctx.deps, c2.actor, { agencyId: agency.id, vehicleId: c2.vehicle.id, serviceId: service.id, startsAt: s2 })

        const results = await Promise.allSettled([
          rescheduleAppointment(ctx.deps, advisor.actor, a1, target),
          rescheduleAppointment(ctx.deps, advisor.actor, a2, target),
        ])
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
        expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'SLOT_FULL' })
        expect(await activeCount(agency.id, target)).toBe(1)
      })

      it('rechaza reprogramar a una franja llena, a la misma franja o a una hora que no es franja', async () => {
        const agency = await createAgency(ctx.prisma, { capacity: 1 })
        const service = await createService(ctx.prisma)
        const advisor = await advisorKit(ctx, agency.id)
        const [c1, c2] = await Promise.all([customerKit(ctx), customerKit(ctx)])
        const [s1, s2] = [await slotAt(ctx.prisma, agency.id, 3, '09:00'), await slotAt(ctx.prisma, agency.id, 3, '11:00')]
        const a1 = await createAppointment(ctx.deps, c1.actor, { agencyId: agency.id, vehicleId: c1.vehicle.id, serviceId: service.id, startsAt: s1 })
        await createAppointment(ctx.deps, c2.actor, { agencyId: agency.id, vehicleId: c2.vehicle.id, serviceId: service.id, startsAt: s2 })

        await expect(rescheduleAppointment(ctx.deps, advisor.actor, a1, s2)).rejects.toMatchObject({ code: 'SLOT_FULL' })
        await expect(rescheduleAppointment(ctx.deps, advisor.actor, a1, s1)).rejects.toMatchObject({ code: 'NO_CHANGE' })
        await expect(rescheduleAppointment(ctx.deps, advisor.actor, a1, new Date(s1.getTime() + 15 * 60_000))).rejects.toMatchObject({ code: 'INVALID_SLOT' })
      })

      it('una cita no compite consigo misma: moverse a otra franja libre funciona y libera la anterior', async () => {
        const agency = await createAgency(ctx.prisma, { capacity: 1 })
        const service = await createService(ctx.prisma)
        const advisor = await advisorKit(ctx, agency.id)
        const c = await customerKit(ctx)
        const [from, to] = [await slotAt(ctx.prisma, agency.id, 3, '09:00'), await slotAt(ctx.prisma, agency.id, 3, '10:00')]
        const id = await createAppointment(ctx.deps, c.actor, { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt: from })
        await rescheduleAppointment(ctx.deps, advisor.actor, id, to)
        expect(await activeCount(agency.id, from)).toBe(0)
        expect(await activeCount(agency.id, to)).toBe(1)
      })
    })

    describe('franjas inválidas', () => {
      it('no deja agendar en el pasado, con menos antelación de la mínima, fuera de horario ni a horas sueltas', async () => {
        const agency = await createAgency(ctx.prisma, { capacity: 2 })
        const service = await createService(ctx.prisma)
        const c = await customerKit(ctx)
        const base = { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id }

        const past = await slotAt(ctx.prisma, agency.id, -2)
        const tooFar = await slotAt(ctx.prisma, agency.id, 120)
        const night = await slotAt(ctx.prisma, agency.id, 3, '10:00').then((d) => new Date(d.getTime() + 12 * 3600_000)) // 22:00
        const offGrid = await slotAt(ctx.prisma, agency.id, 3, '10:00').then((d) => new Date(d.getTime() + 20 * 60_000))

        for (const startsAt of [past, tooFar, night, offGrid]) {
          const err = await createAppointment(ctx.deps, c.actor, { ...base, startsAt }).catch((e) => e)
          expect(err).toBeInstanceOf(AppError)
          expect(err.code).toBe('INVALID_SLOT')
        }
        expect(await ctx.prisma.appointment.count()).toBe(0)
      })
    })
  })
})

describe('aislamiento', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx()
  })
  afterAll(() => ctx.close())
  beforeEach(() => resetDb(ctx.prisma))

  async function world() {
    const [agencyA, agencyB] = [await createAgency(ctx.prisma, { capacity: 3 }), await createAgency(ctx.prisma, { capacity: 3 })]
    const service = await createService(ctx.prisma)
    const [advisorA, advisorB] = [await advisorKit(ctx, agencyA.id), await advisorKit(ctx, agencyB.id)]
    const [custA, custB] = [await customerKit(ctx), await customerKit(ctx)]
    const startsAt = await slotAt(ctx.prisma, agencyA.id, 3, '10:00') // misma hora en ambas agencias (misma zona)
    const apptA = await createAppointment(ctx.deps, custA.actor, { agencyId: agencyA.id, vehicleId: custA.vehicle.id, serviceId: service.id, startsAt })
    const apptB = await createAppointment(ctx.deps, custB.actor, { agencyId: agencyB.id, vehicleId: custB.vehicle.id, serviceId: service.id, startsAt })
    return { agencyA, agencyB, service, advisorA, advisorB, custA, custB, apptA, apptB, startsAt }
  }

  const post = (token: string, url: string, payload: object = {}) => ctx.app.inject({ method: 'POST', url, headers: auth(token), payload })
  const get = (token: string, url: string) => ctx.app.inject({ method: 'GET', url, headers: auth(token) })

  describe('aislamiento entre agencias', () => {
    it('el asesor solo ve las citas de su agencia (con y sin filtro de fecha)', async () => {
      const w = await world()
      const mine = await get(w.advisorA.token, '/api/advisor/appointments')
      expect(mine.statusCode).toBe(200)
      expect(mine.json().map((a: { id: string }) => a.id)).toEqual([w.apptA])

      const day = w.startsAt.toISOString().slice(0, 10)
      const byDate = await get(w.advisorB.token, `/api/advisor/appointments?date=${day}`)
      expect(byDate.json().map((a: { id: string }) => a.id)).toEqual([w.apptB])
    })

    it('el asesor no puede leer una cita de otra agencia: 404, igual que si no existiera', async () => {
      const w = await world()
      const foreign = await get(w.advisorA.token, `/api/advisor/appointments/${w.apptB}`)
      const missing = await get(w.advisorA.token, `/api/advisor/appointments/${randomUUID()}`) // id válido que no existe
      expect(foreign.statusCode).toBe(404)
      expect(foreign.json()).toEqual(missing.json()) // no se filtra ni que existe
    })

    it('el asesor no puede confirmar, reprogramar, cancelar ni reintentar citas de otra agencia', async () => {
      const w = await world()
      const other = await slotAt(ctx.prisma, w.agencyB.id, 4, '11:00')
      const attempts = [
        post(w.advisorA.token, `/api/advisor/appointments/${w.apptB}/confirm`),
        post(w.advisorA.token, `/api/advisor/appointments/${w.apptB}/reschedule`, { startsAt: other.toISOString() }),
        post(w.advisorA.token, `/api/advisor/appointments/${w.apptB}/cancel`, { reason: 'intruso' }),
        post(w.advisorA.token, `/api/advisor/appointments/${w.apptB}/workshop/retry`),
      ]
      for (const res of await Promise.all(attempts)) expect(res.statusCode).toBe(404)

      // la cita ajena quedó intacta y sin eventos nuevos
      const row = await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: w.apptB } })
      expect(row.status).toBe('PENDING')
      expect(row.startsAt.getTime()).toBe(w.startsAt.getTime())
      expect(await ctx.prisma.appointmentEvent.count({ where: { appointmentId: w.apptB } })).toBe(1) // solo CREATED
    })

    it('un asesor sí opera sobre las citas de su propia agencia', async () => {
      const w = await world()
      const res = await post(w.advisorA.token, `/api/advisor/appointments/${w.apptA}/confirm`)
      expect(res.statusCode).toBe(200)
      expect(res.json().status).toBe('CONFIRMED')
    })

    it('la disponibilidad solo cuenta las citas de la agencia consultada', async () => {
      const w = await world()
      const day = w.startsAt.toISOString().slice(0, 10)
      const res = await get(w.custA.token, `/api/agencies/${w.agencyA.id}/availability?date=${day}`)
      const slot = res.json().slots.find((s: { startsAt: string }) => s.startsAt === w.startsAt.toISOString())
      expect(slot).toMatchObject({ capacity: 3, booked: 1, available: 2 })
    })
  })

  describe('aislamiento entre clientes y entre roles', () => {
    it('un cliente no ve ni cancela citas de otro cliente', async () => {
      const w = await world()
      const mine = await get(w.custA.token, '/api/appointments/mine')
      expect(mine.json().map((a: { id: string }) => a.id)).toEqual([w.apptA])

      expect((await get(w.custA.token, `/api/appointments/${w.apptB}`)).statusCode).toBe(404)
      expect((await post(w.custA.token, `/api/appointments/${w.apptB}/cancel`)).statusCode).toBe(404)
      expect((await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: w.apptB } })).status).toBe('PENDING')
    })

    it('un cliente no puede agendar con el vehículo de otro', async () => {
      const w = await world()
      const startsAt = await slotAt(ctx.prisma, w.agencyA.id, 5, '12:00')
      const res = await post(w.custA.token, '/api/appointments', {
        agencyId: w.agencyA.id,
        vehicleId: w.custB.vehicle.id,
        serviceId: w.service.id,
        startsAt: startsAt.toISOString(),
      })
      expect(res.statusCode).toBe(404)
    })

    it('los endpoints de asesor rechazan a clientes (403) y los de cliente a asesores (403)', async () => {
      const w = await world()
      expect((await get(w.custA.token, '/api/advisor/appointments')).statusCode).toBe(403)
      expect((await post(w.custA.token, `/api/advisor/appointments/${w.apptA}/confirm`)).statusCode).toBe(403)
      expect((await get(w.advisorA.token, '/api/appointments/mine')).statusCode).toBe(403)
      expect((await get(w.advisorA.token, '/api/vehicles')).statusCode).toBe(403)
    })

    it('sin token o con token adulterado: 401', async () => {
      const w = await world()
      expect((await ctx.app.inject({ method: 'GET', url: '/api/advisor/appointments' })).statusCode).toBe(401)
      const forged = w.advisorA.token.slice(0, -4) + 'AAAA'
      expect((await get(forged, '/api/advisor/appointments')).statusCode).toBe(401)
    })

    it('el cliente no ve el estado interno de la integración con el taller', async () => {
      const w = await world()
      await post(w.advisorA.token, `/api/advisor/appointments/${w.apptA}/confirm`)
      const res = await get(w.custA.token, `/api/appointments/${w.apptA}`)
      expect(res.json()).not.toHaveProperty('workshop')
      expect(res.json()).not.toHaveProperty('customer')
    })
  })
})

describe('historial', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx()
  })
  afterAll(() => ctx.close())
  beforeEach(() => resetDb(ctx.prisma))

  describe('flujo de la cita e historial de cambios', () => {
    it('registra quién, qué y cuándo en cada paso: crear → confirmar → reprogramar → cancelar', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 2 })
      const service = await createService(ctx.prisma)
      const advisor = await advisorKit(ctx, agency.id)
      const customer = await customerKit(ctx)
      const [s1, s2] = [await slotAt(ctx.prisma, agency.id, 3, '09:00'), await slotAt(ctx.prisma, agency.id, 4, '15:00')]

      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/appointments',
        headers: auth(customer.token),
        payload: { agencyId: agency.id, vehicleId: customer.vehicle.id, serviceId: service.id, startsAt: s1.toISOString() },
      })
      expect(created.statusCode).toBe(201)
      const id = created.json().id
      expect(created.json().status).toBe('PENDING')

      const a = auth(advisor.token)
      const confirm = await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/confirm`, headers: a })
      expect(confirm.json().status).toBe('CONFIRMED')
      // confirmar dos veces no es válido
      expect((await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/confirm`, headers: a })).statusCode).toBe(409)

      const moved = await ctx.app.inject({
        method: 'POST',
        url: `/api/advisor/appointments/${id}/reschedule`,
        headers: a,
        payload: { startsAt: s2.toISOString(), note: 'El cliente pidió la tarde' },
      })
      expect(moved.statusCode).toBe(200)
      expect(moved.json().startsAt).toBe(s2.toISOString())

      const cancelled = await ctx.app.inject({
        method: 'POST',
        url: `/api/advisor/appointments/${id}/cancel`,
        headers: a,
        payload: { reason: 'Ya no puede asistir' },
      })
      expect(cancelled.json().status).toBe('CANCELLED')
      // una cita cancelada ya no se puede mover ni volver a cancelar
      expect((await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/cancel`, headers: a, payload: {} })).statusCode).toBe(409)
      expect((await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id}/reschedule`, headers: a, payload: { startsAt: s1.toISOString() } })).statusCode).toBe(409)

      const detail = await ctx.app.inject({ method: 'GET', url: `/api/advisor/appointments/${id}`, headers: a })
      const events = detail.json().events as Array<Record<string, unknown>>
      expect(events.map((e) => e.type)).toEqual(['CREATED', 'CONFIRMED', 'RESCHEDULED', 'CANCELLED'])
      expect(events[0]).toMatchObject({ actorRole: 'CUSTOMER', actorName: customer.user.name, toStatus: 'PENDING' })
      expect(events[1]).toMatchObject({ actorRole: 'ADVISOR', actorName: advisor.user.name, fromStatus: 'PENDING', toStatus: 'CONFIRMED' })
      expect(events[2]).toMatchObject({ fromStartsAt: s1.toISOString(), toStartsAt: s2.toISOString(), note: 'El cliente pidió la tarde' })
      expect(events[3]).toMatchObject({ fromStatus: 'CONFIRMED', toStatus: 'CANCELLED', note: 'Ya no puede asistir' })
    })

    it('un cambio rechazado no deja rastro en el historial', async () => {
      const agency = await createAgency(ctx.prisma, { capacity: 1 })
      const service = await createService(ctx.prisma)
      const advisor = await advisorKit(ctx, agency.id)
      const [c1, c2] = await Promise.all([customerKit(ctx), customerKit(ctx)])
      const [s1, s2] = [await slotAt(ctx.prisma, agency.id, 3, '09:00'), await slotAt(ctx.prisma, agency.id, 3, '10:00')]
      const book = (c: typeof c1, startsAt: Date) =>
        ctx.app.inject({
          method: 'POST',
          url: '/api/appointments',
          headers: auth(c.token),
          payload: { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt: startsAt.toISOString() },
        })
      const id1 = (await book(c1, s1)).json().id
      await book(c2, s2)

      const res = await ctx.app.inject({ method: 'POST', url: `/api/advisor/appointments/${id1}/reschedule`, headers: auth(advisor.token), payload: { startsAt: s2.toISOString() } })
      expect(res.statusCode).toBe(409)
      expect(res.json().error).toBe('SLOT_FULL')
      expect(await ctx.prisma.appointmentEvent.count({ where: { appointmentId: id1 } })).toBe(1)
      expect((await ctx.prisma.appointment.findUniqueOrThrow({ where: { id: id1 } })).startsAt.getTime()).toBe(s1.getTime())
    })

    it('el cliente puede cancelar su propia cita y queda en el historial como cliente', async () => {
      const agency = await createAgency(ctx.prisma)
      const service = await createService(ctx.prisma)
      const customer = await customerKit(ctx)
      const startsAt = await slotAt(ctx.prisma, agency.id)
      const id = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/appointments',
          headers: auth(customer.token),
          payload: { agencyId: agency.id, vehicleId: customer.vehicle.id, serviceId: service.id, startsAt: startsAt.toISOString() },
        })
      ).json().id
      const res = await ctx.app.inject({ method: 'POST', url: `/api/appointments/${id}/cancel`, headers: auth(customer.token), payload: { reason: 'Cambio de planes' } })
      expect(res.statusCode).toBe(200)
      const last = (await ctx.prisma.appointmentEvent.findMany({ where: { appointmentId: id }, orderBy: { createdAt: 'desc' } }))[0]
      expect(last).toMatchObject({ type: 'CANCELLED', actorRole: 'CUSTOMER', note: 'Cambio de planes' })
    })

    it('valida vehículos: VIN o placas obligatorios, formato y duplicados', async () => {
      const customer = await customerKit(ctx)
      const other = await customerKit(ctx)
      const post = (token: string, payload: object) => ctx.app.inject({ method: 'POST', url: '/api/vehicles', headers: auth(token), payload })

      expect((await post(customer.token, { make: 'Kia', model: 'Rio' })).statusCode).toBe(400)
      expect((await post(customer.token, { make: 'Kia', model: 'Rio', vin: 'ABC' })).statusCode).toBe(400)
      expect((await post(customer.token, { make: 'Kia', model: 'Rio', vin: '1HGCM82633A00435I' })).statusCode).toBe(400) // contiene I
      const ok = await post(customer.token, { make: 'Kia', model: 'Rio', plates: 'abc-123-d' })
      expect(ok.statusCode).toBe(201)
      expect(ok.json().plates).toBe('ABC123D') // normalizadas
      const dup = await post(other.token, { make: 'Kia', model: 'Rio', plates: 'ABC 123 D' })
      expect(dup.statusCode).toBe(409)
      expect(dup.json().error).toBe('VEHICLE_DUPLICATE')
    })
  })
})
