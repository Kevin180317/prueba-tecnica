'use client'

import { FiCalendar, FiCheck, FiClock, FiList, FiMapPin, FiPlus, FiSave, FiX } from 'react-icons/fi'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  api,
  fmtDay,
  fmtTime,
  hoursSummary,
  localDate,
  vehicleId,
  vehicleLabel,
  type Agency,
  type Appointment,
  type Availability,
  type Service,
  type Vehicle,
  bookingSchema,
  validate,
  vehicleSchema,
  type FieldErrors,
} from '@/lib'
import {
  Banner,
  Bay,
  BayBoard,
  Button,
  FieldError,
  LinkButton,
  StatusBadge,
  Step,
  WithIcon,
  apiFieldErrors,
  cx,
} from '@/components/ui'

const tabClass = (active: boolean) =>
  cx('inline-flex cursor-pointer items-center gap-2 rounded-t px-[1.1rem] py-[0.6rem] font-semibold', active ? 'bg-ink text-white' : 'text-ink-soft')
const pickRow = (selected: boolean) =>
  cx(
    'grid w-full cursor-pointer gap-[0.1rem] border-b border-l-[5px] border-b-line px-[0.8rem] py-[0.7rem] text-left hover:bg-white motion-safe:transition-colors',
    selected ? 'border-l-brand bg-white' : 'border-l-transparent',
  )

export function Customer() {
  const [tab, setTab] = useState<'book' | 'mine'>('book')
  const [flash, setFlash] = useState<string | null>(null)
  const tab_ = (t: typeof tab) => tabClass(t === tab)
  return (
    <>
      <nav className="mb-6 flex gap-[0.3rem] border-b-2 border-ink" aria-label="Secciones">
        <button className={tab_('book')} onClick={() => setTab('book')}>
          <FiCalendar aria-hidden /> Agendar cita
        </button>
        <button className={tab_('mine')} onClick={() => setTab('mine')}>
          <FiList aria-hidden /> Mis citas
        </button>
      </nav>
      {flash && <Banner kind="ok" onClose={() => setFlash(null)}>{flash}</Banner>}
      {tab === 'book' ? (
        <Booking onBooked={(msg) => { setFlash(msg); setTab('mine') }} />
      ) : (
        <MyAppointments />
      )}
    </>
  )
}

