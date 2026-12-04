import axios, { type AxiosResponse } from 'axios'
import { z, type ZodType } from 'zod'

export type Role = 'CUSTOMER' | 'ADVISOR'
export type Status = 'PENDING' | 'CONFIRMED' | 'CANCELLED'
export type WorkshopStatus = 'NOT_REQUIRED' | 'PENDING' | 'SYNCED' | 'FAILED'

export interface User {
  id: string
  name: string
  email: string
  role: Role
  agencyId: string | null
}
export interface Me extends User {
  agency: { id: string; name: string; timezone: string } | null
}
export interface Agency {
  id: string
  name: string
  address: string
  timezone: string
  slotMinutes: number
  schedules: { weekday: number; opensAt: string; closesAt: string; capacity: number }[]
}
export interface Service {
  id: string
  name: string
  description: string | null
}
export interface Vehicle {
  id: string
  vin: string | null
  plates: string | null
  make: string
  model: string
  year: number | null
}
export interface Slot {
  startsAt: string
  time: string
  capacity: number
  booked: number
  available: number
  bookable: boolean
}
export interface Availability {
  agencyId: string
  date: string
  timezone: string
  slots: Slot[]
}
export interface AppEvent {
  id: string
  type: 'CREATED' | 'CONFIRMED' | 'RESCHEDULED' | 'CANCELLED' | 'WORKSHOP_SYNCED' | 'WORKSHOP_FAILED'
  actorName: string
  actorRole: Role | null
  fromStatus: Status | null
  toStatus: Status | null
  fromStartsAt: string | null
  toStartsAt: string | null
  note: string | null
  createdAt: string
}
export interface Appointment {
  id: string
  status: Status
  startsAt: string
  notes: string | null
  createdAt: string
  agency: { id: string; name: string; address: string; timezone: string }
  vehicle: Vehicle
  service: { id: string; name: string }
  customer?: { id: string; name: string; email: string; phone: string | null }
  workshop?: {
    status: WorkshopStatus
    ref: string | null
    attempts: number
    lastError: string | null
    syncedAt: string | null
    nextAttemptAt: string | null
  }
  events?: AppEvent[]
  reminders?: { status: 'PENDING' | 'SENT' | 'FAILED'; dueAt: string; sentAt: string | null; attempts: number; lastError: string | null }[]
  notifications?: { channel: string; recipient: string; body: string; createdAt: string }[]
}

export const SESSION_COOKIE = 'citas_session'

export const homeFor = (role: Role) => (role === 'ADVISOR' ? '/asesor' : '/cliente')

const cache = new Map<string, Intl.DateTimeFormat>()
const fmt = (tz: string, key: string, opts: Intl.DateTimeFormatOptions) => {
  const k = `${tz}|${key}`
  if (!cache.has(k)) cache.set(k, new Intl.DateTimeFormat('es-MX', { timeZone: tz, ...opts }))
  return cache.get(k)!
}

export const fmtDay = (iso: string, tz: string) => fmt(tz, 'day', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso))
export const fmtShortDay = (iso: string, tz: string) => fmt(tz, 'short', { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(iso))
export const fmtTime = (iso: string, tz: string) => fmt(tz, 'time', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso))
export const fmtStamp = (iso: string, tz?: string) =>
  new Intl.DateTimeFormat('es-MX', { timeZone: tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso))
// para <input type="date">
export const localDate = (iso: string | Date, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(typeof iso === 'string' ? new Date(iso) : iso)

export const vehicleLabel = (v: Vehicle) => `${v.make} ${v.model}${v.year ? ` ${v.year}` : ''}`
export const vehicleId = (v: Vehicle) => v.plates ?? v.vin ?? ''

export const WEEKDAYS = ['', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb', 'dom']
export function hoursSummary(schedules: { weekday: number; opensAt: string; closesAt: string }[]): string {
  const groups = new Map<string, number[]>()
  for (const s of schedules) groups.set(`${s.opensAt}–${s.closesAt}`, [...(groups.get(`${s.opensAt}–${s.closesAt}`) ?? []), s.weekday])
  return [...groups.entries()]
    .map(([hours, days]) => {
      const d = [...days].sort((a, b) => a - b)
      const contiguous = d.length > 2 && d.every((x, i) => i === 0 || x === d[i - 1] + 1)
      return `${contiguous ? `${WEEKDAYS[d[0]]}–${WEEKDAYS[d[d.length - 1]]}` : d.map((x) => WEEKDAYS[x]).join(', ')} ${hours}`
    })
    .join(' · ')
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fields: Record<string, string> = {},
  ) {
    super(message)
  }
}

// la cookie httpOnly viaja sola, aquí nunca se ve el token

let onUnauthorized: () => void = () => {}
export const setUnauthorizedHandler = (fn: () => void) => (onUnauthorized = fn)

// los errores HTTP se manejan abajo para convertirlos en ApiError con los campos de la API
const http = axios.create({ baseURL: '/api', validateStatus: () => true })

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: AxiosResponse
  try {
    res = await http.request({ method, url: path, data: body })
  } catch {
    throw new ApiError(0, 'NETWORK', 'No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.')
  }
  const data = res.data && typeof res.data === 'object' ? res.data : {}
  if (res.status >= 400) {
    if (res.status === 401 && path !== '/auth/login') onUnauthorized()
    throw new ApiError(res.status, data.error ?? 'ERROR', data.message ?? 'Ocurrió un error inesperado', data.fields ?? {})
  }
  return data as T
}

const q = (params: Record<string, string | undefined>) => {
  const s = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString()
  return s ? `?${s}` : ''
}

