# Citas de servicio multiagencia

Primera versión funcional para que los clientes de un grupo automotriz agenden citas de servicio en varias agencias, y para que cada asesor gestione solo las de su agencia.

- **Cliente:** elige agencia, vehículo (VIN o placas), servicio, fecha y hora. Ve la ocupación real de cada franja.
- **Asesor:** ve únicamente las citas de su agencia; puede confirmarlas, reprogramarlas o cancelarlas, con historial de cambios.
- **Una franja nunca se sobrevende**, aunque dos personas reserven al mismo tiempo (hay pruebas que lo demuestran).
- **Recordatorio simulado** mediante una cola en base de datos y un worker; queda registrado el "envío".
- **Sistema de taller simulado** que a veces tarda o falla; la app lo tolera con timeouts, reintentos y sin bloquear al usuario.

**Stack:** TypeScript, Node 22 + Express 5, PostgreSQL 16, Prisma 6, zod, axios, Next.js 15 (React 19) + Tailwind CSS 4 + react-icons + Blobatar (avatares); bun como gestor de paquetes.

---

## Levantar el proyecto (un solo comando)

Requisitos: Docker con el plugin Compose.

```bash
docker compose up --build
```

Cuando termine de arrancar:

| Qué | Dónde |
|---|---|
| Aplicación web (cliente y asesor) | http://localhost:8080 |
| API | http://localhost:3000/api/health |
| Taller simulado | http://localhost:4100/orders |

El primer arranque migra la base de datos y carga datos de demostración (3 agencias, servicios, usuarios y algunas citas). Es idempotente: reiniciar no duplica nada. Para empezar de cero: `docker compose down -v`.

### Usuarios de prueba

Contraseña de todos: **`Demo1234!`**. En la pantalla de inicio, la sección *Cuentas de demostración* entra con **un clic** con cualquiera de ellos.

| Rol | Correo | Agencia |
|---|---|---|
| Cliente | `cliente1@demo.com` (Carla Mendoza) | — |
| Cliente | `cliente2@demo.com` (Diego Herrera) | — |
| Asesor | `asesor.tijuana@demo.com` | Agencia Tijuana Centro (franjas de 60 min, capacidad 2; sáb. capacidad 1) |
| Asesor | `asesor.guadalajara@demo.com` | Agencia Guadalajara Providencia (franjas de 30 min, capacidad 3) |
| Asesor | `asesor.monterrey@demo.com` | Agencia Monterrey Cumbres (franjas de 60 min, capacidad 2, abre sábados) |

Los clientes también pueden crear su cuenta desde la pantalla de inicio.

---

## Recorrido sugerido de la demo (≈5 min)

1. **Cliente** (*Diego Herrera* en las cuentas de demostración): *Agendar cita* → Agencia Tijuana Centro → elige el día de las citas sembradas (pasado mañana, o el siguiente día entre semana): la franja de las 10:00 aparece **Llena** (2 de 2). Elige otra franja, agenda con el vehículo libre y mira *Mis citas*. (Un vehículo solo puede tener una cita activa a la vez; los otros dos ya tienen una.)
2. **Aislamiento:** entra como `asesor.guadalajara@demo.com`: no ve la cita que acabas de crear en Tijuana. Entra como `asesor.tijuana@demo.com`: sí.
3. **Asesor Tijuana:** abre la cita nueva → *Confirmar cita*. Aparece la insignia **Taller: enviando** y, en unos segundos, **Taller: OT-…** (con reintentos visibles si el taller falla; el historial registra la orden).
4. **Reprogramar** la cita a otra franja (el tablero marca la ocupación) y revisa el **Historial** (quién, qué, cuándo).
5. **Recordatorio:** `asesor.monterrey@demo.com` tiene una cita sembrada que cae dentro de las próximas 24 h: en su detalle se ve **"Recordatorio al cliente"** ya enviado, con el mensaje simulado. (Si el próximo hueco de esa agencia queda a más de 24 h, el recordatorio aparece como programado.)
6. **Taller caído:** pon al taller en modo desastre y confirma otra cita; la confirmación responde de inmediato y la sincronización queda reintentando hasta agotar intentos (entonces se ofrece *Reintentar envío al taller*):

   ```bash
   # 100 % de fallas
   curl -X POST localhost:4100/chaos -H 'content-type: application/json' -d '{"failRate":1,"slowRate":0}'
   # volver al comportamiento por defecto (30 % fallas, 20 % lento)
   curl -X POST localhost:4100/chaos -H 'content-type: application/json' -d '{"failRate":0.3,"slowRate":0.2}'
   # ver las órdenes que el taller sí recibió
   curl localhost:4100/orders
   ```

   Logs útiles: `docker compose logs -f worker workshop`.

---

## Pruebas automatizadas

62 pruebas contra **PostgreSQL real** (no mocks de base de datos), en una base separada `citas_test`:

```bash
docker compose --profile test run --rm test
```

Cubren, entre otras:

