import { DateTime } from 'luxon'
import { z, type ZodErrorMap, ZodError } from 'zod'
import express, {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type ErrorRequestHandler,
  type Express,
} from 'express'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { Prisma, type Role } from '@prisma/client'
import cors from 'cors'
import type { AddressInfo } from 'node:net'
import {
  ACTIVE,
  cancelAppointment,
  confirmAppointment,
  createAppointment,
  isBookableTime,
  rescheduleAppointment,
  retryWorkshopSync,
  scopeFor,
  AppError,
  appointmentInclude,
  clock,
  notFound,
  toAppointmentDto,
  type Actor,
  type Deps,
  type View,
  dayRangeUtc,
  slotsForDate,
  todayLocal,
} from './domain'

// mensajes de zod en español para todos los esquemas
const errorMapEs: ZodErrorMap = (issue, ctx) => {
  switch (issue.code) {
    case 'invalid_type':
      if (issue.received === 'undefined') return { message: 'Es obligatorio' }
      if (issue.expected === 'integer') return { message: 'Debe ser un número entero' }
      return { message: `Se esperaba ${tipo(issue.expected)}` }
    case 'too_small':
      if (issue.type === 'string') return { message: issue.minimum === 1 ? 'Es obligatorio' : `Debe tener al menos ${issue.minimum} caracteres` }
      if (issue.type === 'number') return { message: `Debe ser mayor o igual a ${issue.minimum}` }
      return { message: `Debe tener al menos ${issue.minimum} elementos` }
    case 'too_big':
      if (issue.type === 'string') return { message: `Debe tener como máximo ${issue.maximum} caracteres` }
      if (issue.type === 'number') return { message: `Debe ser menor o igual a ${issue.maximum}` }
      return { message: `Debe tener como máximo ${issue.maximum} elementos` }
    case 'invalid_string':
      if (issue.validation === 'email') return { message: 'Correo inválido' }
      if (issue.validation === 'uuid') return { message: 'Identificador inválido' }
      if (issue.validation === 'datetime') return { message: 'Fecha y hora inválidas (usa ISO 8601 con zona, p. ej. 2026-12-07T17:00:00Z)' }
      return { message: 'Formato inválido' }
    case 'invalid_enum_value':
      return { message: `Valor inválido; opciones: ${issue.options.join(', ')}` }
    case 'unrecognized_keys':
      return { message: `Campos no permitidos: ${issue.keys.join(', ')}` }
    default:
      return { message: ctx.defaultError }
  }
}
const tipo = (t: string) => ({ string: 'un texto', number: 'un número', boolean: 'verdadero o falso', object: 'un objeto', array: 'una lista' })[t] ?? t
z.setErrorMap(errorMapEs)

// UUID o slug del seed (agencia-tijuana)
export const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Identificador inválido')
export const idParams = z.object({ id })

// AAAA-MM-DD y que la fecha exista (2026-02-31 no pasa)
export const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa el formato AAAA-MM-DD')
  .refine((s) => DateTime.fromISO(s).isValid, 'Fecha inexistente')

export const instant = z
  .string()
  .datetime({ offset: true })
  .transform((s) => new Date(s))

export const email = z.string().trim().toLowerCase().email().max(254)

// bcrypt ignora lo que pase de 72 bytes
export const newPassword = z
  .string()
  .min(8)
  .max(72)
  .refine((s) => /[A-Za-z]/.test(s) && /\d/.test(s), 'Debe incluir al menos una letra y un número')

export const phone = z
  .string()
  .trim()
  .regex(/^\+?[\d\s()-]+$/, 'Teléfono inválido')
  .refine((s) => {
    const digits = s.replace(/\D/g, '').length
    return digits >= 7 && digits <= 15
  }, 'El teléfono debe tener entre 7 y 15 dígitos')

export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((s) => (s ? s : undefined))

