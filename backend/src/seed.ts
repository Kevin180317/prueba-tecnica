import bcrypt from 'bcryptjs'
import type { PrismaClient } from '@prisma/client'
import { DateTime } from 'luxon'
import { loadConfig } from './config'
import {
  buildDeps,
  confirmAppointment,
  createAppointment,
  slotsForDate,
  todayLocal,
  type Actor,
  type Deps,
} from './domain'

export const DEMO_PASSWORD = 'Demo1234!'

const AGENCIES = [
  {
    id: 'agencia-tijuana',
    name: 'Agencia Tijuana Centro',
    address: 'Av. Revolución 1200, Zona Centro, Tijuana, B.C.',
    timezone: 'America/Tijuana',
    slotMinutes: 60,
    schedules: [
      ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '09:00', closesAt: '18:00', capacity: 2 })),
      { weekday: 6, opensAt: '09:00', closesAt: '14:00', capacity: 1 },
    ],
  },
  {
    id: 'agencia-guadalajara',
    name: 'Agencia Guadalajara Providencia',
    address: 'Av. Pablo Neruda 2085, Col. Providencia, Guadalajara, Jal.',
    timezone: 'America/Mexico_City',
    slotMinutes: 30,
    schedules: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '08:00', closesAt: '17:00', capacity: 3 })),
  },
  {
    id: 'agencia-monterrey',
    name: 'Agencia Monterrey Cumbres',
    address: 'Av. Paseo de los Leones 900, Col. Cumbres, Monterrey, N.L.',
    timezone: 'America/Monterrey',
    slotMinutes: 60,
    schedules: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '08:30', closesAt: '17:30', capacity: 2 })),
  },
]

const SERVICES = [
  ['Cambio de aceite y filtro', 'Aceite sintético y filtro nuevo'],
  ['Servicio de 10,000 km', 'Revisión de niveles, filtros y puntos de seguridad'],
  ['Revisión de frenos', 'Balatas, discos y líquido'],
  ['Alineación y balanceo', 'Cuatro ruedas'],
  ['Diagnóstico general', 'Escaneo electrónico y revisión visual'],
]

