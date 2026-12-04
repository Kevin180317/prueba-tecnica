import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  PASSWORD,
  auth,
  customerKit,
  login,
  makeCtx,
  resetDb,
  sessionToken,
  type Ctx,
  advisorKit,
  createAgency,
  createService,
  slotAt,
  startTestServer,
} from './helpers'
import { loadConfig } from '../src/config'
import { buildWorkshopSim } from '../src/api'
import { createAppointment } from '../src/domain'

describe('sesión', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx()
  })
  afterAll(() => ctx.close())
  beforeEach(() => resetDb(ctx.prisma))

  describe('sesión en cookie httpOnly', () => {
    it('el login pone la cookie httpOnly y no devuelve el token en el cuerpo', async () => {
      const { user } = await customerKit(ctx)
      const res = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: user.email, password: PASSWORD } })
      expect(res.statusCode).toBe(200)
      expect(res.json()).not.toHaveProperty('token')
      expect(res.json().user).toMatchObject({ email: user.email, role: 'CUSTOMER' })
      const cookie = res.headers.get('set-cookie') ?? ''
      expect(cookie).toMatch(/^citas_session=/)
      expect(cookie).toMatch(/HttpOnly/i)
      expect(cookie).toMatch(/SameSite=Lax/i)
      expect(cookie).toMatch(/Max-Age=43200/) // 12h, igual que la expiración del JWT
    })

    it('el registro también inicia sesión con la cookie', async () => {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { name: 'Nuevo Cliente', email: 'nuevo@test.com', password: 'Clave1234' },
      })
      expect(res.statusCode).toBe(201)
      const me = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: auth(sessionToken(res)) })
      expect(me.json()).toMatchObject({ email: 'nuevo@test.com', role: 'CUSTOMER' })
    })

    it('sin cookie la API responde 401, aunque se mande el token como Bearer', async () => {
      const { user } = await customerKit(ctx)
      const token = await login(ctx.app, user.email)
      expect((await ctx.app.inject({ method: 'GET', url: '/api/me' })).statusCode).toBe(401)
      expect((await ctx.app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401)
      expect((await ctx.app.inject({ method: 'GET', url: '/api/me', headers: auth(token) })).statusCode).toBe(200)
    })

    it('logout borra la cookie', async () => {
      const res = await ctx.app.inject({ method: 'POST', url: '/api/auth/logout' })
      expect(res.statusCode).toBe(204)
      expect(res.headers.get('set-cookie') ?? '').toMatch(/citas_session=;.*Expires=Thu, 01 Jan 1970/i)
    })
  })
})

