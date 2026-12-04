"use client";

import { Blobatar } from "@blobatar/react";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { IconType } from "react-icons";
import {
  FiBell,
  FiCalendar,
  FiLoader,
  FiLock,
  FiLogIn,
  FiMail,
  FiPhone,
  FiShield,
  FiUser,
  FiUserPlus,
} from "react-icons/fi";
import {
  api,
  type User,
  homeFor,
  loginSchema,
  registerSchema,
  validate,
  type FieldErrors,
} from "@/lib";
import {
  Banner,
  Bay,
  Button,
  FieldError,
  PasswordInput,
  apiFieldErrors,
  cx,
} from "@/components/ui";

const DEMO_PASSWORD = "Demo1234!";
const DEMO = {
  clientes: [
    {
      name: "Carla Mendoza",
      detail: "Cliente · 3 vehículos",
      email: "cliente1@demo.com",
    },
    {
      name: "Diego Herrera",
      detail: "Cliente · 3 vehículos",
      email: "cliente2@demo.com",
    },
  ],
  asesores: [
    {
      name: "Ana Ruiz",
      detail: "Asesora · Tijuana Centro",
      email: "asesor.tijuana@demo.com",
    },
    {
      name: "Luis Prado",
      detail: "Asesor · Guadalajara Providencia",
      email: "asesor.guadalajara@demo.com",
    },
    {
      name: "Marta Salas",
      detail: "Asesora · Monterrey Cumbres",
      email: "asesor.monterrey@demo.com",
    },
  ],
};

const FEATURES: Array<[IconType, string]> = [
  [FiCalendar, "Elige agencia, servicio y horario en cuatro pasos."],
  [FiShield, "Cada franja tiene lugares limitados: lo que ves libre, es tuyo."],
  [FiBell, "Te recordamos tu cita 24 horas antes."],
];

const IconField = ({
  icon: Icon,
  children,
}: {
  icon: IconType;
  children: ReactNode;
}) => (
  <span className="relative block [&_input]:pl-10">
    <Icon
      aria-hidden
      className="pointer-events-none absolute top-1/2 left-3 z-10 -translate-y-1/2 text-ink-soft"
    />
    {children}
  </span>
);

