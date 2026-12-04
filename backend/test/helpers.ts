import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import type { Express } from 'express'
import bcrypt from 'bcryptjs'
import type { PrismaClient } from '@prisma/client'
import { DateTime } from 'luxon'
import { listen, buildApp } from '../src/api'
import { loadConfig, type Config, createPrisma } from '../src/config'
import {
  slotsForDate,
  type Actor,
  type Deps,
  type Notifier,
  type OutgoingMessage,
  type WorkshopGateway,
  type WorkshopOrderPayload,
  WorkshopError,
} from '../src/domain'

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@localhost:5432/citas_test'

// aplica las migraciones SQL directo; solo en bases que terminen en _test
export default async function setup() {
  const dbName = new URL(TEST_DB_URL).pathname.replace('/', '')
  if (!dbName.endsWith('_test')) throw new Error(`Por seguridad, la base de pruebas debe terminar en _test (recibí "${dbName}")`)

  const client = new pg.Client({ connectionString: TEST_DB_URL })
  await client.connect()
  try {
    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
    const root = join(__dirname, '..', 'prisma', 'migrations')
    const dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    for (const dir of dirs) await client.query(readFileSync(join(root, dir, 'migration.sql'), 'utf8'))
  } finally {
    await client.end()
  }
}

export interface TestResponse {
  statusCode: number
  headers: Headers
  body: string
  json(): any // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface InjectOptions {
  method: string
  url: string
  headers?: Record<string, string>
  payload?: unknown
}

export interface TestClient {
  url: string
  inject(opts: InjectOptions): Promise<TestResponse>
  close(): Promise<void>
}

export async function startTestServer(app: Express): Promise<TestClient> {
  const server = await listen(app, 0, '127.0.0.1')
  return {
    url: server.url,
    close: () => server.close(),
    async inject({ method, url, headers = {}, payload }) {
      const res = await fetch(server.url + url, {
        method,
        headers: payload === undefined ? headers : { 'content-type': 'application/json', ...headers },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      })
      const body = await res.text()
      return { statusCode: res.status, headers: res.headers, body, json: () => JSON.parse(body) }
    },
  }
}

export const PASSWORD = 'Test1234!'

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_URL: TEST_DB_URL,
    JWT_SECRET: 'test-secret',
    BCRYPT_COST: '4',
    REMINDER_FAIL_RATE: '0',
    WORKSHOP_BACKOFF_BASE_MS: '1000',
    ...overrides,
  })
}

// idempotente por ref, igual que el real
export class FakeWorkshop implements WorkshopGateway {
  orders = new Map<string, WorkshopOrderPayload>()
  calls = 0
  failures: Array<'down' | 'timeout_but_applied' | 'client_error'> = []
  down = false
  onCall?: (ref: string) => Promise<void>

  async upsertOrder(ref: string, payload: WorkshopOrderPayload) {
    this.calls++
    await this.onCall?.(ref)
    if (this.down) throw new WorkshopError('El taller respondió HTTP 503', true)
    const failure = this.failures.shift()
    if (failure === 'down') throw new WorkshopError('El taller respondió HTTP 503', true)
    if (failure === 'client_error') throw new WorkshopError('El taller respondió HTTP 400', false)
    this.orders.set(ref, payload) // la orden se aplica...
    if (failure === 'timeout_but_applied') throw new WorkshopError('Timeout esperando al taller', true) // ...pero no nos enteramos
    return { orderRef: `OT-${ref.slice(0, 6)}` }
  }
}

export class FakeNotifier implements Notifier {
  readonly channel = 'FAKE'
  sent: OutgoingMessage[] = []
  failTimes = 0
  async send(msg: OutgoingMessage) {
    if (this.failTimes > 0) {
      this.failTimes--
      throw new Error('proveedor caído')
    }
    this.sent.push(msg)
  }
}

export interface Ctx {
  prisma: PrismaClient
  deps: Deps
  app: TestClient
  workshop: FakeWorkshop
  notifier: FakeNotifier
  clock: { set(d: Date): void; reset(): void }
  close(): Promise<void>
}

