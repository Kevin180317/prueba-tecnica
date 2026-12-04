import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { Advisor } from '@/components/Advisor'
import { homeFor } from '@/lib'
import { getMe } from '@/session'

export const metadata: Metadata = { title: 'Agenda de la agencia' }

export default async function AdvisorPage() {
  const me = await getMe()
  if (me?.role !== 'ADVISOR') redirect(me ? homeFor(me.role) : '/login')
  return <Advisor />
}
