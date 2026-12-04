import { z } from 'zod'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'

export interface Config {
  port: number
  databaseUrl: string
  jwtSecret: string
  jwtExpiresIn: string
  cookieSecure: boolean
  bcryptCost: number
  minBookingLeadMinutes: number
  maxBookingDays: number
  reminderLeadMinutes: number
  reminderMaxAttempts: number
  reminderFailRate: number
  workshopUrl: string
  workshopTimeoutMs: number
  workshopMaxAttempts: number
  workshopBackoffBaseMs: number
  claimLeaseMs: number
  workerTickMs: number
  seedDemoAppointments: boolean
  dbForceUtcOption: boolean
  dbSslCa: string | null
}

// VAR= vacía cuenta como no definida
const blank = (v: unknown) => (v === '' ? undefined : v)
const int = (def: number, min = 0) => z.preprocess(blank, z.coerce.number().int().min(min).default(def))
const rate = (def: number) => z.preprocess(blank, z.coerce.number().min(0).max(1).default(def))
const flag = (def: boolean) =>
  z.preprocess(
    blank,
    z
      .string()
      .transform((v) => ['1', 'true', 'yes'].includes(v.toLowerCase()))
      .default(def ? 'true' : 'false'),
  )
const text = (def: string) => z.preprocess(blank, z.string().default(def))
const optionalText = () => z.preprocess(blank, z.string().optional())

const DEV_SECRET = 'dev-only-secret-change-me'

const envSchema = z.object({
  NODE_ENV: text('development'),
  DATABASE_URL: z
    .string({ required_error: 'DATABASE_URL es obligatoria' })
    .min(1, 'DATABASE_URL es obligatoria')
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL debe empezar con postgresql://'),
  PORT: int(3000, 1),
  JWT_SECRET: text(DEV_SECRET),
  JWT_EXPIRES_IN: z.preprocess(blank, z.string().regex(/^\d+[smhd]$/, 'Usa p. ej. 12h, 30m o 7d').default('12h')),
  // sin definir: true en producción
  COOKIE_SECURE: optionalText(),
  BCRYPT_COST: int(10, 4),
  MIN_BOOKING_LEAD_MINUTES: int(60),
  MAX_BOOKING_DAYS: int(60, 1),
  REMINDER_LEAD_MINUTES: int(24 * 60),
  REMINDER_MAX_ATTEMPTS: int(5, 1),
  REMINDER_FAIL_RATE: rate(0.15),
  WORKSHOP_URL: z.preprocess(blank, z.string().url().default('http://localhost:4100')),
  WORKSHOP_TIMEOUT_MS: int(3000, 1),
  WORKSHOP_MAX_ATTEMPTS: int(6, 1),
  WORKSHOP_BACKOFF_BASE_MS: int(5000),
  CLAIM_LEASE_MS: int(60_000, 1),
  WORKER_TICK_MS: int(2000, 100),
  SEED_DEMO_APPOINTMENTS: flag(true),
  DB_FORCE_UTC_OPTION: flag(true),
  DB_SSL_CA: optionalText(),
})

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Configuración inválida:\n${detail}`)
  }
  const e = parsed.data
  if (e.NODE_ENV === 'production' && e.JWT_SECRET === DEV_SECRET) {
    console.warn('[config] JWT_SECRET no definido: usando el secreto de desarrollo (solo para la demo).')
  }
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    jwtSecret: e.JWT_SECRET,
    jwtExpiresIn: e.JWT_EXPIRES_IN,
    cookieSecure: e.COOKIE_SECURE === undefined ? e.NODE_ENV === 'production' : ['1', 'true', 'yes'].includes(e.COOKIE_SECURE.toLowerCase()),
    bcryptCost: e.BCRYPT_COST,
    minBookingLeadMinutes: e.MIN_BOOKING_LEAD_MINUTES,
    maxBookingDays: e.MAX_BOOKING_DAYS,
    reminderLeadMinutes: e.REMINDER_LEAD_MINUTES,
    reminderMaxAttempts: e.REMINDER_MAX_ATTEMPTS,
    reminderFailRate: e.REMINDER_FAIL_RATE,
    workshopUrl: e.WORKSHOP_URL,
    workshopTimeoutMs: e.WORKSHOP_TIMEOUT_MS,
    workshopMaxAttempts: e.WORKSHOP_MAX_ATTEMPTS,
    workshopBackoffBaseMs: e.WORKSHOP_BACKOFF_BASE_MS,
    claimLeaseMs: e.CLAIM_LEASE_MS,
    workerTickMs: e.WORKER_TICK_MS,
    seedDemoAppointments: e.SEED_DEMO_APPOINTMENTS,
    dbForceUtcOption: e.DB_FORCE_UTC_OPTION,
    dbSslCa: e.DB_SSL_CA ?? null,
  }
}

export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]

export interface PoolOptions {
  // desactivar si el pooler no acepta opciones de arranque
  forceUtcOption?: boolean
  sslCa?: string
}

// Prisma lee las fechas sin zona como UTC, así que la sesión tiene que estar en UTC
export function createPrisma(databaseUrl: string, opts: PoolOptions = {}): PrismaClient {
  const { forceUtcOption = true, sslCa } = opts
  let connectionString = databaseUrl
  let ssl: pg.PoolConfig['ssl']
  if (sslCa) {
    const url = new URL(databaseUrl)
    url.searchParams.delete('sslmode')
    connectionString = url.toString()
    ssl = { ca: sslCa.replace(/\\n/g, '\n'), rejectUnauthorized: true }
  }
  const pool = new pg.Pool({ connectionString, ssl, ...(forceUtcOption ? { options: '-c timezone=UTC' } : {}) })
  return new PrismaClient({ adapter: new PrismaPg(pool) })
}

// candados de transacción; las claves van ordenadas para no provocar deadlocks
export async function advisoryLocks(tx: Tx, keys: string[]): Promise<void> {
  for (const key of [...new Set(keys)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
  }
}

export const TX_OPTIONS = { maxWait: 15_000, timeout: 20_000 } as const
