// Served for every League route while the deployment is misconfigured (SPEC.md §3.4).
export function ConfigErrorPage({ message }: { message: string }) {
  return (
    <>
      <h1>This league isn't configured yet</h1>
      <p>{message}.</p>
      <p>
        Set <code>PUBLIC_ORIGIN</code> to the address players open, such as{" "}
        <code>https://league.example</code>, in the <code>.env</code> file next to{" "}
        <code>docker-compose.yml</code>. Then run <code>docker compose up -d</code>.
      </p>
    </>
  );
}
