'use client'

import {
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
} from 'react'
import type { IconType } from 'react-icons'
import { FiAlertCircle, FiCheckCircle, FiEye, FiEyeOff, FiX, FiLogOut, FiMapPin } from 'react-icons/fi'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Blobatar } from '@blobatar/react'
import {
  type AppEvent,
  type Appointment,
  type Slot,
  type Status,
  type WorkshopStatus,
  fmtShortDay,
  fmtStamp,
  fmtTime,
  ApiError,
  api,
  setUnauthorizedHandler,
  type Me,
  homeFor,
} from '@/lib'

export const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ')

const BUTTON_VARIANTS = {
  default: 'bg-panel text-ink border-ink hover:enabled:bg-white',
  primary: 'bg-brand text-white border-brand hover:enabled:bg-brand-dark hover:enabled:border-brand-dark',
  danger: 'bg-bad text-white border-bad hover:enabled:bg-[#7f1912]',
  dangerGhost: 'bg-panel text-bad border-bad hover:enabled:bg-white',
} as const

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: keyof typeof BUTTON_VARIANTS
  icon?: IconType
}

export function Button({ variant = 'default', icon: Icon, className, children, ...props }: ButtonProps) {
  return (
    <button
      {...props}
      className={cx(
        'inline-flex min-h-[2.6rem] cursor-pointer items-center justify-center gap-2 rounded border-[1.5px] px-4 py-[0.55rem] font-semibold',
        'disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors motion-safe:duration-[120ms]',
        BUTTON_VARIANTS[variant],
        className,
      )}
    >
      {Icon && <Icon aria-hidden className="shrink-0" />}
      {children}
    </button>
  )
}