export async function makeCtx(configOverrides: Record<string, string> = {}): Promise<Ctx> {
  const config = testConfig(configOverrides)
  const prisma = createPrisma(config.databaseUrl)
  const workshop = new FakeWorkshop()
  const notifier = new FakeNotifier()
  // Reloj "vivo" hasta que una prueba lo fija a mano con clock.set(fecha).
  let frozen: Date | null = null
  const clock = {
    set: (d: Date) => {
      frozen = d
    },
    reset: () => {
      frozen = null
    },
  }
  const deps: Deps = { prisma, config, workshop, notifier, now: () => frozen ?? new Date() }
  const app = await startTestServer(buildApp(deps))
  return {
    prisma,
    deps,
    app,
    workshop,
    notifier,
    clock,
    close: async () => {
      await app.close()
      await prisma.$disconnect()
    },
  }
}

export async function resetDb(prisma: PrismaClient) {
  await prisma.$executeRawUnsafe(
    `TRUNCATE "NotificationLog","Reminder","AppointmentEvent","Appointment","Vehicle","Service","User","AgencySchedule","Agency" CASCADE`,
  )
}

let seq = 0
const uid = () => `${Date.now().toString(36)}${(seq++).toString(36)}`

export async function createAgency(
  prisma: PrismaClient,
  o: { name?: string; capacity?: number; timezone?: string; slotMinutes?: number } = {},
) {
  const agency = await prisma.agency.create({
    data: { name: o.name ?? `Agencia ${uid()}`, address: 'Calle 1', timezone: o.timezone ?? 'America/Tijuana', slotMinutes: o.slotMinutes ?? 60 },
  })
  // Abierta los 7 días (08:00-18:00) para que las pruebas no dependan del día de la semana.
  for (let weekday = 1; weekday <= 7; weekday++) {
    await prisma.agencySchedule.create({ data: { agencyId: agency.id, weekday, opensAt: '08:00', closesAt: '18:00', capacity: o.capacity ?? 2 } })
  }
  return agency
}

export async function createService(prisma: PrismaClient, name = `Servicio ${uid()}`) {
  return prisma.service.create({ data: { name } })
}

export async function createUser(
  prisma: PrismaClient,
  o: { role: 'CUSTOMER' | 'ADVISOR'; agencyId?: string; name?: string; phone?: string },
) {
  const id = uid()
  const user = await prisma.user.create({
    data: {
      email: `${o.role.toLowerCase()}-${id}@test.com`,
      name: o.name ?? `${o.role} ${id}`,
      phone: o.phone ?? null,
      role: o.role,
      agencyId: o.agencyId ?? null,
      passwordHash: bcrypt.hashSync(PASSWORD, 4),
    },
  })
  const actor: Actor = { id: user.id, name: user.name, role: user.role, agencyId: user.agencyId }
  return { user, actor }
}

export async function createVehicle(prisma: PrismaClient, ownerId: string) {
  const id = uid().toUpperCase().replace(/[^A-Z0-9]/g, '').padStart(6, 'X')
  return prisma.vehicle.create({ data: { ownerId, plates: id.slice(-7), make: 'Nissan', model: 'Versa', year: 2020 } })
}

export async function slotAt(prisma: PrismaClient, agencyId: string, daysAhead = 3, localTime = '10:00'): Promise<Date> {
  const agency = await prisma.agency.findUniqueOrThrow({ where: { id: agencyId }, include: { schedules: true } })
  const date = DateTime.now().setZone(agency.timezone).plus({ days: daysAhead }).toISODate()!
  const slot = slotsForDate(agency, date).find((s) => s.localTime === localTime)
  if (!slot) throw new Error(`No hay franja ${localTime} en ${date}`)
  return slot.startsAt
}

export async function login(app: TestClient, email: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } })
  if (res.statusCode !== 200) throw new Error(`login falló: ${res.body}`)
  return sessionToken(res)
}

export function sessionToken(res: TestResponse): string {
  const cookie = res.headers.get('set-cookie') ?? ''
  const match = cookie.match(/(?:^|,\s*)citas_session=([^;]+)/)
  if (!match) throw new Error(`la respuesta no trae la cookie de sesión: ${cookie}`)
  return match[1]
}

export const auth = (token: string) => ({ cookie: `citas_session=${token}` })

export async function customerKit(ctx: Ctx) {
  const { user, actor } = await createUser(ctx.prisma, { role: 'CUSTOMER', phone: '+52 664 000 0000' })
  const vehicle = await createVehicle(ctx.prisma, user.id)
  const token = await login(ctx.app, user.email)
  return { user, actor, vehicle, token }
}

export async function advisorKit(ctx: Ctx, agencyId: string) {
  const { user, actor } = await createUser(ctx.prisma, { role: 'ADVISOR', agencyId })
  const token = await login(ctx.app, user.email)
  return { user, actor, token }
}
