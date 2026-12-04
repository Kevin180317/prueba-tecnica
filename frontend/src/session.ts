import 'server-only'
import { cookies } from 'next/headers'
import { cache } from 'react'
import { SESSION_COOKIE, type Me } from '@/lib'

const API_URL = process.env.API_URL ?? 'http://localhost:3000'

// cache() evita pedir /api/me dos veces en el mismo render (layout + página)
export const getMe = cache(async (): Promise<Me | null> => {
  const session = (await cookies()).get(SESSION_COOKIE)
  if (!session) return null
  const res = await fetch(`${API_URL}/api/me`, {
    headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(session.value)}` },
    cache: 'no-store',
  })
  if (res.status === 401) return null
  if (!res.ok) throw new Error(`La API respondió ${res.status} al consultar la sesión`)
  return (await res.json()) as Me
})
