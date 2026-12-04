'use client'

import { Blobatar } from '@blobatar/react'
import { FaWhatsapp } from 'react-icons/fa'
import { FiBell, FiCalendar, FiCheck, FiClock, FiPhone, FiRefreshCw, FiRepeat, FiRotateCcw, FiX } from 'react-icons/fi'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  api,
  fmtDay,
  fmtStamp,
  fmtTime,
  localDate,
  vehicleId,
  vehicleLabel,
  type Appointment,
  type Availability,
  type Status,
  cancelSchema,
  rescheduleSchema,
  validate,
  type FieldErrors,
} from '@/lib'
import {
  useMe,
  Banner,
  BayBoard,
  Button,
  FieldError,
  LinkButton,
  StatusBadge,
  Timeline,
  WithIcon,
  WorkshopBadge,
  cx,
} from '@/components/ui'

const row = 'flex flex-wrap items-center gap-[0.9rem]'
const panel = 'mb-2 rounded-md border border-line bg-white p-4'
const detailBox = 'rounded-[10px] border-[1.5px] border-ink bg-panel p-[1.3rem] wide:sticky wide:top-4 wide:max-h-[calc(100vh-2rem)] wide:overflow-auto'

export function Advisor() {
  const me = useMe()
  const tz = me.agency?.timezone ?? 'America/Mexico_City'
  const [date, setDate] = useState('') // vacío = de hoy en adelante
  const [status, setStatus] = useState<Status | ''>('')
  const [items, setItems] = useState<Appointment[] | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setItems(await api.advisorList({ date: date || undefined, status: status || undefined }))
    } catch (e) {
      setError((e as Error).message)
    }
  }, [date, status])

  useEffect(() => {
    void load()
    // refresco periódico: así se ve cómo avanza la sincronización con el taller
    const t = setInterval(load, 4000)
    return () => clearInterval(t)
  }, [load])

  const days = useMemo(() => {
    const groups = new Map<string, Appointment[]>()
    for (const a of items ?? []) {
      const k = localDate(a.startsAt, tz)
      groups.set(k, [...(groups.get(k) ?? []), a])
    }
    return [...groups.entries()]
  }, [items, tz])

  return (
    <div className={cx('grid grid-cols-1 gap-6', selectedId && 'items-start wide:grid-cols-[minmax(0,1fr)_26rem]')}>
      <section>
        <div className="mb-4 flex flex-wrap items-end gap-[1.2rem]">
          <h1 className="m-0 basis-full">Agenda de la agencia</h1>
          <label className="m-0">
            Día
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          {date && <LinkButton icon={FiRotateCcw} onClick={() => setDate('')}>Ver próximas</LinkButton>}
          <label className="m-0">
            Estado
            <select value={status} onChange={(e) => setStatus(e.target.value as Status | '')}>
              <option value="">Todos</option>
              <option value="PENDING">Por confirmar</option>
              <option value="CONFIRMED">Confirmadas</option>
              <option value="CANCELLED">Canceladas</option>
            </select>
          </label>
        </div>
        {error && <Banner onClose={() => setError(null)}>{error}</Banner>}
        {!items ? (
          <p className="text-ink-soft">Cargando agenda…</p>
        ) : days.length === 0 ? (
          <p className="text-ink-soft">No hay citas {date ? 'ese día' : 'próximas'} con estos filtros.</p>
        ) : (
          days.map(([day, list]) => (
            <div key={day}>
              <h2 className="mt-[1.4rem] border-b-2 border-ink pb-[0.3rem] first-letter:uppercase">{fmtDay(list[0].startsAt, tz)}</h2>
              <ul>
                {list.map((a) => (
                  <li key={a.id}>
                    <button
                      className={cx(
                        'grid w-full cursor-pointer grid-cols-[3.6rem_1fr] items-center gap-4 border-b border-l-[5px] border-b-line px-[0.6rem] py-[0.7rem] text-left hover:bg-white motion-safe:transition-colors wide:grid-cols-[4.2rem_1fr_auto]',
                        a.id === selectedId ? 'border-l-brand bg-white' : 'border-l-transparent',
                        a.status === 'CANCELLED' && 'opacity-55',
                      )}
                      onClick={() => setSelectedId(a.id)}
                    >
                      <span className="text-[1.1rem] font-bold tabular-nums">{fmtTime(a.startsAt, tz)}</span>
                      <span className="grid min-w-0 gap-[0.1rem]">
                        <strong className="flex items-center gap-2">
                          <Blobatar name={a.customer?.email ?? a.id} size={24} />
                          {a.customer?.name}
                        </strong>
                        <span className="text-[0.9rem] text-ink-soft">{a.service.name} · {vehicleLabel(a.vehicle)} · <span className="font-mono">{vehicleId(a.vehicle)}</span></span>
                      </span>
                      <span className="col-start-2 flex flex-wrap justify-start gap-[0.4rem] wide:col-start-auto wide:justify-end">
                        <StatusBadge status={a.status} />
                        {a.workshop && <WorkshopBadge w={a.workshop} />}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </section>

      {selectedId && <Detail key={selectedId} id={selectedId} agencyId={me.agencyId!} tz={tz} onClose={() => setSelectedId(null)} onChanged={load} />}
    </div>
  )
}

function Detail({ id, agencyId, tz, onClose, onChanged }: { id: string; agencyId: string; tz: string; onClose: () => void; onChanged: () => void }) {
  const [a, setA] = useState<Appointment | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<'view' | 'move' | 'cancel'>('view')
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState<string | undefined>()

  const refresh = useCallback(() => api.advisorGet(id).then(setA).catch((e) => setError(e.message)), [id])
  useEffect(() => {
    void refresh()
    const t = setInterval(refresh, 4000)
    return () => clearInterval(t)
  }, [refresh])

  async function act(fn: () => Promise<Appointment>) {
    setBusy(true)
    setError(null)
    try {
      setA(await fn())
      setMode('view')
      setReason('')
      onChanged()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!a) return <aside className={detailBox}><p className="text-ink-soft">Cargando…</p></aside>
  const active = a.status !== 'CANCELLED'

  return (
    <aside className={detailBox} aria-label="Detalle de la cita">
      <div className="flex items-start justify-between gap-4">
        <h2 className="flex items-center gap-3">
          <Blobatar name={a.customer?.email ?? a.id} size={40} />
          {a.customer?.name}
        </h2>
        <LinkButton icon={FiX} onClick={onClose}>Cerrar</LinkButton>
      </div>
      <p className="text-[1.05rem] first-letter:uppercase">
        {fmtDay(a.startsAt, tz)}, <strong>{fmtTime(a.startsAt, tz)}</strong>
      </p>
      <div className="mb-4 flex flex-wrap gap-[0.4rem]">
        <StatusBadge status={a.status} />
        {a.workshop && <WorkshopBadge w={a.workshop} />}
      </div>

      <dl className="mb-[1.2rem] grid grid-cols-[7rem_1fr] gap-x-[0.8rem] gap-y-[0.35rem] text-[0.95rem] [&_dd]:[overflow-wrap:anywhere] [&_dt]:text-ink-soft">
        <dt>Servicio</dt><dd>{a.service.name}</dd>
        <dt>Vehículo</dt><dd>{vehicleLabel(a.vehicle)}</dd>
        {a.vehicle.plates && (<><dt>Placas</dt><dd className="font-mono">{a.vehicle.plates}</dd></>)}
        {a.vehicle.vin && (<><dt>VIN</dt><dd className="font-mono">{a.vehicle.vin}</dd></>)}
        <dt>Contacto</dt><dd><WithIcon icon={FiPhone}>{a.customer?.phone ?? a.customer?.email}</WithIcon></dd>
        {a.notes && (<><dt>Comentarios</dt><dd>{a.notes}</dd></>)}
      </dl>

      {a.workshop?.status === 'FAILED' && (
        <div className="mb-4 rounded border-l-[5px] border-bad bg-bad-bg px-4 py-[0.8rem]">
          <p>No se pudo registrar la orden en el sistema del taller tras {a.workshop.attempts} intentos. La cita sigue vigente.</p>
          {a.workshop.lastError && <p className="text-ink-soft">{a.workshop.lastError}</p>}
          <Button icon={FiRefreshCw} disabled={busy} onClick={() => act(() => api.retryWorkshop(a.id))}>Reintentar envío al taller</Button>
        </div>
      )}
      {a.workshop?.status === 'PENDING' && a.workshop.lastError && <p className="text-ink-soft">Último intento con el taller: {a.workshop.lastError}. Se reintenta automáticamente.</p>}

      {error && <Banner onClose={() => setError(null)}>{error}</Banner>}

      {active && mode === 'view' && (
        <div className="mb-2 flex flex-wrap gap-[0.6rem]">
          {a.status === 'PENDING' && <Button variant="primary" icon={FiCheck} disabled={busy} onClick={() => act(() => api.confirm(a.id))}>Confirmar cita</Button>}
          <Button icon={FiRepeat} disabled={busy} onClick={() => setMode('move')}>Reprogramar</Button>
          <Button variant="dangerGhost" icon={FiX} disabled={busy} onClick={() => setMode('cancel')}>Cancelar cita</Button>
        </div>
      )}

      {active && mode === 'move' && (
        <Reschedule agencyId={agencyId} tz={tz} current={a.startsAt} busy={busy} onCancel={() => setMode('view')} onMove={(startsAt, note) => act(() => api.reschedule(a.id, startsAt, note))} />
      )}

      {active && mode === 'cancel' && (
        <div className={panel}>
          <label>
            Motivo (queda en el historial)
            <input value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={!!reasonError} />
            <FieldError msg={reasonError} />
          </label>
          <div className={row}>
            <Button
              variant="danger"
              icon={FiX}
              disabled={busy}
              onClick={() => {
                const v = validate(cancelSchema, { reason })
                setReasonError(v.errors?.reason)
                if (v.data) void act(() => api.cancel(a.id, v.data.reason))
              }}
            >
              Cancelar la cita
            </Button>
            <LinkButton onClick={() => setMode('view')}>Conservar</LinkButton>
          </div>
        </div>
      )}

      <Reminders a={a} tz={tz} />

      <h3>
        <WithIcon icon={FiClock}>Historial</WithIcon>
      </h3>
      {a.events && <Timeline events={a.events} tz={tz} />}
    </aside>
  )
}

function Reminders({ a, tz }: { a: Appointment; tz: string }) {
  if (a.status === 'CANCELLED' || !a.reminders) return null
  return (
    <>
      <h3>
        <WithIcon icon={FiBell}>Recordatorio al cliente</WithIcon>
      </h3>
      {a.reminders.length === 0 && <p className="text-ink-soft">Sin recordatorio programado.</p>}
      {a.reminders.map((r, i) => (
        <p key={i} className="mb-[0.4rem] text-[0.95rem]">
          {r.status === 'SENT' && r.sentAt && <>Enviado el {fmtStamp(r.sentAt, tz)}.</>}
          {r.status === 'PENDING' && <>Se enviará el {fmtStamp(r.dueAt, tz)}{r.attempts > 0 ? ` (reintento ${r.attempts})` : ''}.</>}
          {r.status === 'FAILED' && <>No se pudo enviar tras {r.attempts} intentos. {r.lastError}</>}
        </p>
      ))}
      {a.notifications?.map((n, i) => (
        <blockquote key={i} className="mt-[0.3rem] rounded border-l-4 border-ok bg-[#e3efe9] px-[0.9rem] py-[0.7rem] text-[0.92rem]">
          <span className="mb-[0.2rem] flex items-center gap-1.5 text-[0.8rem] text-ink-soft">
            <FaWhatsapp aria-hidden className="text-ok" /> WhatsApp (simulado) a {n.recipient}
          </span>
          {n.body}
        </blockquote>
      ))}
    </>
  )
}

function Reschedule({ agencyId, tz, current, busy, onMove, onCancel }: { agencyId: string; tz: string; current: string; busy: boolean; onMove: (startsAt: string, note?: string) => void; onCancel: () => void }) {
  const [date, setDate] = useState(localDate(current, tz))
  const [avail, setAvail] = useState<Availability | null>(null)
  const [slot, setSlot] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [fields, setFields] = useState<FieldErrors>({})
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setAvail(null)
    api.availability(agencyId, date).then(setAvail).catch((e) => setError(e.message))
  }, [agencyId, date])

  return (
    <div className={panel}>
      <label>
        Nueva fecha
        <input type="date" value={date} min={localDate(new Date(), tz)} onChange={(e) => { setDate(e.target.value); setSlot(null) }} />
      </label>
      {error && <Banner onClose={() => setError(null)}>{error}</Banner>}
      {avail && avail.date === date ? (
        <BayBoard slots={avail.slots.map((s) => (s.startsAt === current ? { ...s, bookable: false } : s))} selected={slot} onSelect={(s) => setSlot(s.startsAt)} />
      ) : (
        <p className="text-ink-soft">Cargando horarios…</p>
      )}
      <label>
        Nota para el historial (opcional)
        <input value={note} onChange={(e) => setNote(e.target.value)} aria-invalid={!!fields.note} />
        <FieldError msg={fields.note} />
      </label>
      <div className={row}>
        <Button
          variant="primary"
          icon={FiCalendar}
          disabled={!slot || busy}
          onClick={() => {
            const v = validate(rescheduleSchema, { startsAt: slot ?? '', note })
            setFields(v.errors ?? {})
            if (v.data) onMove(v.data.startsAt, v.data.note)
          }}
        >
          Mover cita
        </Button>
        <LinkButton onClick={onCancel}>Cancelar</LinkButton>
      </div>
    </div>
  )
}
