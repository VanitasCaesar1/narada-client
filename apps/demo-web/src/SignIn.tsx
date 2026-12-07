import { useState } from "react";
import type { FormEvent, ReactElement } from "react";
import type { Client } from "@narada/core";
import { signIn } from "./host-api";
import { openClient } from "./open-client";
import { saveSession } from "./session";
import type { StoredSession } from "./session";

export interface SignInProps {
  onSignedIn(session: StoredSession, client: Client): void;
}

/** Sign in by name, with no password: the demo host trusts whoever asks (see apps/demo-host/src/signin.ts). */
export function SignIn({ onSignedIn }: SignInProps): ReactElement {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const signedIn = await signIn(name);
      const session: StoredSession = { subject: signedIn.subject, name: name.trim(), session: signedIn.session };
      saveSession(session);
      onSignedIn(session, openClient(session, signedIn));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not sign in.");
      setBusy(false);
    }
  };

  return (
    <main className="demo-signin">
      <form onSubmit={(event) => void submit(event)}>
        <h1>Narada demo</h1>
        <p>Pick a name. There is no password: this is a demo host.</p>
        <label htmlFor="demo-name">Your name</label>
        <input id="demo-name" autoFocus autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} />
        {error !== null && <p role="alert" className="demo-error">{error}</p>}
        <button type="submit" className="demo-primary" disabled={busy || name.trim() === ""}>
          Sign in
        </button>
      </form>
    </main>
  );
}