export function fieldErrors(err: ZodError): Record<string, string> {
  const out: Record<string, string> = {}
  for (const issue of err.issues) {
    const key = issue.path.join('.') || '_'
    out[key] ??= issue.message
  }
  return out
}

// Express no infiere params si hay un middleware antes
type ById = Request<{ id: string }>

export interface TokenPayload {
  sub: string
  name: string
  role: Role
  agencyId: string | null
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: TokenPayload
    }
  }
}

export function signToken(payload: TokenPayload, secret: string, expiresIn: string): string {
  return jwt.sign(payload, secret, { expiresIn: expiresIn as jwt.SignOptions['expiresIn'] })
}

// httpOnly: el JS del navegador no puede leer el token. SameSite=Lax bloquea POST desde otros sitios
export const SESSION_COOKIE = 'citas_session'

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
const durationMs = (v: string) => Number(v.slice(0, -1)) * UNIT_MS[v.slice(-1) as keyof typeof UNIT_MS]

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return null
}

export function makeAuth(secret: string) {
  const authenticate: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
    const token = readCookie(req, SESSION_COOKIE)
    if (!token) return next(new AppError(401, 'UNAUTHORIZED', 'Sesión inválida o expirada'))
    try {
      const decoded = jwt.verify(token, secret) as jwt.JwtPayload & TokenPayload
      req.user = { sub: decoded.sub, name: decoded.name, role: decoded.role, agencyId: decoded.agencyId }
      next()
    } catch {
      next(new AppError(401, 'UNAUTHORIZED', 'Sesión inválida o expirada'))
    }
  }

  const requireRole =
    (role: Role): RequestHandler =>
    (req, res, next) =>
      authenticate(req, res, (err?: unknown) => {
        if (err) return next(err)
        if (userOf(req).role !== role) return next(new AppError(403, 'FORBIDDEN', 'No tienes permiso para esta operación'))
        next()
      })

  return { authenticate, requireRole }
}

export function userOf(req: Request): TokenPayload {
  if (!req.user) throw new AppError(401, 'UNAUTHORIZED', 'Sesión inválida o expirada')
  return req.user
}

export const actorOf = (req: Request): Actor => {
  const u = userOf(req)
  return { id: u.sub, name: u.name, role: u.role, agencyId: u.agencyId }
}

const loginBody = z.object({ email, password: z.string().min(1).max(200) }).strict()
const registerBody = z
  .object({
    name: z.string().trim().min(2).max(100),
    email,
    password: newPassword,
    phone: phone.optional(),
  })
  .strict()

function authRoutes(deps: Deps): Router {
  const { prisma, config } = deps
  const { authenticate } = makeAuth(config.jwtSecret)
  const r = Router()

  const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/' } as const

  const issue = (res: Response, u: { id: string; name: string; role: 'CUSTOMER' | 'ADVISOR'; agencyId: string | null; email: string }) => {
    const token = signToken({ sub: u.id, name: u.name, role: u.role, agencyId: u.agencyId }, config.jwtSecret, config.jwtExpiresIn)
    res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: durationMs(config.jwtExpiresIn) })
    return { user: { id: u.id, name: u.name, email: u.email, role: u.role, agencyId: u.agencyId } }
  }

  r.post('/auth/login', async (req, res) => {
    const body = loginBody.parse(req.body)
    const user = await prisma.user.findUnique({ where: { email: body.email } })
    // misma respuesta si no existe o si la contraseña está mal
    if (!user || !(await bcrypt.compare(body.password, user.passwordHash))) {
      throw new AppError(401, 'UNAUTHORIZED', 'Correo o contraseña incorrectos')
    }
    res.json(issue(res, user))
  })

  // solo clientes, los asesores se crean desde el seed
  r.post('/auth/register', async (req, res) => {
    const body = registerBody.parse(req.body)
    const exists = await prisma.user.findUnique({ where: { email: body.email } })
    if (exists) throw new AppError(409, 'EMAIL_TAKEN', 'Ya existe una cuenta con ese correo')
    const user = await prisma.user.create({
      data: {
        name: body.name,
        email: body.email,
        phone: body.phone ?? null,
        role: 'CUSTOMER',
        passwordHash: await bcrypt.hash(body.password, config.bcryptCost),
      },
    })
    res.status(201).json(issue(res, user))
  })

  // sin authenticate: tiene que funcionar aunque la cookie ya haya expirado
  r.post('/auth/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE, cookieOptions)
    res.status(204).end()
  })

  r.get('/me', authenticate, async (req, res) => {
    const user = await prisma.user.findUnique({
      where: { id: userOf(req).sub },
      include: { agency: { select: { id: true, name: true, timezone: true } } },
    })
    if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Sesión inválida')
    res.json({ id: user.id, name: user.name, email: user.email, role: user.role, agencyId: user.agencyId, agency: user.agency })
  })

  return r
}