describe('validación', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx()
  })
  afterAll(() => ctx.close())
  beforeEach(() => resetDb(ctx.prisma))

  const post = (url: string, payload: unknown, token?: string) =>
    ctx.app.inject({ method: 'POST', url, headers: token ? auth(token) : {}, payload })
  const get = (url: string, token: string) => ctx.app.inject({ method: 'GET', url, headers: auth(token) })

  describe('validación de entrada (zod)', () => {
    it('registro: responde 400 con el error de cada campo, en español', async () => {
      const res = await post('/api/auth/register', { name: 'A', email: 'no-es-correo', password: 'corta', phone: 'abc' })
      expect(res.statusCode).toBe(400)
      const body = res.json()
      expect(body.error).toBe('VALIDATION')
      expect(body.fields).toMatchObject({
        name: 'Debe tener al menos 2 caracteres',
        email: 'Correo inválido',
        password: 'Debe tener al menos 8 caracteres',
        phone: 'Teléfono inválido',
      })
    })

    it('registro: la contraseña necesita letra y número, y no puede pasar de 72 caracteres (límite de bcrypt)', async () => {
      const base = { name: 'Ana López', email: 'ana@test.com' }
      expect((await post('/api/auth/register', { ...base, password: 'soloLetras' })).json().fields.password).toMatch(/letra y un número/)
      expect((await post('/api/auth/register', { ...base, password: 'a1'.repeat(37) })).json().fields.password).toMatch(/máximo 72/)
    })

    it('registro: normaliza el correo (espacios y mayúsculas) y rechaza campos que no existen', async () => {
      const ok = await post('/api/auth/register', { name: 'Ana López', email: '  Ana@Test.COM ', password: 'Segura123' })
      expect(ok.statusCode).toBe(201)
      expect(ok.json().user.email).toBe('ana@test.com')

      const extra = await post('/api/auth/register', { name: 'Eva', email: 'eva@test.com', password: 'Segura123', role: 'ADVISOR' })
      expect(extra.statusCode).toBe(400) // no se puede auto-asignar el rol de asesor
      expect(extra.json().message).toMatch(/no permitidos: role/)
    })

    it('un id de la URL con caracteres no permitidos responde 400 (no llega a la base)', async () => {
      const agency = await createAgency(ctx.prisma)
      const advisor = await advisorKit(ctx, agency.id)
      const res = await get(`/api/advisor/appointments/${encodeURIComponent("x' OR '1'='1")}`, advisor.token)
      expect(res.statusCode).toBe(400)
      expect(res.json().fields).toEqual({ id: 'Identificador inválido' })
    })

    it('disponibilidad: rechaza formato incorrecto y fechas que no existen', async () => {
      const agency = await createAgency(ctx.prisma)
      const c = await customerKit(ctx)
      expect((await get(`/api/agencies/${agency.id}/availability?date=07-12-2026`, c.token)).json().fields.date).toMatch(/AAAA-MM-DD/)
      expect((await get(`/api/agencies/${agency.id}/availability?date=2026-02-31`, c.token)).json().fields.date).toBe('Fecha inexistente')
    })

    it('agendar: exige ids válidos y fecha ISO con zona, y no acepta campos que el cliente no debe controlar', async () => {
      const agency = await createAgency(ctx.prisma)
      const service = await createService(ctx.prisma)
      const c = await customerKit(ctx)
      const startsAt = (await slotAt(ctx.prisma, agency.id)).toISOString()

      const bad = await post('/api/appointments', { agencyId: 'agencia/../x', vehicleId: c.vehicle.id, serviceId: service.id, startsAt: '2026-12-07 10:00' }, c.token)
      expect(bad.statusCode).toBe(400)
      expect(Object.keys(bad.json().fields).sort()).toEqual(['agencyId', 'startsAt'])

      const sneaky = await post(
        '/api/appointments',
        { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt, status: 'CONFIRMED' },
        c.token,
      )
      expect(sneaky.statusCode).toBe(400)
      expect(await ctx.prisma.appointment.count()).toBe(0)
    })

    it('vehículo: valida VIN, placas y año, y limpia el formato de las placas', async () => {
      const c = await customerKit(ctx)
      const nextYear = new Date().getFullYear() + 2
      const bad = await post('/api/vehicles', { vin: 'CORTO', make: 'Nissan', model: 'Versa', year: nextYear }, c.token)
      expect(bad.statusCode).toBe(400)
      expect(bad.json().fields).toMatchObject({ vin: expect.stringMatching(/17 caracteres/), year: 'Año demasiado lejano en el futuro' })

      const ok = await post('/api/vehicles', { plates: 'abc-123 d', vin: '', make: 'Nissan', model: 'Versa', year: 2020 }, c.token)
      expect(ok.statusCode).toBe(201)
      expect(ok.json()).toMatchObject({ plates: 'ABC123D', vin: null })
    })

    it('JSON mal formado responde 400 y no 500', async () => {
      const res = await fetch(`${ctx.app.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{malo' })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('BAD_REQUEST')
    })

    it('acepta ids tipo slug como los de la semilla (agencia-tijuana): horarios y agendar funcionan', async () => {
      // Regresión: exigir UUID rompía a las agencias sembradas con id legible.
      const agency = await ctx.prisma.agency.create({ data: { id: 'agencia-prueba', name: 'Agencia Prueba', address: 'Calle 1', timezone: 'America/Tijuana', slotMinutes: 60 } })
      for (let weekday = 1; weekday <= 7; weekday++) {
        await ctx.prisma.agencySchedule.create({ data: { agencyId: agency.id, weekday, opensAt: '08:00', closesAt: '18:00', capacity: 2 } })
      }
      const service = await createService(ctx.prisma)
      const c = await customerKit(ctx)
      const startsAt = await slotAt(ctx.prisma, agency.id)
      const day = startsAt.toISOString().slice(0, 10)

      expect((await get(`/api/agencies/agencia-prueba/availability?date=${day}`, c.token)).statusCode).toBe(200)
      const booked = await post('/api/appointments', { agencyId: 'agencia-prueba', vehicleId: c.vehicle.id, serviceId: service.id, startsAt: startsAt.toISOString() }, c.token)
      expect(booked.statusCode).toBe(201)
    })

    it('una cita ajena y una inexistente (UUID válido) siguen siendo indistinguibles', async () => {
      const agency = await createAgency(ctx.prisma)
      const advisor = await advisorKit(ctx, agency.id)
      const res = await get(`/api/advisor/appointments/${randomUUID()}`, advisor.token)
      expect(res.statusCode).toBe(404)
    })
  })

  describe('validación de la configuración (variables de entorno)', () => {
    const base = { DATABASE_URL: 'postgresql://u@localhost:5432/db' }

    it('aplica valores por defecto y trata las variables vacías como no definidas', () => {
      const c = loadConfig({ ...base, PORT: '', REMINDER_FAIL_RATE: '0.5', SEED_DEMO_APPOINTMENTS: 'false' })
      expect(c).toMatchObject({ port: 3000, reminderFailRate: 0.5, seedDemoAppointments: false, dbSslCa: null })
    })

    it('falla al arrancar con un mensaje claro si algo es inválido', () => {
      expect(() => loadConfig({})).toThrow(/DATABASE_URL es obligatoria/)
      expect(() => loadConfig({ ...base, PORT: 'abc' })).toThrow(/PORT/)
      expect(() => loadConfig({ ...base, REMINDER_FAIL_RATE: '2' })).toThrow(/REMINDER_FAIL_RATE/)
      expect(() => loadConfig({ ...base, JWT_EXPIRES_IN: 'mañana' })).toThrow(/JWT_EXPIRES_IN/)
    })
  })

  describe('validación del simulador del taller', () => {
    it('POST /chaos solo acepta tasas entre 0 y 1 y campos conocidos', async () => {
      const sim = await startTestServer(buildWorkshopSim({ failRate: 0 }))
      try {
        expect((await sim.inject({ method: 'POST', url: '/chaos', payload: { failRate: 5 } })).statusCode).toBe(400)
        expect((await sim.inject({ method: 'POST', url: '/chaos', payload: { __proto__x: 1 } })).statusCode).toBe(400)
        const ok = await sim.inject({ method: 'POST', url: '/chaos', payload: { failRate: 0.5 } })
        expect(ok.json().failRate).toBe(0.5)
      } finally {
        await sim.close()
      }
    })
  })
})

describe('base de datos', () => {
  let ctx: Ctx
  beforeAll(async () => {
    ctx = await makeCtx()
    await resetDb(ctx.prisma)
  })
  afterAll(() => ctx.close())

  describe('zona horaria de la base de datos', () => {
    it('la sesión siempre trabaja en UTC, sin importar la zona por defecto del servidor', async () => {
      const [row] = await ctx.prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`
      expect(row.tz).toBe('UTC')
    })

    it('una fecha guardada se lee como el mismo instante (ida y vuelta, incluida la cola de reintentos)', async () => {
      const agency = await createAgency(ctx.prisma)
      const service = await createService(ctx.prisma)
      await advisorKit(ctx, agency.id)
      const c = await customerKit(ctx)
      const startsAt = await slotAt(ctx.prisma, agency.id)
      const before = Date.now()
      const id = await createAppointment(ctx.deps, c.actor, { agencyId: agency.id, vehicleId: c.vehicle.id, serviceId: service.id, startsAt })

      const [raw] = await ctx.prisma.$queryRaw<{ iso: string }[]>`SELECT to_char("startsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS iso FROM "Appointment" WHERE id = ${id}`
      expect(raw.iso).toBe(startsAt.toISOString().replace('.000Z', 'Z'))
      const reminder = await ctx.prisma.reminder.findFirstOrThrow({ where: { appointmentId: id } })
      expect(reminder.nextAttemptAt.getTime()).toBe(startsAt.getTime() - 24 * 3600_000)
      expect(Math.abs(reminder.createdAt.getTime() - before)).toBeLessThan(60_000) // y los DEFAULT now() también
    })
  })
})