function Booking({ onBooked }: { onBooked: (msg: string) => void }) {
  const [agencies, setAgencies] = useState<Agency[]>([])
  const [services, setServices] = useState<Service[]>([])
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [agencyId, setAgencyId] = useState('')
  const [vehicleSel, setVehicleSel] = useState('')
  const [serviceId, setServiceId] = useState('')
  const [date, setDate] = useState('')
  const [avail, setAvail] = useState<Availability | null>(null)
  const [loadingSlots, setLoadingSlots] = useState(false)
  const [slot, setSlot] = useState<string | null>(null)
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [addingVehicle, setAddingVehicle] = useState(false)
  const [fields, setFields] = useState<FieldErrors>({})

  const agency = agencies.find((a) => a.id === agencyId)

  useEffect(() => {
    Promise.all([api.agencies(), api.services(), api.vehicles()])
      .then(([a, s, v]) => {
        setAgencies(a)
        setServices(s)
        setVehicles(v)
        if (v.length) setVehicleSel(v[0].id)
        else setAddingVehicle(true)
      })
      .catch((e) => setError(e.message))
  }, [])

  const chooseAgency = (a: Agency) => {
    setAgencyId(a.id)
    setSlot(null)
    // por omisión: mañana en la zona de la agencia
    setDate(localDate(new Date(Date.now() + 24 * 3600_000), a.timezone))
  }

  const loadSlots = useCallback(async () => {
    if (!agencyId || !date) return
    setLoadingSlots(true)
    try {
      setAvail(await api.availability(agencyId, date))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoadingSlots(false)
    }
  }, [agencyId, date])

  useEffect(() => {
    void loadSlots()
  }, [loadSlots])

  const chosenSlot = avail?.slots.find((s) => s.startsAt === slot)
  const ready = agencyId && vehicleSel && serviceId && slot && !addingVehicle
  const vehicle = vehicles.find((v) => v.id === vehicleSel)

  async function submit() {
    if (!ready) return
    setError(null)
    const v = validate(bookingSchema, { agencyId, vehicleId: vehicleSel, serviceId, startsAt: slot ?? '', notes })
    setFields(v.errors ?? {})
    if (!v.data) return
    setBusy(true)
    try {
      const appt = await api.book(v.data)
      onBooked(`Cita solicitada para el ${fmtDay(appt.startsAt, appt.agency.timezone)} a las ${fmtTime(appt.startsAt, appt.agency.timezone)} en ${appt.agency.name}. Un asesor la confirmará.`)
    } catch (e) {
      setError((e as Error).message)
      setSlot(null)
      await loadSlots() // si la franja se llenó mientras elegías, el tablero se actualiza
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid grid-cols-1 items-start gap-8 wide:grid-cols-[1.15fr_1fr]">
      <div className="[&>section]:mb-[1.8rem]">
        {error && <Banner onClose={() => setError(null)}>{error}</Banner>}

        <section>
          <h2><Step n={1} />Agencia</h2>
          <ul className="border-t border-line">
            {agencies.map((a) => (
              <li key={a.id}>
                <button type="button" className={pickRow(a.id === agencyId)} aria-pressed={a.id === agencyId} onClick={() => chooseAgency(a)}>
                  <strong>{a.name}</strong>
                  <WithIcon icon={FiMapPin} className="text-[0.9rem]">{a.address}</WithIcon>
                  <WithIcon icon={FiClock} className="text-[0.9rem] text-ink-soft">{hoursSummary(a.schedules)}</WithIcon>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section>
          <h2><Step n={2} />Vehículo</h2>
          {vehicles.length > 0 && !addingVehicle && (
            <div className="flex flex-wrap items-center gap-[0.9rem]">
              <select value={vehicleSel} onChange={(e) => setVehicleSel(e.target.value)} aria-label="Vehículo">
                {vehicles.map((v) => (
                  <option key={v.id} value={v.id}>
                    {vehicleLabel(v)} · {vehicleId(v)}
                  </option>
                ))}
              </select>
              <LinkButton type="button" icon={FiPlus} onClick={() => setAddingVehicle(true)}>Agregar otro</LinkButton>
            </div>
          )}
          {addingVehicle && (
            <VehicleForm
              canCancel={vehicles.length > 0}
              onCancel={() => setAddingVehicle(false)}
              onCreated={(v) => {
                setVehicles((all) => [v, ...all])
                setVehicleSel(v.id)
                setAddingVehicle(false)
              }}
            />
          )}
        </section>

        <section>
          <h2><Step n={3} />Servicio</h2>
          <select value={serviceId} onChange={(e) => setServiceId(e.target.value)} aria-label="Servicio">
            <option value="">Elige un servicio…</option>
            {services.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
          {services.find((s) => s.id === serviceId)?.description && <p className="text-ink-soft">{services.find((s) => s.id === serviceId)!.description}</p>}
        </section>

        <section>
          <label>
            Comentarios para el asesor (opcional)
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} aria-invalid={!!fields.notes} />
            <FieldError msg={fields.notes} />
          </label>
        </section>
      </div>

      <aside className="rounded-[10px] border-[1.5px] border-ink bg-panel p-[1.3rem] wide:sticky wide:top-4">
        <h2><Step n={4} />Fecha y hora</h2>
        {!agency ? (
          <p className="text-ink-soft">Elige una agencia para ver sus horarios.</p>
        ) : (
          <>
            <label>
              Fecha
              <input type="date" value={date} min={localDate(new Date(), agency.timezone)} onChange={(e) => { setDate(e.target.value); setSlot(null) }} />
            </label>
            <div className="mb-[0.4rem] flex gap-[1.1rem] text-[0.85rem] text-ink-soft" aria-hidden="true">
              <span className="flex items-center gap-[0.3rem]"><Bay size="sm" taken /> ocupado</span>
              <span className="flex items-center gap-[0.3rem]"><Bay size="sm" /> libre</span>
            </div>
            <div aria-busy={loadingSlots}>
              {avail && avail.date === date ? <BayBoard slots={avail.slots} selected={slot} onSelect={(s) => setSlot(s.startsAt)} /> : <p className="text-ink-soft">Cargando horarios…</p>}
            </div>
          </>
        )}

        <div className="mt-2 border-t-2 border-ink pt-4">
          {chosenSlot && agency && vehicle ? (
            <p>
              <strong>{fmtDay(chosenSlot.startsAt, agency.timezone)}, {chosenSlot.time}</strong>
              <br />
              {agency.name} · {vehicleLabel(vehicle)}
            </p>
          ) : (
            <p className="text-ink-soft">Completa los cuatro pasos para agendar.</p>
          )}
          <Button variant="primary" icon={FiCheck} className="w-full" disabled={!ready || busy} onClick={submit}>
            {busy ? 'Agendando…' : 'Agendar cita'}
          </Button>
        </div>
      </aside>
    </div>
  )
}

function VehicleForm({ onCreated, onCancel, canCancel }: { onCreated: (v: Vehicle) => void; onCancel: () => void; canCancel: boolean }) {
  const [f, setF] = useState({ vin: '', plates: '', make: '', model: '', year: '' })
  const [error, setError] = useState<string | null>(null)
  const [fields, setFields] = useState<FieldErrors>({})
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value })

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const v = validate(vehicleSchema, f)  // normaliza placas y convierte el año
    setFields(v.errors ?? {})
    if (!v.data) return
    setBusy(true)
    try {
      onCreated(await api.addVehicle(v.data))
    } catch (err) {
      const server = apiFieldErrors(err)
      if (server) setFields(server)
      else setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <form className="rounded-md border border-line bg-panel p-4" onSubmit={save} noValidate>
      <p className="text-ink-soft">Identifica el vehículo con su VIN o con sus placas (basta uno).</p>
      <div className="grid grid-cols-1 gap-x-[0.9rem] wide:grid-cols-2">
        <label>Placas<input value={f.plates} onChange={set('plates')} placeholder="ABC-123-D" className="font-mono" aria-invalid={!!fields.plates} /><FieldError msg={fields.plates} /></label>
        <label>VIN<input value={f.vin} onChange={set('vin')} placeholder="17 caracteres" maxLength={17} className="font-mono" aria-invalid={!!fields.vin} /><FieldError msg={fields.vin} /></label>
        <label>Marca<input value={f.make} onChange={set('make')} aria-invalid={!!fields.make} /><FieldError msg={fields.make} /></label>
        <label>Modelo<input value={f.model} onChange={set('model')} aria-invalid={!!fields.model} /><FieldError msg={fields.model} /></label>
        <label>Año<input value={f.year} onChange={set('year')} inputMode="numeric" aria-invalid={!!fields.year} /><FieldError msg={fields.year} /></label>
      </div>
      {error && <Banner>{error}</Banner>}
      <div className="flex flex-wrap items-center gap-[0.9rem]">
        <Button icon={FiSave} disabled={busy}>Guardar vehículo</Button>
        {canCancel && <LinkButton type="button" onClick={onCancel}>Cancelar</LinkButton>}
      </div>
    </form>
  )
}

function MyAppointments() {
  const [items, setItems] = useState<Appointment[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)

  const load = useCallback(() => api.mine().then(setItems).catch((e) => setError(e.message)), [])
  useEffect(() => { void load() }, [load])

  const { upcoming, past } = useMemo(() => {
    const now = Date.now()
    const list = items ?? []
    return {
      upcoming: list.filter((a) => a.status !== 'CANCELLED' && new Date(a.startsAt).getTime() >= now).sort((a, b) => +new Date(a.startsAt) - +new Date(b.startsAt)),
      past: list.filter((a) => a.status === 'CANCELLED' || new Date(a.startsAt).getTime() < now),
    }
  }, [items])

  async function cancel(id: string) {
    try {
      await api.cancelMine(id)
      setConfirming(null)
      await load()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const row = (a: Appointment, canCancel: boolean) => (
    <li key={a.id} className="grid grid-cols-1 items-start gap-[0.4rem] border-b border-line px-[0.3rem] py-[0.9rem] wide:grid-cols-[11rem_1fr_auto] wide:gap-[1.2rem]">
      <div className="grid gap-[0.1rem]">
        <strong>{fmtDay(a.startsAt, a.agency.timezone)}</strong>
        <span className="text-[1.4rem] font-bold tabular-nums">{fmtTime(a.startsAt, a.agency.timezone)}</span>
      </div>
      <div className="grid gap-[0.1rem]">
        <strong>{a.service.name}</strong>
        <span>{vehicleLabel(a.vehicle)} · <span className="font-mono text-[0.9em]">{vehicleId(a.vehicle)}</span></span>
        <span className="text-ink-soft">{a.agency.name}</span>
      </div>
      <div className="grid justify-items-start gap-[0.4rem] wide:justify-items-end">
        <StatusBadge status={a.status} />
        {canCancel &&
          (confirming === a.id ? (
            <span className="flex flex-wrap items-center gap-[0.9rem]">
              <Button variant="danger" icon={FiX} onClick={() => cancel(a.id)}>Sí, cancelar</Button>
              <LinkButton onClick={() => setConfirming(null)}>Conservar</LinkButton>
            </span>
          ) : (
            <LinkButton icon={FiX} onClick={() => setConfirming(a.id)}>Cancelar cita</LinkButton>
          ))}
      </div>
    </li>
  )

  if (!items) return <p className="text-ink-soft">Cargando tus citas…</p>
  return (
    <div className="[&_h2]:mt-6">
      {error && <Banner onClose={() => setError(null)}>{error}</Banner>}
      <h2>Próximas</h2>
      {upcoming.length ? <ul className="border-t border-line">{upcoming.map((a) => row(a, true))}</ul> : <p className="text-ink-soft">No tienes citas próximas. Agenda una desde “Agendar cita”.</p>}
      {past.length > 0 && (
        <>
          <h2>Anteriores y canceladas</h2>
          <ul className="border-t border-line opacity-70">{past.map((a) => row(a, false))}</ul>
        </>
      )}
    </div>
  )
}