const availabilityQuery = z.object({ date: isoDay })

function catalogRoutes(deps: Deps): Router {
  const { prisma, config } = deps
  const { authenticate } = makeAuth(config.jwtSecret)
  const r = Router()

  r.get('/agencies', async (_req, res) => {
    const agencies = await prisma.agency.findMany({ include: { schedules: { orderBy: { weekday: 'asc' } } }, orderBy: { name: 'asc' } })
    res.json(
      agencies.map((a) => ({
        id: a.id,
        name: a.name,
        address: a.address,
        timezone: a.timezone,
        slotMinutes: a.slotMinutes,
        schedules: a.schedules.map((s) => ({ weekday: s.weekday, opensAt: s.opensAt, closesAt: s.closesAt, capacity: s.capacity })),
      })),
    )
  })

  r.get('/services', async (_req, res) => {
    const services = await prisma.service.findMany({ where: { active: true }, orderBy: { name: 'asc' } })
    res.json(services.map((s) => ({ id: s.id, name: s.name, description: s.description })))
  })

  r.get('/agencies/:id/availability', authenticate, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    const { date } = availabilityQuery.parse(req.query)
    const agency = await prisma.agency.findUnique({ where: { id }, include: { schedules: true } })
    if (!agency) throw notFound('Agencia')
    const range = dayRangeUtc(agency.timezone, date)
    if (!range) throw new AppError(400, 'VALIDATION', 'Fecha inválida')

    const slots = slotsForDate(agency, date)
    const grouped = await prisma.appointment.groupBy({
      by: ['startsAt'],
      where: { agencyId: agency.id, startsAt: { gte: range.from, lt: range.to }, status: { in: ACTIVE } },
      _count: { _all: true },
    })
    const booked = new Map(grouped.map((g) => [g.startsAt.getTime(), g._count._all]))
    const now = clock(deps)
    res.json({
      agencyId: agency.id,
      date,
      timezone: agency.timezone,
      slots: slots.map((s) => {
        const taken = booked.get(s.startsAt.getTime()) ?? 0
        const available = Math.max(0, s.capacity - taken)
        return {
          startsAt: s.startsAt,
          time: s.localTime,
          capacity: s.capacity,
          booked: taken,
          available,
          bookable: available > 0 && isBookableTime(s.startsAt, now, config),
        }
      }),
    })
  })

  return r
}

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/  // sin I, O ni Q
const PLATES = /^[A-Z0-9]{5,8}$/

const vehicleBody = z
  .object({
    vin: optionalText(17).transform((s) => s?.toUpperCase()),
    plates: optionalText(12).transform((s) => s?.toUpperCase().replace(/[\s-]/g, '') || undefined),
    make: z.string().trim().min(1).max(50),
    model: z.string().trim().min(1).max(50),
    // se calcula aquí y no al arrancar para que no se quede viejo al cambiar de año
    year: z
      .number()
      .int()
      .min(1950)
      .refine((y) => y <= new Date().getFullYear() + 1, 'Año demasiado lejano en el futuro')
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.vin && !v.plates) ctx.addIssue({ code: 'custom', message: 'Indica el VIN o las placas', path: ['vin'] })
    if (v.vin && !VIN.test(v.vin)) ctx.addIssue({ code: 'custom', message: 'El VIN debe tener 17 caracteres (sin I, O ni Q)', path: ['vin'] })
    if (v.plates && !PLATES.test(v.plates)) ctx.addIssue({ code: 'custom', message: 'Placas inválidas (5 a 8 letras o números)', path: ['plates'] })
  })