export function Login() {
  const router = useRouter();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<FieldErrors>({});
  const [busy, setBusy] = useState<string | null>(null); // 'form' o el correo de la cuenta demo

  const switchMode = (m: "login" | "register") => {
    setMode(m);
    setError(null);
    setFields({});
  };

  async function enter(run: () => Promise<{ user: User }>, who: string) {
    setBusy(who);
    try {
      const { user } = await run();
      router.replace(homeFor(user.role));
      router.refresh();
    } catch (err) {
      // si la API rechaza algo, se muestra junto al campo; si no, como aviso general
      const server = apiFieldErrors(err);
      if (server) setFields(server);
      else setError((err as Error).message);
      setBusy(null);
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (mode === "login") {
      const v = validate(loginSchema, { email, password });
      setFields(v.errors ?? {});
      if (v.data)
        void enter(() => api.login(v.data.email, v.data.password), "form");
    } else {
      const v = validate(registerSchema, { name, phone, email, password });
      setFields(v.errors ?? {});
      if (v.data) void enter(() => api.register(v.data), "form");
    }
  }

  const demoLogin = (demoEmail: string) => {
    setMode("login");
    setError(null);
    setFields({});
    setEmail(demoEmail);
    setPassword(DEMO_PASSWORD);
    void enter(() => api.login(demoEmail, DEMO_PASSWORD), demoEmail);
  };

  const isLogin = mode === "login";

  return (
    <div className="grid min-h-screen grid-cols-1 wide:h-screen wide:grid-cols-[1.05fr_1fr]">
      <section className="relative flex flex-col justify-center overflow-hidden bg-ink px-6 py-10 text-white wide:px-14 wide:py-16">
        <span aria-hidden className="absolute inset-x-0 top-0 h-1.5 bg-brand" />
        {/* <div aria-hidden className="mb-10 flex flex-wrap gap-2.5">
          {Array.from({ length: 12 }, (_, i) => (
            <Bay key={i} size="lg" light taken={[1, 2, 4, 7, 8, 10].includes(i)} />
          ))}
        </div> */}
        <p className="mb-2 text-sm font-semibold tracking-[0.12em] text-brand uppercase">
          Citas de servicio
        </p>
        <h1 className="max-w-[14ch] text-[clamp(2rem,4vw,3.2rem)]">
          Tu auto, a la hora que te toca.
        </h1>
        <ul className="mt-6 grid max-w-[40ch] gap-3 text-white/80">
          {FEATURES.map(([Icon, text]) => (
            <li key={text} className="flex items-start gap-3">
              <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded bg-white/10 text-brand">
                <Icon aria-hidden />
              </span>
              {text}
            </li>
          ))}
        </ul>
      </section>

      {/* en escritorio ocupa la pantalla; si no cabe, solo esta columna hace scroll */}
      <section className="flex min-h-0 flex-col overflow-y-auto px-5 py-8 wide:px-12 wide:py-6">
        <div className="m-auto w-full max-w-[28rem]">
          <div className="rounded-xl border border-line bg-white p-6 shadow-[0_10px_30px_-12px_rgba(0,0,0,0.25)] wide:p-7">
            <div
              role="tablist"
              aria-label="Acceso"
              className="mb-5 grid grid-cols-2 rounded-lg bg-floor p-1"
            >
              {(["login", "register"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={mode === m}
                  onClick={() => switchMode(m)}
                  className={cx(
                    "cursor-pointer rounded-md py-2 text-[0.95rem] font-semibold motion-safe:transition-colors",
                    mode === m
                      ? "bg-white text-ink shadow-sm"
                      : "text-ink-soft hover:text-ink",
                  )}
                >
                  {m === "login" ? "Iniciar sesión" : "Crear cuenta"}
                </button>
              ))}
            </div>

            <h2 className="mb-1">
              {isLogin ? "Bienvenido de nuevo" : "Crea tu cuenta de cliente"}
            </h2>
            <p className="mb-4 text-[0.95rem] text-ink-soft">
              {isLogin
                ? "Entra para agendar o administrar tus citas."
                : "Solo te toma un minuto. El teléfono es para tus recordatorios."}
            </p>

            <form onSubmit={submit} noValidate>
              {!isLogin && (
                <>
                  <label>
                    Nombre completo
                    <IconField icon={FiUser}>
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoComplete="name"
                        placeholder="Ana López"
                        aria-invalid={!!fields.name}
                      />
                    </IconField>
                    <FieldError msg={fields.name} />
                  </label>
                  <label>
                    <span>
                      Teléfono{" "}
                      <span className="font-normal text-ink-soft">
                        (opcional)
                      </span>
                    </span>
                    <IconField icon={FiPhone}>
                      <input
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        inputMode="tel"
                        autoComplete="tel"
                        placeholder="+52 664 555 0101"
                        aria-invalid={!!fields.phone}
                      />
                    </IconField>
                    <FieldError msg={fields.phone} />
                  </label>
                </>
              )}
              <label>
                Correo
                <IconField icon={FiMail}>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    placeholder="tu@correo.com"
                    aria-invalid={!!fields.email}
                  />
                </IconField>
                <FieldError msg={fields.email} />
              </label>
              <label>
                Contraseña
                <IconField icon={FiLock}>
                  <PasswordInput
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={isLogin ? "current-password" : "new-password"}
                    placeholder={
                      isLogin ? "••••••••" : "Mínimo 8, con letra y número"
                    }
                    aria-invalid={!!fields.password}
                  />
                </IconField>
                <FieldError msg={fields.password} />
              </label>

              {error && <Banner onClose={() => setError(null)}>{error}</Banner>}

              <Button
                variant="primary"
                className="mt-1 w-full"
                disabled={!!busy}
                icon={
                  busy === "form" ? undefined : isLogin ? FiLogIn : FiUserPlus
                }
              >
                {busy === "form" ? (
                  <>
                    <FiLoader aria-hidden className="animate-spin" />{" "}
                    {isLogin ? "Entrando…" : "Creando cuenta…"}
                  </>
                ) : isLogin ? (
                  "Entrar"
                ) : (
                  "Crear cuenta"
                )}
              </Button>
            </form>
          </div>

          {isLogin && (
            <div className="mt-5">
              <div className="mb-1 flex items-baseline justify-between gap-2">
                <h3 className="m-0">Cuentas de demostración</h3>
                <span className="text-[0.85rem] text-ink-soft">
                  Contraseña: <code>{DEMO_PASSWORD}</code>
                </span>
              </div>
              <p className="mb-2.5 text-[0.9rem] text-ink-soft">
                Entra con un clic como cliente o como asesor de una agencia.
              </p>
              <ul className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-2">
                {[...DEMO.clientes, ...DEMO.asesores].map((d) => (
                  <li key={d.email}>
                    <button
                      type="button"
                      onClick={() => demoLogin(d.email)}
                      disabled={!!busy}
                      className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border border-line bg-white px-2.5 py-2 text-left hover:border-brand disabled:cursor-not-allowed disabled:opacity-60 motion-safe:transition-colors"
                    >
                      {busy === d.email ? (
                        <span className="grid size-7 shrink-0 place-items-center text-ink-soft">
                          <FiLoader aria-hidden className="animate-spin" />
                        </span>
                      ) : (
                        <Blobatar
                          name={d.email}
                          size={28}
                          animate="hover"
                          className="shrink-0"
                        />
                      )}
                      <span className="min-w-0">
                        <span className="block truncate text-[0.9rem] font-semibold">
                          {d.name}
                        </span>
                        <span className="block truncate text-[0.78rem] text-ink-soft">
                          {d.detail}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
