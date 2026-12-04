import 'server-only'
import axios from 'axios'
import { cookies } from 'next/headers'
import { cache } from 'react'
import { SESSION_COOKIE, type Me } from '@/lib'

const API_URL = process.env.API_URL ?? 'http://localhost:3000'

// cache() evita pedir /api/me dos veces en el mismo render (layout + página)
export const getMe = cache(async (): Promise<Me | null> => {
  const session = (await cookies()).get(SESSION_COOKIE)
  if (!session) return null
  const res = await axios.get<Me>(`${API_URL}/api/me`, {
    headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(session.value)}` },
    validateStatus: () => true,
  })
  if (res.status === 401) return null
  if (res.status >= 400) throw new Error(`La API respondió ${res.status} al consultar la sesión`)
  return res.data
})