const vehicleSelect = { id: true, vin: true, plates: true, make: true, model: true, year: true } as const

function vehicleRoutes(deps: Deps): Router {
  const { prisma } = deps
  const onlyCustomer = makeAuth(deps.config.jwtSecret).requireRole('CUSTOMER')
  const r = Router()

  r.get('/vehicles', onlyCustomer, async (req, res) => {
    res.json(await prisma.vehicle.findMany({ where: { ownerId: userOf(req).sub }, orderBy: { createdAt: 'desc' }, select: vehicleSelect }))
  })

  r.post('/vehicles', onlyCustomer, async (req, res) => {
    const body = vehicleBody.parse(req.body)
    try {
      const v = await prisma.vehicle.create({
        data: { ownerId: userOf(req).sub, vin: body.vin ?? null, plates: body.plates ?? null, make: body.make, model: body.model, year: body.year ?? null },
        select: vehicleSelect,
      })
      res.status(201).json(v)
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppError(409, 'VEHICLE_DUPLICATE', 'Ya hay un vehículo registrado con ese VIN o esas placas')
      }
      throw err
    }
  })

  return r
}

// .strict() rechaza campos extra como customerId o status
const createBody = z
  .object({
    agencyId: id,
    vehicleId: id,
    serviceId: id,
    startsAt: instant,
    notes: optionalText(500),
  })
  .strict()
const rescheduleBody = z.object({ startsAt: instant, note: optionalText(300) }).strict()
const cancelBody = z.object({ reason: optionalText(300) }).strict()
const emptyBody = z.object({}).strict()
const listQuery = z
  .object({
    date: isoDay.optional(),
    status: z.enum(['PENDING', 'CONFIRMED', 'CANCELLED']).optional(),
  })
  .strict()

const bodyOf = (body: unknown) => body ?? {}

