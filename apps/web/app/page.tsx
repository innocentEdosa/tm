import RootLoginForm from "./root-login-form";

export default function Home() {
  return (
    <main className="flex min-h-screen flex-col bg-white">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-6xl items-center px-6 py-4">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-sm font-bold text-white">
              G
            </span>
            <span className="font-heading text-lg font-bold text-primary">GlacierHCM</span>
          </div>
        </div>
      </header>

      <section className="flex flex-1 items-center justify-center px-6 py-16">
        <RootLoginForm />
      </section>

      <footer className="border-t border-border">
        <div className="mx-auto max-w-6xl px-6 py-8 text-center text-caption">
          © {new Date().getFullYear()} GlacierHCM. All rights reserved.
        </div>
      </footer>
    </main>
  );
}
