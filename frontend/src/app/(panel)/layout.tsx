import { redirect } from 'next/navigation'
import type { ReactNode } from 'react'
import { AppHeader, SessionProvider } from '@/components/ui'
import { getMe } from '@/session'

export default async function PanelLayout({ children }: { children: ReactNode }) {
  const me = await getMe()
  if (!me) redirect('/login')
  return (
    <SessionProvider me={me}>
      <AppHeader />
      <main className="mx-auto max-w-[1180px] px-5 pt-6 pb-16">{children}</main>
    </SessionProvider>
  )
}