function appointmentRoutes(deps: Deps): Router {
  const { prisma } = deps
  const { requireRole } = makeAuth(deps.config.jwtSecret)
  const customer = requireRole('CUSTOMER')
  const advisor = requireRole('ADVISOR')
  const r = Router()

  async function detail(actor: Actor, id: string, view: View) {
    // cita ajena = 404, igual que si no existiera
    const appt = await prisma.appointment.findFirst({ where: { id, ...scopeFor(actor) }, include: appointmentInclude })
    if (!appt) throw notFound('Cita')
    const events = await prisma.appointmentEvent.findMany({ where: { appointmentId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    const dto = toAppointmentDto(appt, view, events)
    if (view !== 'advisor') return dto

    const [reminders, notifications] = await Promise.all([
      prisma.reminder.findMany({ where: { appointmentId: id, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' } }),
      prisma.notificationLog.findMany({ where: { appointmentId: id }, orderBy: { createdAt: 'asc' } }),
    ])
    return {
      ...dto,
      reminders: reminders.map((r) => ({ status: r.status, dueAt: r.nextAttemptAt, sentAt: r.sentAt, attempts: r.attempts, lastError: r.lastError })),
      notifications: notifications.map((n) => ({ channel: n.channel, recipient: n.recipient, body: n.body, createdAt: n.createdAt })),
    }
  }

  // cliente
  r.post('/appointments', customer, async (req, res) => {
    const body = createBody.parse(req.body)
    const actor = actorOf(req)
    const id = await createAppointment(deps, actor, body)
    res.status(201).json(await detail(actor, id, 'customer'))
  })

  r.get('/appointments/mine', customer, async (req, res) => {
    const rows = await prisma.appointment.findMany({
      where: { customerId: userOf(req).sub },
      include: appointmentInclude,
      orderBy: { startsAt: 'desc' },
      take: 200,
    })
    res.json(rows.map((row) => toAppointmentDto(row, 'customer')))
  })

  r.get('/appointments/:id', customer, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    res.json(await detail(actorOf(req), id, 'customer'))
  })

  r.post('/appointments/:id/cancel', customer, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    const actor = actorOf(req)
    await cancelAppointment(deps, actor, id, cancelBody.parse(bodyOf(req.body)).reason)
    res.json(await detail(actor, id, 'customer'))
  })

  // asesor (solo su agencia)
  r.get('/advisor/appointments', advisor, async (req, res) => {
    const q = listQuery.parse(req.query)
    const actor = actorOf(req)
    const agency = await prisma.agency.findUnique({ where: { id: actor.agencyId ?? '' }, select: { timezone: true } })
    if (!agency) throw new AppError(403, 'FORBIDDEN', 'El asesor no tiene agencia asignada')

    const range = q.date
      ? dayRangeUtc(agency.timezone, q.date)
      : dayRangeUtc(agency.timezone, todayLocal(agency.timezone, clock(deps)))
    if (!range) throw new AppError(400, 'VALIDATION', 'Fecha inválida')

    const rows = await prisma.appointment.findMany({
      where: {
        ...scopeFor(actor),
        startsAt: q.date ? { gte: range.from, lt: range.to } : { gte: range.from }, // sin fecha: de hoy en adelante
        ...(q.status ? { status: q.status } : {}),
      },
      include: appointmentInclude,
      orderBy: { startsAt: 'asc' },
      take: 300,
    })
    res.json(rows.map((row) => toAppointmentDto(row, 'advisor')))
  })

  r.get('/advisor/appointments/:id', advisor, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    res.json(await detail(actorOf(req), id, 'advisor'))
  })

  r.post('/advisor/appointments/:id/confirm', advisor, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    const actor = actorOf(req)
    emptyBody.parse(bodyOf(req.body))
    await confirmAppointment(deps, actor, id)
    res.json(await detail(actor, id, 'advisor'))
  })

  r.post('/advisor/appointments/:id/reschedule', advisor, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    const actor = actorOf(req)
    const body = rescheduleBody.parse(req.body)
    await rescheduleAppointment(deps, actor, id, body.startsAt, body.note)
    res.json(await detail(actor, id, 'advisor'))
  })

  r.post('/advisor/appointments/:id/cancel', advisor, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    const actor = actorOf(req)
    await cancelAppointment(deps, actor, id, cancelBody.parse(bodyOf(req.body)).reason)
    res.json(await detail(actor, id, 'advisor'))
  })

  r.post('/advisor/appointments/:id/workshop/retry', advisor, async (req: ById, res: Response) => {
    const { id } = idParams.parse(req.params)
    const actor = actorOf(req)
    emptyBody.parse(bodyOf(req.body))
    await retryWorkshopSync(deps, actor, id)
    res.json(await detail(actor, id, 'advisor'))
  })

  return r
}

export function apiRoutes(deps: Deps): Router {
  const r = Router()
  r.use(authRoutes(deps))
  r.use(catalogRoutes(deps))
  r.use(vehicleRoutes(deps))
  r.use(appointmentRoutes(deps))
  return r
}

