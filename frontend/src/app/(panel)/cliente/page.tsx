import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { Customer } from '@/components/Customer'
import { homeFor } from '@/lib'
import { getMe } from '@/session'

export const metadata: Metadata = { title: 'Mis citas' }

export default async function CustomerPage() {
  const me = await getMe()
  if (me?.role !== 'CUSTOMER') redirect(me ? homeFor(me.role) : '/login')
  return <Customer />
}