export const api = {
  login: (email: string, password: string) => request<{ user: User }>('POST', '/auth/login', { email, password }),
  register: (b: { name: string; email: string; password: string; phone?: string }) => request<{ user: User }>('POST', '/auth/register', b),
  logout: () => request<void>('POST', '/auth/logout'),
  me: () => request<Me>('GET', '/me'),
  agencies: () => request<Agency[]>('GET', '/agencies'),
  services: () => request<Service[]>('GET', '/services'),
  availability: (agencyId: string, date: string) => request<Availability>('GET', `/agencies/${agencyId}/availability${q({ date })}`),
  vehicles: () => request<Vehicle[]>('GET', '/vehicles'),
  addVehicle: (b: { vin?: string; plates?: string; make: string; model: string; year?: number }) => request<Vehicle>('POST', '/vehicles', b),
  book: (b: { agencyId: string; vehicleId: string; serviceId: string; startsAt: string; notes?: string }) => request<Appointment>('POST', '/appointments', b),
  mine: () => request<Appointment[]>('GET', '/appointments/mine'),
  cancelMine: (id: string) => request<Appointment>('POST', `/appointments/${id}/cancel`, {}),
  advisorList: (p: { date?: string; status?: string }) => request<Appointment[]>('GET', `/advisor/appointments${q(p)}`),
  advisorGet: (id: string) => request<Appointment>('GET', `/advisor/appointments/${id}`),
  confirm: (id: string) => request<Appointment>('POST', `/advisor/appointments/${id}/confirm`, {}),
  reschedule: (id: string, startsAt: string, note?: string) => request<Appointment>('POST', `/advisor/appointments/${id}/reschedule`, { startsAt, note }),
  cancel: (id: string, reason?: string) => request<Appointment>('POST', `/advisor/appointments/${id}/cancel`, { reason }),
  retryWorkshop: (id: string) => request<Appointment>('POST', `/advisor/appointments/${id}/workshop/retry`, {}),
}

// mismas reglas que el backend, solo para avisar antes de enviar

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/  // sin I, O ni Q
const PLATES = /^[A-Z0-9]{5,8}$/

const email = z.string().trim().toLowerCase().min(1, 'Escribe tu correo').email('Correo inválido').max(254, 'Correo demasiado largo')

const phone = z
  .string()
  .trim()
  .regex(/^\+?[\d\s()-]+$/, 'Teléfono inválido')
  .refine((s) => {
    const digits = s.replace(/\D/g, '').length
    return digits >= 7 && digits <= 15
  }, 'El teléfono debe tener entre 7 y 15 dígitos')

const optionalText = (max: number, label = 'El texto') =>
  z
    .string()
    .trim()
    .max(max, `${label} debe tener como máximo ${max} caracteres`)
    .transform((s) => (s ? s : undefined))

export const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Escribe tu contraseña'),
})

export const registerSchema = z.object({
  name: z.string().trim().min(2, 'Escribe tu nombre (al menos 2 caracteres)').max(100, 'Nombre demasiado largo'),
  phone: z
    .string()
    .trim()
    .transform((s) => (s ? s : undefined))
    .pipe(phone.optional()),
  email,
  password: z
    .string()
    .min(8, 'Debe tener al menos 8 caracteres')
    .max(72, 'Debe tener como máximo 72 caracteres')
    .refine((s) => /[A-Za-z]/.test(s) && /\d/.test(s), 'Debe incluir al menos una letra y un número'),
})

export const vehicleSchema = z
  .object({
    plates: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase().replace(/[\s-]/g, '') || undefined),
    vin: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase() || undefined),
    make: z.string().trim().min(1, 'Escribe la marca').max(50, 'Máximo 50 caracteres'),
    model: z.string().trim().min(1, 'Escribe el modelo').max(50, 'Máximo 50 caracteres'),
    year: z
      .string()
      .trim()
      .transform((s) => (s ? Number(s) : undefined))
      .pipe(
        z
          .number({ invalid_type_error: 'Escribe el año con números' })
          .int('Escribe el año con números')
          .min(1950, 'El año debe ser 1950 o posterior')
          .refine((y) => y <= new Date().getFullYear() + 1, 'Año demasiado lejano en el futuro')
          .optional(),
      ),
  })
  .superRefine((v, ctx) => {
    if (!v.vin && !v.plates) ctx.addIssue({ code: 'custom', message: 'Indica el VIN o las placas', path: ['plates'] })
    if (v.vin && !VIN.test(v.vin)) ctx.addIssue({ code: 'custom', message: 'El VIN debe tener 17 caracteres (sin I, O ni Q)', path: ['vin'] })
    if (v.plates && !PLATES.test(v.plates)) ctx.addIssue({ code: 'custom', message: 'Placas inválidas (5 a 8 letras o números)', path: ['plates'] })
  })

export const bookingSchema = z.object({
  agencyId: z.string().min(1, 'Elige una agencia'),
  vehicleId: z.string().min(1, 'Elige o registra un vehículo'),
  serviceId: z.string().min(1, 'Elige un servicio'),
  startsAt: z.string().min(1, 'Elige un horario'),
  notes: optionalText(500, 'El comentario'),
})

export const cancelSchema = z.object({ reason: optionalText(300, 'El motivo') })
export const rescheduleSchema = z.object({
  startsAt: z.string().min(1, 'Elige el nuevo horario'),
  note: optionalText(300, 'La nota'),
})

export type FieldErrors = Record<string, string>

export function validate<T>(schema: ZodType<T, z.ZodTypeDef, unknown>, input: unknown): { data: T; errors: null } | { data: null; errors: FieldErrors } {
  const r = schema.safeParse(input)
  if (r.success) return { data: r.data, errors: null }
  const errors: FieldErrors = {}
  for (const issue of r.error.issues) errors[issue.path.join('.') || '_'] ??= issue.message
  return { data: null, errors }
}