export function buildApp(deps: Deps, opts: { logger?: boolean } = {}): Express {
  const app = express()
  app.disable('x-powered-by')
  app.use(cors({ origin: true }))
  app.use(express.json({ limit: '20kb' }))

  if (opts.logger) {
    app.use((req, res, next) => {
      const t0 = performance.now()
      res.on('finish', () => console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Math.round(performance.now() - t0)}ms`))
      next()
    })
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true })
  })

  app.use('/api', apiRoutes(deps))
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Ruta no encontrada' })
  })

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: err.code, message: err.message })
      return
    }
    if (err instanceof ZodError) {
      res.status(400).json({
        error: 'VALIDATION',
        message: err.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '),
        fields: fieldErrors(err),
      })
      return
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      res.status(404).json({ error: 'NOT_FOUND', message: 'Recurso no encontrado' })
      return
    }
    // JSON mal formado, body muy grande, etc.
    const status = (err as { status?: number; statusCode?: number }).status ?? (err as { statusCode?: number }).statusCode
    if (status && status < 500) {
      res.status(status).json({ error: 'BAD_REQUEST', message: (err as Error).message })
      return
    }
    console.error(err)
    res.status(500).json({ error: 'INTERNAL', message: 'Error interno del servidor' })
  }
  app.use(onError)

  return app
}

export interface RunningServer {
  url: string
  close(): Promise<void>
}

export function listen(app: Express, port: number, host: string): Promise<RunningServer> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, (err?: Error) => {
      if (err) return reject(err)
      const { port: actual } = server.address() as AddressInfo
      resolve({
        url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actual}`,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((e) => (e ? fail(e) : done()))
            server.closeAllConnections()
          }),
      })
    })
    server.once('error', reject)
  })
}

export interface Chaos {
  failRate: number
  // procesa la orden pero responde después del timeout del cliente
  slowRate: number
  slowMs: number
  baseLatencyMs: number
}

const chaosPatch = z
  .object({
    failRate: z.number().min(0).max(1),
    slowRate: z.number().min(0).max(1),
    slowMs: z.number().int().min(0).max(60_000),
    baseLatencyMs: z.number().int().min(0).max(10_000),
  })
  .partial()
  .strict()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// PUT /orders/:ref es idempotente
export function buildWorkshopSim(initial: Partial<Chaos> = {}): Express {
  const chaos: Chaos = { failRate: 0.3, slowRate: 0.2, slowMs: 6000, baseLatencyMs: 300, ...initial }
  const orders = new Map<string, { orderRef: string; version: number; receivedAt: string; payload: unknown }>()
  const app = express()
  app.use(express.json())

  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })
  app.get('/chaos', (_req, res) => {
    res.json(chaos)
  })
  app.post('/chaos', (req, res) => {
    const patch = chaosPatch.safeParse(req.body ?? {})
    if (!patch.success) {
      res.status(400).json({ error: 'VALIDATION', issues: patch.error.issues })
      return
    }
    res.json(Object.assign(chaos, patch.data))
  })
  app.get('/orders', (_req, res) => {
    res.json([...orders.entries()].map(([ref, o]) => ({ ref, ...o })))
  })
  app.get('/orders/:ref', (req, res) => {
    const o = orders.get(req.params.ref)
    if (o) res.json(o)
    else res.status(404).json({ error: 'not_found' })
  })
  app.post('/reset', (_req, res) => {
    orders.clear()
    res.json({ ok: true })
  })

  app.put('/orders/:ref', async (req, res) => {
    const ref = req.params.ref
    await sleep(Math.random() * chaos.baseLatencyMs)
    const roll = Math.random()
    if (roll < chaos.failRate) {
      console.log(`[taller-sim] 503 para ${ref}`)
      res.status(503).json({ error: 'taller_no_disponible' })
      return
    }
    const prev = orders.get(ref)
    const orderRef = prev?.orderRef ?? `OT-${ref.slice(0, 8).toUpperCase()}`
    orders.set(ref, { orderRef, version: (prev?.version ?? 0) + 1, receivedAt: new Date().toISOString(), payload: req.body })
    if (roll < chaos.failRate + chaos.slowRate) {
      console.log(`[taller-sim] ${orderRef} aplicada pero respondiendo lento (${chaos.slowMs} ms)`)
      await sleep(chaos.slowMs)  // la orden ya se guardó
    }
    console.log(`[taller-sim] ${orderRef} v${orders.get(ref)!.version}`)
    res.json({ orderRef, status: 'ok' })
  })
  return app
}
