import type { NextConfig } from 'next'

const API_URL = process.env.API_URL ?? 'http://localhost:3000'

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: process.cwd(),
  async redirects() {
    // / no tiene contenido: /login manda a la página del rol si ya hay sesión
    return [{ source: '/', destination: '/login', permanent: false }]
  },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${API_URL}/api/:path*` }]
  },
}

export default nextConfig