export function LinkButton({
  light,
  icon: Icon,
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { light?: boolean; icon?: IconType }) {
  return (
    <button
      {...props}
      className={cx(
        'inline-flex cursor-pointer items-center gap-1.5 py-[0.3rem] underline underline-offset-3',
        light ? 'text-white/80 hover:text-white' : 'text-brand-dark hover:text-brand',
        className,
      )}
    >
      {Icon && <Icon aria-hidden className="shrink-0" />}
      {children}
    </button>
  )
}

export const WithIcon = ({ icon: Icon, children, className }: { icon: IconType; children: ReactNode; className?: string }) => (
  <span className={cx('inline-flex items-center gap-1.5', className)}>
    <Icon aria-hidden className="shrink-0" />
    {children}
  </span>
)

export function PasswordInput({ className, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [visible, setVisible] = useState(false)
  const Icon = visible ? FiEyeOff : FiEye
  return (
    <span className="relative block">
      <input {...props} type={visible ? 'text' : 'password'} className={cx('pr-11', className)} />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        className="absolute inset-y-0 right-0 flex w-11 cursor-pointer items-center justify-center text-ink-soft hover:text-ink"
        aria-label={visible ? 'Ocultar contraseña' : 'Mostrar contraseña'}
        aria-pressed={visible}
        title={visible ? 'Ocultar contraseña' : 'Mostrar contraseña'}
      >
        <Icon aria-hidden size={18} />
      </button>
    </span>
  )
}

export const FieldError = ({ msg }: { msg?: string }) =>
  msg ? (
    <span className="text-[0.85rem] font-normal text-bad" role="alert">
      {msg}
    </span>
  ) : null

export const apiFieldErrors = (err: unknown): Record<string, string> | null =>
  err instanceof ApiError && Object.keys(err.fields).length ? err.fields : null

const BADGE_TONES = {
  wait: 'bg-wait-bg text-wait',
  ok: 'bg-ok-bg text-ok',
  bad: 'bg-bad-bg text-bad',
} as const

export function Badge({ tone, children }: { tone: keyof typeof BADGE_TONES; children: ReactNode }) {
  return <span className={cx('inline-block rounded-full px-[0.55rem] py-[0.15rem] text-[0.8rem] font-semibold whitespace-nowrap', BADGE_TONES[tone])}>{children}</span>
}

const STATUS: Record<Status, [string, keyof typeof BADGE_TONES]> = {
  PENDING: ['Por confirmar', 'wait'],
  CONFIRMED: ['Confirmada', 'ok'],
  CANCELLED: ['Cancelada', 'bad'],
}
export const StatusBadge = ({ status }: { status: Status }) => <Badge tone={STATUS[status][1]}>{STATUS[status][0]}</Badge>

export function WorkshopBadge({ w }: { w: NonNullable<Appointment['workshop']> }) {
  const map: Record<WorkshopStatus, [string, keyof typeof BADGE_TONES] | null> = {
    NOT_REQUIRED: null,
    PENDING: [w.attempts > 0 ? `Taller: reintentando (${w.attempts})` : 'Taller: enviando', 'wait'],
    SYNCED: [`Taller: ${w.ref ?? 'registrada'}`, 'ok'],
    FAILED: ['Taller: sin registrar', 'bad'],
  }
  const entry = map[w.status]
  return entry ? <Badge tone={entry[1]}>{entry[0]}</Badge> : null
}

export function Banner({ kind = 'error', children, onClose }: { kind?: 'error' | 'ok'; children: ReactNode; onClose?: () => void }) {
  return (
    <div
      className={cx(
        'mb-4 flex items-start justify-between gap-4 rounded border-l-[5px] px-[0.9rem] py-[0.7rem] text-[0.95rem]',
        kind === 'error' ? 'border-bad bg-bad-bg text-[#5e120d]' : 'border-ok bg-ok-bg text-[#073d31]',
      )}
      role={kind === 'error' ? 'alert' : 'status'}
    >
      <span className="flex items-start gap-2">
        {kind === 'error' ? <FiAlertCircle aria-hidden className="mt-[0.2rem] shrink-0" /> : <FiCheckCircle aria-hidden className="mt-[0.2rem] shrink-0" />}
        <span>{children}</span>
      </span>
      {onClose && (
        <button type="button" onClick={onClose} aria-label="Cerrar aviso" className="cursor-pointer p-1 opacity-70 hover:opacity-100">
          <FiX aria-hidden />
        </button>
      )}
    </div>
  )
}

const BAY_SIZES = {
  sm: 'h-4 w-2.5 border-2 rounded-[2px]',
  md: 'h-6 w-3.5 border-2 rounded-[2px]',
  lg: 'h-16 w-[34px] border-3 rounded',
} as const

// relleno = ocupado
export function Bay({ taken, size = 'md', light }: { taken?: boolean; size?: keyof typeof BAY_SIZES; light?: boolean }) {
  return (
    <i
      className={cx(
        'inline-block align-middle',
        BAY_SIZES[size],
        light ? 'border-white' : 'border-ink group-aria-pressed:border-white',
        taken && (light ? 'bg-white' : 'bg-ink group-aria-pressed:bg-white'),
      )}
    />
  )
}

export function BayBoard({ slots, selected, onSelect }: { slots: Slot[]; selected: string | null; onSelect: (s: Slot) => void }) {
  if (slots.length === 0) return <p className="text-ink-soft">La agencia no abre ese día. Elige otra fecha.</p>
  return (
    <ul className="mb-4 max-h-[28rem] overflow-auto border-t border-line">
      {slots.map((s) => {
        const isSel = selected === s.startsAt
        const state = s.available === 0 ? 'Llena' : !s.bookable ? 'No disponible' : `${s.available} de ${s.capacity} libres`
        return (
          <li key={s.startsAt}>
            <button
              type="button"
              className={cx(
                'group grid w-full cursor-pointer grid-cols-[4rem_1fr_auto] items-center gap-[0.8rem] border-b border-line px-2 py-[0.55rem] text-left',
                'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors motion-safe:duration-[120ms]',
                isSel ? 'bg-brand text-white' : 'hover:enabled:bg-white',
              )}
              disabled={!s.bookable}
              aria-pressed={isSel}
              onClick={() => onSelect(s)}
            >
              <span className="font-bold tabular-nums">{s.time}</span>
              <span className="inline-flex gap-[5px]" aria-hidden="true">
                {Array.from({ length: s.capacity }, (_, i) => (
                  <Bay key={i} taken={i < s.booked} />
                ))}
              </span>
              <span className={cx('text-[0.88rem]', isSel ? 'text-white/80' : 'text-ink-soft')}>{state}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

const eventText = (e: AppEvent, tz: string): string => {
  switch (e.type) {
    case 'CREATED':
      return 'Cita solicitada'
    case 'CONFIRMED':
      return 'Cita confirmada'
    case 'RESCHEDULED':
      return `Reprogramada: ${e.fromStartsAt ? `${fmtShortDay(e.fromStartsAt, tz)} ${fmtTime(e.fromStartsAt, tz)}` : '—'} → ${
        e.toStartsAt ? `${fmtShortDay(e.toStartsAt, tz)} ${fmtTime(e.toStartsAt, tz)}` : '—'
      }`
    case 'CANCELLED':
      return 'Cita cancelada'
    case 'WORKSHOP_SYNCED':
      return 'Orden registrada en el taller'
    case 'WORKSHOP_FAILED':
      return 'No se pudo registrar en el taller'
  }
}

export function Timeline({ events, tz }: { events: AppEvent[]; tz: string }) {
  return (
    <ol className="border-l-2 border-ink pl-[1.1rem]">
      {events.map((e) => (
        <li
          key={e.id}
          className={cx(
            'relative pb-4 pl-[0.9rem]',
            // los eventos del sistema van huecos
            "before:absolute before:top-[0.35rem] before:-left-[1.1rem] before:-ml-[5px] before:size-[10px] before:rounded-[2px] before:content-['']",
            e.actorRole ? 'before:bg-ink' : 'before:border-2 before:border-ink-soft before:bg-panel',
          )}
        >
          <div className="font-semibold">{eventText(e, tz)}</div>
          <div className="text-[0.85rem] text-ink-soft">
            {e.actorName} · {fmtStamp(e.createdAt, tz)}
          </div>
          {e.note && <div className="mt-[0.2rem] text-[0.9rem] italic">{e.note}</div>}
        </li>
      ))}
    </ol>
  )
}

export const Step = ({ n }: { n: number }) => (
  <span className="mr-[0.55rem] inline-grid size-6 place-items-center rounded bg-ink text-[0.85rem] text-white">{n}</span>
)

interface Session {
  me: Me
  signOut: () => Promise<void>
}

const SessionContext = createContext<Session | null>(null)

export function SessionProvider({ me, children }: { me: Me; children: ReactNode }) {
  const router = useRouter()

  const toLogin = useCallback(() => {
    router.replace('/login')
    router.refresh()
  }, [router])

  const signOut = useCallback(async () => {
    await api.logout().catch(() => {})  // aunque falle, salimos igual
    toLogin()
  }, [toLogin])

  // la cookie expiró a media sesión
  useEffect(() => {
    setUnauthorizedHandler(toLogin)
    return () => {
      setUnauthorizedHandler(() => {})
    }
  }, [toLogin])

  return <SessionContext.Provider value={{ me, signOut }}>{children}</SessionContext.Provider>
}

export function useSession(): Session {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession debe usarse dentro de <SessionProvider> (layout del panel)')
  return ctx
}

export const useMe = (): Me => useSession().me

export function AppHeader() {
  const { me, signOut } = useSession()
  return (
    <header className="border-b-4 border-brand bg-ink text-white">
      <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-4 px-5 py-[0.8rem]">
        <Link href={homeFor(me.role)} className="flex items-center gap-2 text-[1.15rem] font-extrabold tracking-[-0.02em] text-white no-underline">
          <span aria-hidden className="inline-block h-5 w-2 rounded-sm bg-brand" />
          Citas de servicio
        </Link>
        <span className="flex flex-wrap items-center gap-4 text-[0.92rem]">
          {me.role === 'ADVISOR' && me.agency ? <WithIcon icon={FiMapPin} className="font-semibold">{me.agency.name}</WithIcon> : null}
          <span className="flex items-center gap-2">
            <Blobatar name={me.email} size={28} />
            {me.name}
          </span>
          <LinkButton light icon={FiLogOut} onClick={() => void signOut()}>
            Cerrar sesión
          </LinkButton>
        </span>
      </div>
    </header>
  )
}
