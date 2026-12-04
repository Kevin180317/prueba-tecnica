import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { Login } from '@/components/Login'
import { homeFor } from '@/lib'
import { getMe } from '@/session'

export const metadata: Metadata = { title: 'Iniciar sesión' }

export default async function LoginPage() {
  const me = await getMe()
  if (me) redirect(homeFor(me.role))
  return <Login />
}