export async function seed(prisma: PrismaClient, deps?: Deps) {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, deps?.config.bcryptCost ?? 10)

  for (const a of AGENCIES) {
    const { schedules, ...data } = a
    await prisma.agency.upsert({ where: { id: a.id }, update: data, create: data })
    for (const s of schedules) {
      await prisma.agencySchedule.upsert({
        where: { agencyId_weekday: { agencyId: a.id, weekday: s.weekday } },
        update: s,
        create: { ...s, agencyId: a.id },
      })
    }
  }
  for (const [name, description] of SERVICES) {
    await prisma.service.upsert({ where: { name }, update: { description, active: true }, create: { name, description } })
  }

  const users = [
    { email: 'asesor.tijuana@demo.com', name: 'Ana Ruiz (Tijuana)', role: 'ADVISOR' as const, agencyId: 'agencia-tijuana', phone: null },
    { email: 'asesor.guadalajara@demo.com', name: 'Luis Prado (Guadalajara)', role: 'ADVISOR' as const, agencyId: 'agencia-guadalajara', phone: null },
    { email: 'asesor.monterrey@demo.com', name: 'Marta Salas (Monterrey)', role: 'ADVISOR' as const, agencyId: 'agencia-monterrey', phone: null },
    { email: 'cliente1@demo.com', name: 'Carla Mendoza', role: 'CUSTOMER' as const, agencyId: null, phone: '+52 664 555 0101' },
    { email: 'cliente2@demo.com', name: 'Diego Herrera', role: 'CUSTOMER' as const, agencyId: null, phone: '+52 33 5555 0202' },
  ]
  const byEmail: Record<string, Actor> = {}
  for (const u of users) {
    const row = await prisma.user.upsert({ where: { email: u.email }, update: { name: u.name, agencyId: u.agencyId }, create: { ...u, passwordHash } })
    byEmail[u.email] = { id: row.id, name: row.name, role: row.role, agencyId: row.agencyId }
  }

  const vehicles = [
    { owner: 'cliente1@demo.com', vin: '3VWFE21C04M000001', plates: 'ABC123D', make: 'Volkswagen', model: 'Jetta', year: 2021 },
    { owner: 'cliente1@demo.com', vin: null, plates: 'XYZ987A', make: 'Mazda', model: 'CX-5', year: 2019 },
    { owner: 'cliente2@demo.com', vin: '1HGCM82633A004352', plates: null, make: 'Honda', model: 'Accord', year: 2018 },
    { owner: 'cliente2@demo.com', vin: null, plates: 'LMN456B', make: 'Nissan', model: 'Versa', year: 2022 },
    // vehículos sin cita para poder agendar en la demo
    { owner: 'cliente1@demo.com', vin: null, plates: 'JKL321C', make: 'Toyota', model: 'Corolla', year: 2020 },
    { owner: 'cliente2@demo.com', vin: null, plates: 'QRS654E', make: 'Chevrolet', model: 'Aveo', year: 2017 },
  ]
  const vehicleIds: string[] = []
  for (const v of vehicles) {
    const { owner, ...data } = v
    const existing = await prisma.vehicle.findFirst({ where: { OR: [...(v.vin ? [{ vin: v.vin }] : []), ...(v.plates ? [{ plates: v.plates }] : [])] } })
    const row = existing ?? (await prisma.vehicle.create({ data: { ...data, ownerId: byEmail[owner].id } }))
    vehicleIds.push(row.id)
  }

  // citas de ejemplo, solo con la base vacía
  if (deps && deps.config.seedDemoAppointments && (await prisma.appointment.count()) === 0) {
    const service = (await prisma.service.findFirst({ where: { name: SERVICES[0][0] } }))!
    const slotFor = (agencyId: string) => {
      const a = AGENCIES.find((x) => x.id === agencyId)!
      let day = DateTime.fromISO(todayLocal(a.timezone)).plus({ days: 2 })
      for (let i = 0; i < 14; i++, day = day.plus({ days: 1 })) {
        // día entre semana (capacidad >= 2) para mostrar una franja llena
        const slots = slotsForDate(a, day.toISODate()!).filter((s) => s.capacity >= 2)
        if (slots.length) return slots.find((s) => s.localTime === '10:00') ?? slots[0]
      }
      throw new Error('sin franjas')
    }
    const tj = slotFor('agencia-tijuana')
    const gdl = slotFor('agencia-guadalajara')
    const c1 = byEmail['cliente1@demo.com']
    const c2 = byEmail['cliente2@demo.com']
    await createAppointment(deps, c1, { agencyId: 'agencia-tijuana', vehicleId: vehicleIds[0], serviceId: service.id, startsAt: tj.startsAt })
    const a2 = await createAppointment(deps, c2, { agencyId: 'agencia-tijuana', vehicleId: vehicleIds[2], serviceId: service.id, startsAt: tj.startsAt })
    await createAppointment(deps, c1, { agencyId: 'agencia-guadalajara', vehicleId: vehicleIds[1], serviceId: service.id, startsAt: gdl.startsAt })
    await confirmAppointment(deps, byEmail['asesor.tijuana@demo.com'], a2)

    // en menos de 24 h para que el worker mande su recordatorio en el primer ciclo
    const mty = AGENCIES.find((x) => x.id === 'agencia-monterrey')!
    const soon = (() => {
      const limit = Date.now() + deps.config.minBookingLeadMinutes * 60_000
      let day = DateTime.fromISO(todayLocal(mty.timezone))
      for (let i = 0; i < 4; i++, day = day.plus({ days: 1 })) {
        const first = slotsForDate(mty, day.toISODate()!).find((s) => s.startsAt.getTime() > limit)
        if (first) return first
      }
      return null
    })()
    if (soon) await createAppointment(deps, c2, { agencyId: 'agencia-monterrey', vehicleId: vehicleIds[3], serviceId: service.id, startsAt: soon.startsAt })
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig()
  const deps = buildDeps(config)
  seed(deps.prisma, deps)
    .then(() => console.log('[seed] listo'))
    .catch((e) => {
      console.error(e)
      process.exitCode = 1
    })
    .finally(() => deps.prisma.$disconnect())
}