- **No sobreventa** (`test/citas.test.ts`): 20 clientes reservando a la vez una franja de capacidad 2 → exactamente 2 lo logran; 40 intentos sobre capacidad 1 → 1; reprogramaciones concurrentes hacia un solo lugar; doble clic del mismo cliente; cancelar libera el lugar.
- **Aislamiento entre agencias** (`test/citas.test.ts`): un asesor no ve, confirma, reprograma, cancela ni reintenta citas de otra agencia (404, igual que si no existieran); tampoco entre clientes ni entre roles.
- **Tolerancia al taller** (`test/procesos.test.ts`): taller caído, backoff, agotamiento de intentos, error 4xx, respuesta perdida por timeout sin duplicar la orden, cambios "en vuelo", dos workers a la vez y el cliente HTTP contra el simulador real.
- **Recordatorios**, **historial**, **franjas/zonas horarias** y **UTC de la sesión de base de datos**.
- **Validación con zod** (`test/api.test.ts`): errores por campo en español, ids con caracteres no permitidos (y aceptación de ids legibles como los de la semilla), fechas inexistentes, campos no permitidos (p. ej. auto-asignarse `role`), límites de contraseña, normalización de placas y correo, JSON mal formado, variables de entorno inválidas y ajustes del simulador fuera de rango.

Las pruebas de sobreventa y aislamiento se verificaron por mutación: quitando el candado de la franja o el filtro por agencia, fallan.

Sin Docker (necesitas un PostgreSQL con una base cuyo nombre termine en `_test`):

```bash
cd backend && bun install && bunx prisma generate
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/citas_test bun run test
```

---

## Desarrollo local sin Docker

```bash
# 1) Base de datos
createdb citas
cd backend && bun install
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/citas
bunx prisma generate && bunx prisma migrate deploy
bun run build && node dist/seed.js

# 2) Procesos (cada uno en su terminal)
node dist/server.js workshop         # taller simulado  :4100
node dist/server.js worker           # recordatorios + sincronización con el taller
bun run dev                          # API              :3000

# 3) Frontend
cd ../frontend && bun install && bun run dev    # http://localhost:3001 (Next.js reenvía /api a :3000)
```

Variables de entorno: ver [`.env.example`](.env.example).

---

## Demo

La demo se entrega en **video** (el enunciado lo permite en lugar de un despliegue): <ENLACE AL VIDEO>

### Usar Supabase como base de datos (opcional)

La app funciona con cualquier PostgreSQL 16; para apuntarla a un proyecto de Supabase basta cambiar `DATABASE_URL`:

1. En Supabase (SQL Editor): `ALTER DATABASE postgres SET timezone TO 'UTC';`
2. Usa la cadena del **Session pooler** (puerto 5432). Opcional: pega el certificado CA en `DB_SSL_CA` para verificar la conexión SSL.
3. Arranca el backend con esa `DATABASE_URL` (ver "Sin Docker"): migra y siembra los mismos datos de demostración.

---

## Arquitectura

```
                 ┌──────────── docker compose ────────────┐
 navegador ──► web (Next.js) ──/api──►  api (Express)  ──►  db (PostgreSQL)
                 :8080                   :3000      ▲         ▲
                                                    │         │
                              worker ───────────────┴─────────┘   (misma imagen, otro proceso)
                                │  ├─ recordatorios vencidos → "WhatsApp" simulado + bitácora
                                │  └─ citas pendientes de sincronizar ──HTTP, timeout 3 s──► workshop (simulador)
                                                                                          lento / 503 / respuestas perdidas
```

```
backend/
  prisma/            schema.prisma + migraciones SQL (0001 tablas, 0002 restricciones)
  src/
    config.ts        variables de entorno, conexión Prisma y candados
    domain.ts        reglas de negocio: citas, franjas, recordatorios, taller
    api.ts           Express: validación, rutas, errores y el simulador del taller
    server.ts        arranque: API, worker o simulador (según el argumento)
    seed.ts          datos demo
  test/              helpers + citas, procesos y api (PostgreSQL real)
frontend/src/
  app/               rutas: /login, (panel)/asesor, (panel)/cliente
  components/        Login, Customer, Advisor, ui (componentes, sesión y encabezado)
  lib.ts             tipos, cliente de la API, formatos y esquemas zod
  session.ts         getMe() para los Server Components
docker-compose.yml   db + api + worker + workshop + web (+ test con --profile test)
```

### API (resumen)

Todas bajo `/api`. Autenticación: cookie `httpOnly` `citas_session` con un JWT, que ponen `POST /auth/login` y `POST /auth/register` y borra `POST /auth/logout`.

| Método y ruta | Rol | Descripción |
|---|---|---|
| `POST /auth/login`, `POST /auth/register`, `GET /me` | — | Sesión; el registro crea clientes |
| `GET /agencies`, `GET /services` | público | Catálogo con horarios y capacidad |
| `GET /agencies/:id/availability?date=AAAA-MM-DD` | autenticado | Franjas del día: capacidad, ocupadas, libres |
| `GET/POST /vehicles` | cliente | Vehículos propios (VIN de 17 caracteres o placas) |
| `POST /appointments` | cliente | Agendar (`agencyId, vehicleId, serviceId, startsAt`) |
| `GET /appointments/mine`, `GET /appointments/:id`, `POST /appointments/:id/cancel` | cliente | Sus citas |
| `GET /advisor/appointments?date=&status=` | asesor | Citas **de su agencia** |
| `GET /advisor/appointments/:id` | asesor | Detalle, historial, recordatorio y estado del taller |
| `POST /advisor/appointments/:id/confirm \| reschedule \| cancel` | asesor | Gestión con historial |
| `POST /advisor/appointments/:id/workshop/retry` | asesor | Reintento manual si la sincronización agotó intentos |

Errores: `{ "error": "SLOT_FULL", "message": "..." }` con 400/401/403/404/409/422.
