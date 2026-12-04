import { buildApp, listen, buildWorkshopSim } from './api'
import { loadConfig } from './config'
import { buildDeps, processReminders, type Deps, processWorkshopSync } from './domain'

// node dist/server.js [worker|workshop], sin argumento arranca la API
const mode = process.argv[2] ?? 'api'

// dos loops separados para que un taller lento no atrase los recordatorios
function startWorkers(deps: Deps): () => void {
  const loop = (name: string, job: () => Promise<Record<string, number>>) => {
    let running = false
    const tick = async () => {
      if (running) return
      running = true
      try {
        const r = await job()
        if (r.claimed > 0) console.log(`[worker:${name}]`, JSON.stringify(r))
      } catch (err) {
        console.error(`[worker:${name}] error`, err)
      } finally {
        running = false
      }
    }
    void tick()
    return setInterval(tick, deps.config.workerTickMs)
  }
  const timers = [
    loop('recordatorios', () => processReminders(deps) as unknown as Promise<Record<string, number>>),
    loop('taller', () => processWorkshopSync(deps) as unknown as Promise<Record<string, number>>),
  ]
  console.log(`[worker] iniciado (cada ${deps.config.workerTickMs} ms)`)
  return () => timers.forEach(clearInterval)
}

const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d)

if (mode === 'workshop') {
  const sim = buildWorkshopSim({
    failRate: n(process.env.SIM_FAIL_RATE, 0.3),
    slowRate: n(process.env.SIM_SLOW_RATE, 0.2),
    slowMs: n(process.env.SIM_SLOW_MS, 6000),
    baseLatencyMs: n(process.env.SIM_BASE_LATENCY_MS, 300),
  })
  await listen(sim, n(process.env.PORT, 4100), '0.0.0.0')
  console.log('[taller-sim] escuchando; ajusta el caos con POST /chaos')
} else if (mode === 'worker') {
  const deps = buildDeps(loadConfig())
  const stop = startWorkers(deps)
  const shutdown = async () => {
    stop()
    await deps.prisma.$disconnect()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} else if (mode === 'api') {
  const config = loadConfig()
  const deps = buildDeps(config)
  const app = buildApp(deps, { logger: true })
  const server = await listen(app, config.port, '0.0.0.0')
  console.log(`[api] escuchando en el puerto ${config.port}`)

  const shutdown = async () => {
    await server.close()
    await deps.prisma.$disconnect()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} else {
  console.error(`Modo desconocido "${mode}". Usa: api | worker | workshop`)
  process.exit(1)
}
